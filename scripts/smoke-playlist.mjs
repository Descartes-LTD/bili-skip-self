import { spawn, execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const extensionDir = resolve(root, "dist");
const chromePath =
  process.env.CHROME_PATH || "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const port = Number(process.env.SMOKE_PORT || 9341);
const profile = mkdtempSync(join(tmpdir(), "bili-playlist-smoke-"));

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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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

async function evalIn(conn, expression) {
  const result = await conn.send("Runtime.evaluate", {
    expression,
    returnByValue: true,
    awaitPromise: true,
  });
  if (result.exceptionDetails) {
    throw new Error(result.exceptionDetails.text || "evaluate failed");
  }
  return result.result?.value;
}

const panelExpression = `(() => {
  const root = document.getElementById("bili-skip-playlist-root");
  if (!root || !root.shadowRoot) return null;
  const s = root.shadowRoot;
  return {
    panelHidden: s.querySelector(".panel").hidden,
    cardButtons: document.querySelectorAll(".bili-skip-playlist-btn").length,
    buttonTexts: Array.from(document.querySelectorAll(".bili-skip-playlist-btn")).slice(0, 3).map(b => b.textContent),
    summary: s.querySelector(".summary")?.textContent || "",
    options: Array.from(s.querySelectorAll(".playlist-select option")).map(o => o.textContent),
    items: Array.from(s.querySelectorAll(".item .title")).map(n => n.textContent),
    modalHidden: s.querySelector(".modal-backdrop").hidden
  };
})()`;

let pageWs;
let swWs;
try {
  const targets = await waitFor(async () => {
    const list = await getJson("/json");
    return list.some((item) => item.type === "page") ? list : null;
  }, 30000, "page target");

  const page = targets.find((item) => item.type === "page");
  pageWs = await connect(page.webSocketDebuggerUrl);
  await pageWs.send("Page.enable");
  await pageWs.send("Page.navigate", {
    url: "https://search.bilibili.com/all?keyword=%E5%8E%9F%E7%A5%9E",
  });

  await waitFor(async () => {
    const state = await evalIn(
      pageWs,
      `({ href: location.href, ready: document.readyState })`,
    );
    return state && state.href.includes("search.bilibili.com") && state.ready === "complete"
      ? state
      : null;
  }, 30000, "search page load");

  await waitFor(async () => {
    const info = await evalIn(pageWs, panelExpression);
    return info && info.cardButtons >= 2 && !info.panelHidden ? info : null;
  }, 30000, "search playlist panel and card buttons");

  const before = await evalIn(pageWs, panelExpression);
  console.log("search before add:", JSON.stringify(before));

  // Click the first card's add button; no playlist exists yet, so the add dialog opens.
  await evalIn(
    pageWs,
    `(() => {
      const button = document.querySelector(".bili-skip-playlist-btn");
      if (button) button.click();
      return Boolean(button);
    })()`,
  );

  await waitFor(async () => {
    const info = await evalIn(pageWs, panelExpression);
    return info && !info.modalHidden ? info : null;
  }, 15000, "add playlist dialog");

  await evalIn(
    pageWs,
    `(() => {
      const root = document.getElementById("bili-skip-playlist-root");
      const s = root.shadowRoot;
      const select = s.querySelector("select.modal-input");
      if (select) {
        select.value = "__new__";
        select.dispatchEvent(new Event("change", { bubbles: true }));
      }
      const input = s.querySelector("input.modal-input");
      input.value = "冒烟测试列表";
      s.querySelector(".modal-actions .btn.primary").click();
      return true;
    })()`,
  );

  await waitFor(async () => {
    const info = await evalIn(pageWs, panelExpression);
    return info && info.modalHidden && info.items.length === 1 ? info : null;
  }, 30000, "first video added");

  // Add a second card to the selected target playlist.
  await evalIn(
    pageWs,
    `(() => {
      const buttons = document.querySelectorAll(".bili-skip-playlist-btn");
      if (buttons[1]) buttons[1].click();
      return buttons.length;
    })()`,
  );

  await waitFor(async () => {
    const info = await evalIn(pageWs, panelExpression);
    return info && info.items.length === 2 ? info : null;
  }, 30000, "second video added");

  const afterAdd = await evalIn(pageWs, panelExpression);
  console.log("search after add:", JSON.stringify(afterAdd));

  const swTarget = await waitFor(async () => {
    const list = await getJson("/json");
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

  const forceEndIfStillPlaying = async (expectedItemCount) => {
    await sleep(1200);
    const current = await readState();
    if ((current?.playlists?.[0]?.items?.length ?? 0) !== expectedItemCount) return;
    try {
      await evalIn(
        pageWs,
        `(() => {
          const video = document.querySelector(".bpx-player-video-wrap video") || document.querySelector("video");
          if (video && !video.ended) video.dispatchEvent(new Event("ended"));
          return true;
        })()`,
      );
    } catch {
      // Page may already be navigating.
    }
  };

  const stateAfterAdd = await readState();
  console.log(
    "state after add:",
    JSON.stringify({
      playlists: stateAfterAdd?.playlists?.length,
      items: stateAfterAdd?.playlists?.[0]?.items?.length,
      names: stateAfterAdd?.playlists?.[0]?.items?.map((item) => item.title),
    }),
  );

  // Start playback from the first item.
  await evalIn(
    pageWs,
    `(() => {
      const root = document.getElementById("bili-skip-playlist-root");
      const row = root.shadowRoot.querySelector(".list .item");
      if (row) row.click();
      return Boolean(row);
    })()`,
  );

  await waitFor(async () => {
    const state = await evalIn(pageWs, `({ href: location.href, ready: document.readyState })`);
    return state && /\/video\/BV/.test(state.href) && state.ready === "complete" ? state : null;
  }, 30000, "playlist navigation to first video");

  const firstUrl = await evalIn(pageWs, `location.href`);
  console.log("first playlist video:", firstUrl);

  const sessionInfo = await waitFor(async () => {
    const result = await swWs.send("Runtime.evaluate", {
      expression: `(async () => {
        const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
        if (!tab) return null;
        const raw = await chrome.storage.session.get("tab:" + tab.id);
        const badge = await chrome.action.getBadgeText({ tabId: tab.id });
        return { tabId: tab.id, session: raw["tab:" + tab.id] || null, badge };
      })()`,
      awaitPromise: true,
      returnByValue: true,
    });
    return result.result?.value?.session ? result.result.value : null;
  }, 15000, "playlist session on video page");
  console.log("session on video page:", JSON.stringify(sessionInfo));

  const fullscreenState = await waitFor(async () => {
    const state = await evalIn(
      pageWs,
      `(() => {
        const button = document.querySelector(".bpx-player-ctrl-web");
        return {
          entered: Boolean(button?.classList.contains("bpx-state-entered")) || document.body.classList.contains("webscreen-fix"),
          button: button ? button.className : "",
          body: document.body.className
        };
      })()`,
    );
    return state?.entered ? state : null;
  }, 15000, "auto web fullscreen");
  console.log("auto web fullscreen:", JSON.stringify(fullscreenState));

  // Open the popup page in an inactive tab; it should query the active video tab.
  const popupTab = await evalIn(
    swWs,
    `chrome.tabs.create({ url: chrome.runtime.getURL("popup.html"), active: false })`,
  );
  const popupTarget = await waitFor(async () => {
    const list = await getJson("/json");
    return list.find((item) => item.type === "page" && item.url.endsWith("/popup.html")) || null;
  }, 15000, "popup page target");
  const popupWs = await connect(popupTarget.webSocketDebuggerUrl);
  const popupText = await waitFor(async () => {
    const result = await evalIn(
      popupWs,
      `(() => {
        const title = document.querySelector(".current-title")?.textContent || "";
        const name = document.querySelector(".playlist-name")?.textContent || "";
        const progress = document.querySelector(".progress")?.textContent || "";
        const remaining = document.querySelector(".secondary-row .muted")?.textContent || "";
        return title ? { title, name, progress, remaining } : null;
      })()`,
    );
    return result;
  }, 15000, "popup playing state");
  console.log("popup state:", JSON.stringify(popupText));
  try { popupWs.ws.close(); } catch {}
  if (popupTab?.id) {
    await swWs.send("Runtime.evaluate", {
      expression: `chrome.tabs.remove(${Number(popupTab.id)}).then(() => true)`,
      awaitPromise: true,
      returnByValue: true,
    });
  }

  const firstVideo = await waitFor(async () => {
    const probe = await evalIn(
      pageWs,
      `(() => {
        const video = document.querySelector(".bpx-player-video-wrap video") || document.querySelector("video");
        if (!video || !Number.isFinite(video.duration) || video.duration < 5 || video.readyState < 2) return null;
        return { duration: video.duration, readyState: video.readyState };
      })()`,
    );
    return probe ? probe : null;
  }, 30000, "first video element");
  console.log("first video probe:", JSON.stringify(firstVideo));

  await evalIn(
    pageWs,
    `(() => {
      const video = document.querySelector(".bpx-player-video-wrap video") || document.querySelector("video");
      video.muted = true;
      video.currentTime = Math.max(0, video.duration - 0.45);
      const result = video.play();
      if (result && result.catch) result.catch(() => {});
      return true;
    })()`,
  );

  await sleep(600);
  const playProbe = await evalIn(
    pageWs,
    `(() => {
      const video = document.querySelector(".bpx-player-video-wrap video") || document.querySelector("video");
      if (!video) return null;
      if (video.paused && !video.ended) {
        video.muted = true;
        const p = video.play();
        if (p && p.catch) p.catch(() => {});
      }
      return {
        paused: video.paused, ended: video.ended,
        currentTime: video.currentTime, duration: video.duration, readyState: video.readyState
      };
    })()`,
  );
  console.log("after near-end seek:", JSON.stringify(playProbe));

  await forceEndIfStillPlaying(2);

  const stateAfterFirstComplete = await waitFor(async () => {
    const current = await readState();
    return current && current.playlists?.[0]?.items?.length === 1 ? current : null;
  }, 30000, "first playlist item removed on completion");

  console.log(
    "state after first item completes:",
    JSON.stringify({
      playlists: stateAfterFirstComplete?.playlists?.length,
      items: stateAfterFirstComplete?.playlists?.[0]?.items?.length,
      titles: stateAfterFirstComplete?.playlists?.[0]?.items?.map((item) => item.title),
    }),
  );

  const expectedSecond = stateAfterFirstComplete.playlists[0].items[0];
  await waitFor(async () => {
    const state = await evalIn(pageWs, `({ href: location.href, ready: document.readyState })`);
    if (!state?.href) return false;
    const match = state.href.match(/\/video\/(BV[0-9A-Za-z]+)/i);
    const pageNo = Number(new URL(state.href).searchParams.get("p") || 1);
    return (
      state.ready === "complete" &&
      Boolean(match) &&
      match[1] === expectedSecond.bvid &&
      pageNo === expectedSecond.page
    );
  }, 30000, "playlist navigation to second video after completion");

  await sleep(1000);
  const secondUrl = await evalIn(pageWs, `location.href`);
  console.log("second playlist video:", secondUrl);

  let secondSession;
  try {
    secondSession = await waitFor(async () => {
      const result = await swWs.send("Runtime.evaluate", {
        expression: `(async () => {
          const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
          if (!tab) return null;
          const raw = await chrome.storage.session.get("tab:" + tab.id);
          const badge = await chrome.action.getBadgeText({ tabId: tab.id });
          return { tabId: tab.id, session: raw["tab:" + tab.id] || null, badge };
        })()`,
        awaitPromise: true,
        returnByValue: true,
      });
      return result.result?.value?.session ? result.result.value : null;
    }, 15000, "session on second video");
  } catch (error) {
    const debug = await swWs.send("Runtime.evaluate", {
      expression: `(async () => {
        const tabs = await chrome.tabs.query({});
        const sessions = await chrome.storage.session.get(null);
        return { tabs: tabs.map(t => ({ id: t.id, active: t.active, url: t.url, windowId: t.windowId })), sessions };
      })()`,
      awaitPromise: true,
      returnByValue: true,
    });
    console.log("session debug:", JSON.stringify(debug.result?.value));
    throw error;
  }
  console.log("session on second video:", JSON.stringify(secondSession));

  const secondVideo = await waitFor(async () => {
    const probe = await evalIn(
      pageWs,
      `(() => {
        const video = document.querySelector(".bpx-player-video-wrap video") || document.querySelector("video");
        if (!video || !Number.isFinite(video.duration) || video.duration < 5 || video.readyState < 2) return null;
        return { duration: video.duration, readyState: video.readyState };
      })()`,
    );
    return probe ? probe : null;
  }, 30000, "second video element");

  await evalIn(
    pageWs,
    `(() => {
      const video = document.querySelector(".bpx-player-video-wrap video") || document.querySelector("video");
      video.muted = true;
      video.currentTime = Math.max(0, video.duration - 0.25);
      const result = video.play();
      if (result && result.catch) result.catch(() => {});
      return true;
    })()`,
  );

  await sleep(600);
  await evalIn(
    pageWs,
    `(() => {
      const video = document.querySelector(".bpx-player-video-wrap video") || document.querySelector("video");
      if (video && video.paused && !video.ended) {
        video.muted = true;
        const result = video.play();
        if (result && result.catch) result.catch(() => {});
      }
      return true;
    })()`,
  );

  await forceEndIfStillPlaying(1);

  await waitFor(async () => {
    const state = await readState();
    return state && state.playlists.length === 0 ? state : null;
  }, 30000, "playlist deleted after last item completes");

  console.log("playlist deleted after last item completes");

  // Homepage cards should also offer the add-to-playlist action.
  await pageWs.send("Page.navigate", { url: "https://www.bilibili.com/" });
  const homeInfo = await waitFor(async () => {
    const state = await evalIn(pageWs, `({ href: location.href, ready: document.readyState })`);
    if (!state || !state.href.includes("www.bilibili.com") || state.ready !== "complete") return null;
    const info = await evalIn(pageWs, panelExpression);
    return info && info.cardButtons > 0 && info.panelHidden ? info : null;
  }, 30000, "homepage card buttons");
  console.log("homepage buttons:", JSON.stringify(homeInfo));

  await evalIn(
    pageWs,
    `(() => {
      const button = document.querySelector(".bili-skip-playlist-btn");
      if (button) button.click();
      return Boolean(button);
    })()`,
  );
  await waitFor(async () => {
    const info = await evalIn(pageWs, panelExpression);
    return info && !info.modalHidden ? info : null;
  }, 15000, "homepage add dialog");

  await evalIn(
    pageWs,
    `(() => {
      const root = document.getElementById("bili-skip-playlist-root");
      const s = root.shadowRoot;
      const select = s.querySelector("select.modal-input");
      if (select) {
        select.value = "__new__";
        select.dispatchEvent(new Event("change", { bubbles: true }));
      }
      const input = s.querySelector("input.modal-input");
      input.value = "首页测试列表";
      s.querySelector(".modal-actions .btn.primary").click();
      return true;
    })()`,
  );
  const homeState = await waitFor(async () => {
    const current = await readState();
    return current && current.playlists?.some((playlist) => playlist.name === "首页测试列表" && playlist.items?.length === 1)
      ? current
      : null;
  }, 30000, "homepage video added to new playlist");
  console.log(
    "homepage add result:",
    JSON.stringify(
      homeState.playlists.map((playlist) => ({
        name: playlist.name,
        items: playlist.items?.length,
      })),
    ),
  );

  // UP 主空间页应显示和搜索页一样的播放列表面板，并可快速加入当前目标列表。
  await pageWs.send("Page.navigate", { url: "https://space.bilibili.com/2/video" });
  const spaceInfo = await waitFor(async () => {
    const state = await evalIn(pageWs, `({ href: location.href, ready: document.readyState })`);
    if (!state || !state.href.includes("space.bilibili.com") || state.ready !== "complete") return null;
    const info = await evalIn(pageWs, panelExpression);
    return info && info.cardButtons > 0 && !info.panelHidden ? info : null;
  }, 30000, "space page panel and card buttons");
  console.log("space page buttons:", JSON.stringify(spaceInfo));

  const clickedSpace = await evalIn(
    pageWs,
    `(() => {
      const buttons = Array.from(document.querySelectorAll(".bili-skip-playlist-btn"));
      const button = buttons.find((item) => !item.classList.contains("added"));
      if (!button) return null;
      button.click();
      return { bvid: button.dataset.bvid, page: button.dataset.page };
    })()`,
  );
  if (clickedSpace) {
    const addedSpace = await waitFor(async () => {
      const current = await readState();
      const target = current?.playlists?.find((playlist) => playlist.name === "首页测试列表");
      return target && target.items?.length === 2 ? current : null;
    }, 30000, "space page quick add to selected playlist");
    const buttonState = await evalIn(
      pageWs,
      `(() => {
        const button = document.querySelector('.bili-skip-playlist-btn[data-bvid="${clickedSpace.bvid}"]');
        return button ? { text: button.textContent, added: button.classList.contains("added"), title: button.title } : null;
      })()`,
    );
    console.log(
      "space add result:",
      JSON.stringify({
        clicked: clickedSpace,
        items: addedSpace.playlists.find((playlist) => playlist.name === "首页测试列表")?.items?.length,
        button: buttonState,
      }),
    );
  }

  // With multiple lists, card clicks should show the playlist dropdown.
  await swWs.send("Runtime.evaluate", {
    expression: `chrome.storage.local.get("playlistsState").then((all) => {
      const state = all.playlistsState;
      if (state && !state.playlists.some((playlist) => playlist.id === "pl_smoke_second")) {
        state.playlists.push({
          id: "pl_smoke_second",
          name: "第二个列表",
          createdAt: Date.now(),
          updatedAt: Date.now(),
          items: []
        });
        return chrome.storage.local.set({ playlistsState: state });
      }
      return true;
    })`,
    awaitPromise: true,
    returnByValue: true,
  });

  await waitFor(async () => {
    const info = await evalIn(pageWs, panelExpression);
    return info && info.options.length >= 2 ? info : null;
  }, 15000, "multiple playlist options");

  const clickedMulti = await evalIn(
    pageWs,
    `(() => {
      const buttons = Array.from(document.querySelectorAll(".bili-skip-playlist-btn"));
      const button = buttons.find((item) => !item.classList.contains("added"));
      if (!button) return null;
      button.click();
      return { bvid: button.dataset.bvid, page: button.dataset.page };
    })()`,
  );

  const multiDialog = await waitFor(async () => {
    return evalIn(
      pageWs,
      `(() => {
        const root = document.getElementById("bili-skip-playlist-root");
        const s = root.shadowRoot;
        if (!s || s.querySelector(".modal-backdrop").hidden) return null;
        const select = s.querySelector("select.modal-input");
        return {
          options: Array.from(select?.options || []).map((option) => option.textContent),
          value: select?.value || ""
        };
      })()`,
    );
  }, 15000, "multiple playlist add dialog");

  await evalIn(
    pageWs,
    `(() => {
      const root = document.getElementById("bili-skip-playlist-root");
      const s = root.shadowRoot;
      const select = s.querySelector("select.modal-input");
      select.value = "pl_smoke_second";
      select.dispatchEvent(new Event("change", { bubbles: true }));
      s.querySelector(".modal-actions .btn.primary").click();
      return true;
    })()`,
  );

  const addedMulti = await waitFor(async () => {
    const current = await readState();
    const target = current?.playlists?.find((playlist) => playlist.id === "pl_smoke_second");
    return target && target.items?.length === 1 ? current : null;
  }, 30000, "multi-playlist dropdown add");

  console.log(
    "multi-list add result:",
    JSON.stringify({
      clicked: clickedMulti,
      dialog: multiDialog,
      items: addedMulti.playlists.find((playlist) => playlist.id === "pl_smoke_second")?.items?.length,
    }),
  );

  if (pageWs.exceptions.length) console.log("page errors:", pageWs.exceptions);
  if (swWs.exceptions.length) console.log("sw errors:", swWs.exceptions);
} finally {
  try { pageWs?.ws.close(); } catch {}
  try { swWs?.ws.close(); } catch {}
  try { execFileSync("taskkill", ["/PID", String(browser.pid), "/T", "/F"], { stdio: "ignore" }); } catch {}
  await sleep(500);
  try { rmSync(profile, { recursive: true, force: true }); } catch {}
}
