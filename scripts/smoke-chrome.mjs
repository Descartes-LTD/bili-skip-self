import { spawn, execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const extensionDir = resolve(root, "dist");
const chromePath =
  process.env.CHROME_PATH || "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const videoUrl = process.env.SMOKE_URL || "https://www.bilibili.com/video/BV1bY4y1v7Mb/";
const port = Number(process.env.SMOKE_PORT || 9333);
const profile = mkdtempSync(join(tmpdir(), "bili-skip-smoke-"));

if (!existsSync(chromePath)) {
  console.error(`Chrome not found: ${chromePath}`);
  process.exit(1);
}

const chrome = spawn(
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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function getJson(path) {
  const response = await fetch(`http://127.0.0.1:${port}${path}`);
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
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
    await sleep(500);
  }
  throw new Error(`Timeout waiting for ${label}${lastError ? `: ${lastError.message}` : ""}`);
}

let ws;
try {
  const targets = await waitFor(async () => {
    const list = await getJson("/json");
    const pages = list.filter((item) => item.type === "page");
    return pages.length ? list : null;
  }, 30000, "page target");

  const page =
    targets.find((item) => item.type === "page" && /about:blank|bilibili\.com\/video\//.test(item.url)) ||
    targets.find((item) => item.type === "page");
  console.log("initial page target:", page.url);

  ws = new WebSocket(page.webSocketDebuggerUrl);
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
      const details = message.params?.exceptionDetails || {};
      exceptions.push(
        JSON.stringify({
          text: details.text,
          description: details.exception?.description?.slice(0, 400),
          url: details.url,
          line: details.lineNumber,
          column: details.columnNumber,
        }),
      );
    }
    if (message.method === "Runtime.consoleAPICalled" && message.params?.type === "error") {
      exceptions.push(
        message.params.args?.map((arg) => arg.value ?? arg.description ?? "").join(" ") || "console.error",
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
  await send("Page.enable");
  await send("Page.navigate", { url: videoUrl });

  await waitFor(async () => {
    const result = await send("Runtime.evaluate", {
      expression: `({ href: location.href, ready: document.readyState })`,
      returnByValue: true,
    });
    const value = result.result?.value;
    return value && /bilibili\.com\/video\//.test(value.href) && value.ready === "complete" ? value : null;
  }, 30000, "Bilibili page load");

  await sleep(3000);

  const allTargets = await getJson("/json");
  console.log(
    "targets:",
    allTargets.map((item) => `${item.type}:${item.url}`).join("\n         "),
  );

  const rootProbe = await send("Runtime.evaluate", {
    expression: `(() => {
      const host = document.getElementById("bili-skip-self-root");
      const title = document.title;
      const ready = document.readyState;
      return { hasRoot: Boolean(host), title, ready };
    })()`,
    returnByValue: true,
  });
  console.log("root probe:", JSON.stringify(rootProbe.result?.value));

  let status = null;
  try {
    status = await waitFor(async () => {
      const result = await send("Runtime.evaluate", {
        expression: `(() => {
          const host = document.getElementById("bili-skip-self-root");
          if (!host || !host.shadowRoot) return null;
          const text = host.shadowRoot.querySelector(".status-text")?.textContent || "";
          const detail = host.shadowRoot.querySelector(".detail")?.textContent || "";
          return { text, detail };
        })()`,
        returnByValue: true,
      });
      const value = result.result?.value;
      if (!value) return null;
      if (value.text === "正在分析视频…" || value.text === "等待视频页" || value.text === "") return null;
      return value;
    }, 30000, "extension panel status");
  } catch (error) {
    console.log("status wait failed:", error.message);
    const current = await send("Runtime.evaluate", {
      expression: `(() => {
        const host = document.getElementById("bili-skip-self-root");
        if (!host || !host.shadowRoot) return null;
        return {
          text: host.shadowRoot.querySelector(".status-text")?.textContent || "",
          detail: host.shadowRoot.querySelector(".detail")?.textContent || ""
        };
      })()`,
      returnByValue: true,
    });
    console.log("current panel:", JSON.stringify(current.result?.value));
  }

  if (status) console.log("panel status:", JSON.stringify(status));

  const hasRoot = await send("Runtime.evaluate", {
    expression: `Boolean(document.getElementById("bili-skip-self-root"))`,
    returnByValue: true,
  });
  console.log("content script injected:", hasRoot.result?.value);

  if (exceptions.length) console.log("runtime errors:", exceptions);
  if (!hasRoot.result?.value) process.exitCode = 1;

  const swTarget = allTargets.find(
    (item) => item.type === "service_worker" && /\/bili-background\.js$/.test(item.url),
  );
  if (swTarget) {
    const extensionId = new URL(swTarget.url).host;
    await send("Page.navigate", {
      url: `chrome-extension://${extensionId}/options.html`,
    });
    await waitFor(async () => {
      const result = await send("Runtime.evaluate", {
        expression: `({ href: location.href, ready: document.readyState, provider: document.getElementById("llm-provider")?.value || "" })`,
        returnByValue: true,
      });
      const value = result.result?.value;
      return value && value.href.includes("options.html") && value.ready === "complete" && value.provider
        ? value
        : null;
    }, 15000, "options page");

    const optionsState = await send("Runtime.evaluate", {
      expression: `({ provider: document.getElementById("llm-provider").value, helperUrl: document.getElementById("helper-url").value, enabled: document.getElementById("enabled").checked })`,
      returnByValue: true,
    });
    console.log("options state:", JSON.stringify(optionsState.result?.value));

    await send("Runtime.evaluate", {
      expression: `document.getElementById("save").click(); true`,
      returnByValue: true,
    });
    await sleep(800);
    const saveStatus = await send("Runtime.evaluate", {
      expression: `document.getElementById("save-status")?.textContent || ""`,
      returnByValue: true,
    });
    console.log("options save status:", JSON.stringify(saveStatus.result?.value));
  } else {
    console.log("extension service worker target not found");
  }
} finally {
  try {
    ws?.close();
  } catch {}
  try {
    execFileSync("taskkill", ["/PID", String(chrome.pid), "/T", "/F"], { stdio: "ignore" });
  } catch {}
  await sleep(500);
  try {
    rmSync(profile, { recursive: true, force: true });
  } catch {}
}
