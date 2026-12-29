import { spawn, execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const extensionDir = resolve(root, "dist");
const chromePath =
  process.env.CHROME_PATH || "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const videoUrl = process.env.SMOKE_URL || "https://www.bilibili.com/video/BV1bY4y1v7Mb/";
const port = Number(process.env.SMOKE_PORT || 9334);
const profile = mkdtempSync(join(tmpdir(), "bili-skip-e2e-"));

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function jsonReply(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(text),
  });
  res.end(text);
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

function startServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, "127.0.0.1", () => {
      resolve({ server, port: server.address().port });
    });
  });
}

const helperLog = [];
const helper = await startServer(async (req, res) => {
  helperLog.push(`${req.method} ${req.url}`);
  if (req.url === "/health" && req.method === "GET") {
    jsonReply(res, 200, { ok: true, model: "mock", device: "cpu", language: "zh" });
    return;
  }
  if (req.url === "/transcribe" && req.method === "POST") {
    const body = await readBody(req);
    helperLog.push(body.slice(0, 160));
    let parsed;
    try {
      parsed = JSON.parse(body);
    } catch {
      jsonReply(res, 400, { detail: "invalid json" });
      return;
    }
    if (!parsed?.bvid) {
      jsonReply(res, 422, {
        detail: [{ type: "missing", loc: ["body", "bvid"], msg: "Field required" }],
      });
      return;
    }
    jsonReply(res, 200, {
      ok: true,
      cached: false,
      language: "zh",
      segments: [
        { start: 0, end: 4, text: "大家好，今天聊聊测试。" },
        { start: 5, end: 25, text: "本期视频由转转赞助，先说说这个二手平台。" },
        { start: 25, end: 60, text: "接下来进入正片内容。" },
      ],
    });
    return;
  }
  jsonReply(res, 404, { detail: "not found" });
});

const llmLog = [];
const llm = await startServer(async (req, res) => {
  if (req.method === "POST" && req.url.endsWith("/chat/completions")) {
    const body = await readBody(req);
    llmLog.push(body.slice(0, 250));
    jsonReply(res, 200, {
      id: "mock",
      choices: [
        {
          message: {
            role: "assistant",
            content: JSON.stringify([
              { start: "00:05", end: "00:25", confidence: 0.95, reason: "mock 品牌口播" },
            ]),
          },
        },
      ],
    });
    return;
  }
  jsonReply(res, 404, { detail: "not found" });
});

if (!existsSync(chromePath)) {
  console.error(`Browser not found: ${chromePath}`);
  process.exit(1);
}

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

let pageWs;
let swWs;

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
      exceptions.push(message.params?.exceptionDetails?.text || "exception");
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
  return { ws, send, exceptions };
}

async function evalPage(send, expression) {
  const result = await send("Runtime.evaluate", {
    expression,
    returnByValue: true,
    awaitPromise: true,
  });
  if (result.exceptionDetails) {
    throw new Error(result.exceptionDetails.text || "evaluate failed");
  }
  return result.result?.value;
}

const mockSettings = {
  enabled: true,
  autoSkip: true,
  skipOnManualSeek: false,
  pauseUntilDetected: false,
  showToast: true,
  minConfidence: 0.7,
  minAdSeconds: 5,
  detectionTimeoutMs: 30000,
  cacheTtlDays: 30,
  helper: { url: `http://127.0.0.1:${helper.port}`, token: "" },
  llm: {
    provider: "custom",
    baseUrl: `http://127.0.0.1:${llm.port}`,
    model: "mock-model",
    apiKey: "",
    timeoutMs: 10000,
  },
};

