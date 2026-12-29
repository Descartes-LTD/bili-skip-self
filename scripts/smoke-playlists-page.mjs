import { spawn, execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const extensionDir = resolve(root, "dist");
const chromePath =
  process.env.CHROME_PATH || "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const port = Number(process.env.SMOKE_PORT || 9335);
const profile = mkdtempSync(join(tmpdir(), "bili-skip-playlists-"));

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function startChrome() {
  return spawn(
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
}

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
    await sleep(300);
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
    if (message.method === "Runtime.consoleAPICalled" && message.params?.type === "error") {
      exceptions.push(
        message.params.args?.map((arg) => arg.value ?? arg.description ?? "").join(" ") ||
          "console.error",
      );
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

if (!existsSync(chromePath)) {
  console.error(`Browser not found: ${chromePath}`);
  process.exit(1);
}

const browser = startChrome();
let pageWs;
let swWs;

try {
  const targets = await waitFor(async () => {
    const response = await fetch(`http://127.0.0.1:${port}/json`);
    const list = await response.json();
    return list.some((item) => item.type === "page") ? list : null;
  }, 30000, "page target");

  const page = targets.find((item) => item.type === "page");
  pageWs = await connect(page.webSocketDebuggerUrl);
  await pageWs.send("Page.enable");
  await pageWs.send("Runtime.enable");

  const swTarget = await waitFor(async () => {
    const response = await fetch(`http://127.0.0.1:${port}/json`);
    const list = await response.json();
    return (
      list.find(
        (item) => item.type === "service_worker" && /\/bili-background\.js$/.test(item.url),
      ) || null
    );
  }, 30000, "extension service worker");

  const extensionId = new URL(swTarget.url).host;
  const url = `chrome-extension://${extensionId}/playlists.html`;
  await pageWs.send("Page.navigate", { url });

  const initial = await waitFor(async () => {
    const value = await evalPage(
      pageWs.send,
      `(() => {
        if (location.href !== ${JSON.stringify(url)}) return null;
        const heading = document.querySelector("h1")?.textContent || "";
        return document.readyState === "complete" && heading === "播放列表管理"
          ? { heading, hasForm: Boolean(document.getElementById("add-form")), hasList: Boolean(document.getElementById("playlist-list")) }
          : null;
      })()`,
    );
    return value;
  }, 15000, "playlists page load");

  await evalPage(
    pageWs.send,
    `(async () => {
      await chrome.storage.local.set({
        playlistsState: {
          version: 1,
          lastPlaylistId: "pl_smoke",
          playlists: [{
            id: "pl_smoke",
            name: "冒烟测试列表",
            createdAt: 1,
            updatedAt: 1,
            items: [{
              id: "it_smoke_1",
              bvid: "BV1smoke1",
              page: 1,
              cid: null,
              title: "冒烟测试视频一",
              part: "",
              ownerName: "测试UP",
              duration: 125,
              cover: "",
              url: "https://www.bilibili.com/video/BV1smoke1/",
              addedAt: 1
            }, {
              id: "it_smoke_2",
              bvid: "BV1smoke2",
              page: 1,
              cid: null,
              title: "冒烟测试视频二",
              part: "",
              ownerName: "测试UP",
              duration: 65,
              cover: "",
              url: "https://www.bilibili.com/video/BV1smoke2/",
              addedAt: 2
            }]
          }]
        }
      });
      return true;
    })()`,
  );

  const rendered = await waitFor(async () => {
    return evalPage(
      pageWs.send,
      `(() => {
        const sidebar = document.querySelector(".playlist-item .name")?.textContent || "";
        const titles = Array.from(document.querySelectorAll(".item-title")).map((node) => node.textContent);
        const meta = document.querySelector("#selected-meta")?.textContent || "";
        const draggable = Array.from(document.querySelectorAll(".item")).every((node) => node.draggable);
        if (sidebar !== "冒烟测试列表" || titles.length !== 2 || !draggable) return null;
        return { sidebar, titles, meta, draggable, status: document.getElementById("status")?.textContent || "" };
      })()`,
    );
  }, 10000, "playlist page render");

  const dragged = await evalPage(
    pageWs.send,
    `(() => {
      const rows = Array.from(document.querySelectorAll(".item"));
      if (rows.length < 2) return false;
      const data = new DataTransfer();
      const rect = rows[1].getBoundingClientRect();
      const clientY = rect.top + rect.height - 2;
      rows[0].dispatchEvent(new DragEvent("dragstart", { bubbles: true, cancelable: true, dataTransfer: data }));
      rows[1].dispatchEvent(new DragEvent("dragover", { bubbles: true, cancelable: true, dataTransfer: data, clientY }));
      rows[1].dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: data, clientY }));
      rows[0].dispatchEvent(new DragEvent("dragend", { bubbles: true, dataTransfer: data }));
      return true;
    })()`,
  );

  const reordered = await waitFor(async () => {
    if (!dragged) return null;
    return evalPage(
      pageWs.send,
      `(() => {
        const titles = Array.from(document.querySelectorAll(".item-title")).map((node) => node.textContent);
        if (titles[0] !== "冒烟测试视频二" || titles[1] !== "冒烟测试视频一") return null;
        return { titles, status: document.getElementById("status")?.textContent || "" };
      })()`,
    );
  }, 10000, "drag reorder");

  console.log("playlists page:", { ...initial, ...rendered, ...reordered, extensionId });

  await evalPage(pageWs.send, `chrome.storage.local.remove("playlistsState").then(() => true)`);
  await sleep(300);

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
