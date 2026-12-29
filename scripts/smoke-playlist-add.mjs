import { spawn, execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const extensionDir = resolve(root, "dist");
const chromePath =
  process.env.CHROME_PATH || "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const port = Number(process.env.SMOKE_PORT || 9342);
const profile = mkdtempSync(join(tmpdir(), "bili-playlist-add-"));

if (!existsSync(chromePath)) {
  console.error(`Browser not found: ${chromePath}`);
  process.exit(1);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const browser = spawn(
  chromePath,
  [
    "--headless=new",
    "--disable-gpu",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-sync",
    "--mute-audio",
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profile}`,
    `--load-extension=${extensionDir}`,
    `--disable-extensions-except=${extensionDir}`,
    "about:blank",
  ],
  { stdio: "ignore", windowsHide: true },
);

async function waitFor(fn, timeoutMs, label) {
  const started = Date.now();
  let lastError;
  while (Date.now() - started < timeoutMs) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await sleep(400);
  }
  throw new Error(`Timeout waiting for ${label}${lastError ? `: ${lastError.message}` : ""}`);
}

async function connect(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve, { once: true });
    ws.addEventListener("error", reject, { once: true });
  });
  let nextId = 0;
  const pending = new Map();
  const exceptions = [];
  ws.addEventListener("message", (event) => {
    const message = JSON.parse(event.data);
    if (message.id && pending.has(message.id)) {
      const { resolve, reject } = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) reject(new Error(message.error.message));
      else resolve(message.result);
      return;
    }
    if (message.method === "Runtime.exceptionThrown") {
      exceptions.push(message.params?.exceptionDetails?.exception?.description || "exception");
    }
  });
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = ++nextId;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });
  await send("Runtime.enable");
  return { ws, send, exceptions };
}

async function evalPage(send, expression) {
  const result = await send("Runtime.evaluate", {
    expression,
    awaitPromise: true,
    returnByValue: true,
  });
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.text || "evaluate failed");
  return result.result?.value;
}

let pageWs;
let swWs;

try {
  const targets = await waitFor(async () => {
    const list = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
    return list.some((item) => item.type === "page") ? list : null;
  }, 30000, "page target");

  const page = targets.find((item) => item.type === "page");
  pageWs = await connect(page.webSocketDebuggerUrl);
  await pageWs.send("Page.enable");
  await pageWs.send("Page.navigate", {
    url: "https://search.bilibili.com/all?keyword=%E5%8E%9F%E7%A5%9E",
  });

  await waitFor(async () => {
    const info = await evalPage(
      pageWs.send,
      `(() => {
        const root = document.getElementById("bili-skip-playlist-root");
        const s = root?.shadowRoot;
        return {
          href: location.href,
          ready: document.readyState,
          cards: document.querySelectorAll(".bili-skip-playlist-btn").length,
          panel: s ? !s.querySelector(".panel").hidden : false
        };
      })()`,
    );
    return info && info.href.includes("search.bilibili.com") && info.ready === "complete" && info.cards >= 2 && info.panel
      ? info
      : null;
  }, 30000, "search page panel");

  const swTarget = await waitFor(async () => {
    const list = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
    return (
      list.find(
        (item) => item.type === "service_worker" && /\/bili-background\.js$/.test(item.url),
      ) || null
    );
  }, 30000, "service worker");
  swWs = await connect(swTarget.webSocketDebuggerUrl);

  const readState = async () => {
    const result = await swWs.send("Runtime.evaluate", {
      expression: `chrome.storage.local.get("playlistsState").then((all) => all.playlistsState || null)`,
      awaitPromise: true,
      returnByValue: true,
    });
    return result.result?.value || null;
  };

  const seedSingle = {
    version: 1,
    lastPlaylistId: "pl_one",
    playlists: [
      {
        id: "pl_one",
        name: "单一列表",
        createdAt: 1,
        updatedAt: 1,
        items: [],
      },
    ],
  };
  await swWs.send("Runtime.evaluate", {
    expression: `chrome.storage.local.set({ playlistsState: ${JSON.stringify(seedSingle)} })`,
    awaitPromise: true,
  });

  await waitFor(async () => {
    const options = await evalPage(
      pageWs.send,
      `(() => {
        const s = document.getElementById("bili-skip-playlist-root")?.shadowRoot;
        return Array.from(s?.querySelectorAll(".playlist-select option") || []).map((option) => option.textContent);
      })()`,
    );
    return options.some((text) => text.includes("单一列表")) ? options : null;
  }, 15000, "single-list panel state");

  const firstCard = await evalPage(
    pageWs.send,
    `(() => {
      const button = document.querySelector(".bili-skip-playlist-btn");
      if (!button) return null;
      const info = { bvid: button.dataset.bvid, page: button.dataset.page };
      button.click();
      return info;
    })()`,
  );

  const singleResult = await waitFor(async () => {
    const current = await readState();
    const target = current?.playlists?.find((playlist) => playlist.id === "pl_one");
    if (target?.items?.length !== 1) return null;
    const modalHidden = await evalPage(
      pageWs.send,
      `document.getElementById("bili-skip-playlist-root").shadowRoot.querySelector(".modal-backdrop").hidden`,
    );
    return { items: target.items.length, modalHidden };
  }, 30000, "single-list direct add");
  console.log("single-list add:", JSON.stringify({ clicked: firstCard, ...singleResult }));

  const state = await readState();
  state.playlists.push({
    id: "pl_two",
    name: "第二个列表",
    createdAt: 2,
    updatedAt: 2,
    items: [],
  });
  await swWs.send("Runtime.evaluate", {
    expression: `chrome.storage.local.set({ playlistsState: ${JSON.stringify(state)} })`,
    awaitPromise: true,
  });

  await waitFor(async () => {
    const options = await evalPage(
      pageWs.send,
      `(() => {
        const s = document.getElementById("bili-skip-playlist-root")?.shadowRoot;
        return Array.from(s?.querySelectorAll(".playlist-select option") || []).map((option) => option.textContent);
      })()`,
    );
    return options.length >= 2 ? options : null;
  }, 15000, "multiple-list panel state");

  const secondCard = await evalPage(
    pageWs.send,
    `(() => {
      const button = Array.from(document.querySelectorAll(".bili-skip-playlist-btn")).find((item) => !item.classList.contains("added"));
      if (!button) return null;
      const info = { bvid: button.dataset.bvid, page: button.dataset.page };
      button.click();
      return info;
    })()`,
  );

  const dialog = await waitFor(async () => {
    return evalPage(
      pageWs.send,
      `(() => {
        const s = document.getElementById("bili-skip-playlist-root")?.shadowRoot;
        if (!s || s.querySelector(".modal-backdrop").hidden) return null;
        const select = s.querySelector("select.modal-input");
        return {
          options: Array.from(select?.options || []).map((option) => option.textContent),
          value: select?.value || ""
        };
      })()`,
    );
  }, 15000, "multiple-list dropdown dialog");

  await evalPage(
    pageWs.send,
    `(() => {
      const s = document.getElementById("bili-skip-playlist-root").shadowRoot;
      const select = s.querySelector("select.modal-input");
      select.value = "pl_two";
      select.dispatchEvent(new Event("change", { bubbles: true }));
      s.querySelector(".modal-actions .btn.primary").click();
      return true;
    })()`,
  );

  const multiResult = await waitFor(async () => {
    const current = await readState();
    const target = current?.playlists?.find((playlist) => playlist.id === "pl_two");
    if (target?.items?.length !== 1) return null;
    const modalHidden = await evalPage(
      pageWs.send,
      `document.getElementById("bili-skip-playlist-root").shadowRoot.querySelector(".modal-backdrop").hidden`,
    );
    return { items: target.items.length, modalHidden };
  }, 30000, "multiple-list dropdown add");

  console.log("multi-list add:", JSON.stringify({ clicked: secondCard, dialog, ...multiResult }));

  if (pageWs.exceptions.length) {
    console.log("page errors:", pageWs.exceptions);
    process.exitCode = 1;
  }
} finally {
  try {
    pageWs?.ws.close();
  } catch {}
  try {
    swWs?.ws.close();
  } catch {}
  try {
    execFileSync("taskkill", ["/PID", String(browser.pid), "/T", "/F"], { stdio: "ignore" });
  } catch {}
  await sleep(300);
  try {
    rmSync(profile, { recursive: true, force: true });
  } catch {}
}