try {
  const targets = await waitFor(async () => {
    const list = await getJson("/json");
    return list.some((item) => item.type === "page") ? list : null;
  }, 30000, "page target");

  const page =
    targets.find((item) => item.type === "page" && /about:blank|bilibili\.com\/video\//.test(item.url)) ||
    targets.find((item) => item.type === "page");

  pageWs = await connect(page.webSocketDebuggerUrl);
  await pageWs.send("Page.enable");
  await pageWs.send("Page.navigate", { url: videoUrl });

  await waitFor(async () => {
    const state = await evalPage(pageWs.send, `({ href: location.href, ready: document.readyState })`);
    return state && /bilibili\.com\/video\//.test(state.href) && state.ready === "complete" ? state : null;
  }, 30000, "Bilibili page load");

  const swTarget = await waitFor(async () => {
    const list = await getJson("/json");
    return (
      list.find((item) => item.type === "service_worker" && /\/bili-background\.js$/.test(item.url)) || null
    );
  }, 30000, "extension service worker target");

  swWs = await connect(swTarget.webSocketDebuggerUrl);
  await swWs.send("Runtime.evaluate", {
    expression: `chrome.storage.local.set(${JSON.stringify({ settings: mockSettings })}).then(() => true)`,
    awaitPromise: true,
    returnByValue: true,
  });

  await sleep(500);

  await evalPage(
    pageWs.send,
    `(() => {
      const root = document.getElementById("bili-skip-self-root");
      const button = root?.shadowRoot?.querySelector('[data-action="retry"]');
      if (button) { button.click(); return true; }
      return false;
    })()`,
  );

  const status = await waitFor(async () => {
    return await evalPage(
      pageWs.send,
      `(() => {
        const host = document.getElementById("bili-skip-self-root");
        if (!host || !host.shadowRoot) return null;
        const text = host.shadowRoot.querySelector(".status-text")?.textContent || "";
        const detail = host.shadowRoot.querySelector(".detail")?.textContent || "";
        if (text !== "已识别 1 段广告") return null;
        return { text, detail };
      })()`,
    );
  }, 30000, "mock detection result");

  console.log("panel status:", JSON.stringify(status));

  const collapsed = await evalPage(
    pageWs.send,
    `(() => {
      const host = document.getElementById("bili-skip-self-root");
      const panel = host?.shadowRoot?.querySelector(".panel");
      const summary = host?.shadowRoot?.querySelector(".panel-summary");
      const body = host?.shadowRoot?.querySelector(".panel-body");
      return {
        collapsed: Boolean(panel?.classList.contains("collapsed")),
        summary: summary?.textContent || "",
        summaryVisible: Boolean(summary && getComputedStyle(summary).display !== "none"),
        bodyHidden: Boolean(body && getComputedStyle(body).display === "none")
      };
    })()`,
  );
  console.log("collapsed state:", JSON.stringify(collapsed));
  if (!collapsed?.collapsed || !collapsed.summaryVisible || !collapsed.bodyHidden || collapsed.summary !== "已识别 1 段广告") {
    console.log("auto-collapse check failed");
    process.exitCode = 1;
  }

  const videos = await evalPage(
    pageWs.send,
    `Array.from(document.querySelectorAll("video")).map((video) => ({
      w: video.offsetWidth,
      h: video.offsetHeight,
      paused: video.paused,
      ended: video.ended,
      readyState: video.readyState,
      duration: video.duration,
      currentTime: video.currentTime,
      parent: video.parentElement ? video.parentElement.className : "",
      inPlayer: Boolean(video.closest("#bilibili-player, .bpx-player-container")),
      src: (video.currentSrc || "").slice(0, 60)
    }))`,
  );
  console.log("videos:", JSON.stringify(videos));

  const stored = await swWs.send("Runtime.evaluate", {
    expression: `chrome.storage.local.get(null).then((all) => Object.fromEntries(Object.entries(all).filter(([k]) => k.startsWith("det:"))))`,
    awaitPromise: true,
    returnByValue: true,
  });
  console.log("detection cache keys:", Object.keys(stored.result?.value || {}));

  const videoProbe = await evalPage(
    pageWs.send,
    `(() => {
      const video = document.querySelector(".bpx-player-video-wrap video") || document.querySelector("#bilibili-player video") || document.querySelector("video");
      if (!video) return { hasVideo: false };
      video.muted = true;
      video.currentTime = 4.5;
      const promise = video.play();
      if (promise && promise.catch) promise.catch(() => {});
      return { hasVideo: true, duration: video.duration, readyState: video.readyState, paused: video.paused };
    })()`,
  );
  console.log("video probe:", JSON.stringify(videoProbe));

  if (videoProbe?.hasVideo) {
    await sleep(2500);
    const afterSkip = await evalPage(
      pageWs.send,
      `(() => {
        const video = document.querySelector(".bpx-player-video-wrap video") || document.querySelector("#bilibili-player video") || document.querySelector("video");
        const host = document.getElementById("bili-skip-self-root");
        const toastHidden = host?.shadowRoot?.querySelector(".toast")?.hidden;
        const title = host?.shadowRoot?.querySelector(".toast-title")?.textContent || "";
        return { currentTime: video?.currentTime, paused: video?.paused, toastHidden, title };
      })()`,
    );
    console.log("after skip:", JSON.stringify(afterSkip));

    const undo = await evalPage(
      pageWs.send,
      `(() => {
        const host = document.getElementById("bili-skip-self-root");
        const button = host?.shadowRoot?.querySelector(".toast-actions .btn.primary");
        if (!button) return false;
        button.click();
        return true;
      })()`,
    );
    console.log("undo clicked:", undo);
    await sleep(1200);
    const afterUndo = await evalPage(
      pageWs.send,
      `(() => {
        const video = document.querySelector(".bpx-player-video-wrap video") || document.querySelector("#bilibili-player video") || document.querySelector("video");
        return { currentTime: video?.currentTime, paused: video?.paused };
      })()`,
    );
    console.log("after undo:", JSON.stringify(afterUndo));
  }

  console.log("helper requests:", helperLog.slice(0, 4));
  console.log("llm requests:", llmLog.length);
  if (pageWs.exceptions.length) console.log("page errors:", pageWs.exceptions);
  if (swWs.exceptions.length) console.log("sw errors:", swWs.exceptions);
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
  helper.server.close();
  llm.server.close();
  await sleep(500);
  try {
    rmSync(profile, { recursive: true, force: true });
  } catch {}
}
