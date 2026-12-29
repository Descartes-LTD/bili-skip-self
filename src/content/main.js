/**
 * Content-script orchestrator for the video page.
 *
 * It watches URL/video changes, asks the background for ad intervals, feeds
 * segments to SkipController, and owns the always-minimized status panel.
 * The panel expands only on an explicit user click; analysis never expands it.
 */
import { getSettings } from "../shared/storage.js";
import { AutoWebFullscreen } from "./auto-web-fullscreen.js";
import { PlaylistController } from "./playlist-controller.js";
import { PlaylistUI } from "./playlist-ui.js";
import { SkipController } from "./skip-controller.js";
import { OverlayUI } from "./ui.js";
import { findMainVideo, parseVideoUrl } from "./video-utils.js";

const ui = new OverlayUI();
const playlistUI = new PlaylistUI();

const playlistController = new PlaylistController({
  ui: playlistUI,
  onSettingsChanged: async () => getSettings(),
});

new AutoWebFullscreen();

let settings = null;
let currentVideo = null;
let abortPending = null;
let pausedByUs = false;
let lastUrlKey = "";

const current = {
  bvid: "",
  page: 1,
  cid: null,
  title: "",
  duration: 0,
  segments: [],
  status: "idle",
  generation: 0,
};

const controller = new SkipController({
  ui,
  onNotAd: handleNotAd,
});

function pauseIfPlaying() {
  const video = currentVideo || findMainVideo();
  if (!video || video.paused || video.ended) return;
  try {
    video.pause();
    pausedByUs = true;
  } catch {
    // Ignore pause failures.
  }
}

function resumeIfPausedByUs() {
  if (!pausedByUs) return;
  pausedByUs = false;
  const video = currentVideo;
  if (video && video.paused && !video.ended) {
    video.play().catch(() => {});
  }
}

function abortAnalysis() {
  if (abortPending) {
    const abort = abortPending;
    abortPending = null;
    abort();
  }
}

function requestAnalysis(bvid, page, force) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let port = null;
    let heartbeat = 0;

    const requestId = `${Date.now()}-${Math.random().toString(36).slice(2)}`;

    const cleanup = () => {
      if (heartbeat) clearInterval(heartbeat);
      heartbeat = 0;
      try {
        port?.disconnect();
      } catch {
        // Ignore disconnect failures.
      }
    };

    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (abortPending === abortThis) abortPending = null;
      fn(value);
    };

    const abortThis = () => finish(reject, new Error("分析已被新的请求取代"));

    try {
      port = chrome.runtime.connect({ name: "analyze" });
    } catch (error) {
      finish(reject, new Error(`无法连接扩展后台：${error?.message || error}`));
      return;
    }

    abortPending = abortThis;
    heartbeat = setInterval(() => {
      try {
        port.postMessage({ type: "PING" });
      } catch {
        // Port may have closed; onDisconnect will handle it.
      }
    }, 15000);

    port.onMessage.addListener((message) => {
      if (!message || message.type !== "RESULT" || message.requestId !== requestId) return;
      finish(resolve, message);
    });

    port.onDisconnect.addListener(() => {
      if (!settled) {
        finish(reject, new Error("扩展后台连接已断开，请点击“重新分析”。"));
      }
    });

    try {
      port.postMessage({ type: "ANALYZE_VIDEO", requestId, bvid, page, force });
    } catch (error) {
      finish(reject, new Error(`发送分析请求失败：${error?.message || error}`));
    }
  });
}

function analyzeCurrent(parsed, force) {
  const generation = current.generation + 1;
  current.generation = generation;

  abortAnalysis();
  current.bvid = parsed.bvid;
  current.page = parsed.page;
  current.cid = null;
  current.title = "";
  current.duration = 0;
  current.segments = [];
  current.status = "analyzing";

  controller.setSegments([]);
  ui.setVisible(true);
  ui.setStatus({
    text: "正在分析视频…",
    detail: "获取视频信息 → 弹幕预筛 → 局部转写 → LLM 校验",
    kind: "busy",
    busy: true,
  });
  ui.setManualSkipVisible(false);

  if (settings?.pauseUntilDetected) pauseIfPlaying();

  requestAnalysis(parsed.bvid, parsed.page, force)
    .then((result) => {
      if (generation !== current.generation) return;

      if (!result || !result.ok) {
        current.status = "error";
        ui.setStatus({
          text: "识别失败",
          detail: result?.error || "未知错误",
          kind: "error",
        });
        ui.setCollapsed(true);
        resumeIfPausedByUs();
        return;
      }

      current.cid = result.cid;
      current.title = result.title || "";
      current.duration = Number(result.duration) || 0;
      current.segments = Array.isArray(result.segments) ? result.segments : [];
      current.status = "ready";

      controller.setSegments(current.segments);
      controller.evaluateNow();

      const count = current.segments.length;
      const sourceLabel =
        result.strategy === "danmaku+asr"
          ? "弹幕预筛 + 局部转写 + LLM 校验"
          : "完整转写 + LLM 识别";
      const details = [result.cached ? "来自缓存" : sourceLabel];
      if (Array.isArray(result.warnings) && result.warnings.length) {
        details.push(`警告：${result.warnings[0]}`);
      }

      ui.setStatus({
        text: count > 0 ? `已识别 ${count} 段广告` : "未发现广告",
        detail: details.join(" · "),
        kind: "ok",
      });
      ui.setCollapsed(true);
      resumeIfPausedByUs();
    })
    .catch((error) => {
      if (generation !== current.generation) return;
      current.status = "error";
      ui.setStatus({
        text: "识别失败",
        detail: error?.message || String(error),
        kind: "error",
      });
      ui.setCollapsed(true);
      resumeIfPausedByUs();
    });
}

function checkUrl() {
  const parsed = parseVideoUrl();
  const key = parsed ? `${parsed.bvid}#${parsed.page}` : "";
  if (key === lastUrlKey) return;
  lastUrlKey = key;

  if (!parsed) {
    current.generation += 1;
    abortAnalysis();
    current.bvid = "";
    current.page = 1;
    current.cid = null;
    current.title = "";
    current.duration = 0;
    current.segments = [];
    current.status = "idle";
    controller.setSegments([]);
    controller.resetSession();
    ui.setVisible(false);
    resumeIfPausedByUs();
    return;
  }

  current.bvid = parsed.bvid;
  current.page = parsed.page;
  controller.resetSession();

  if (!settings?.enabled) {
    current.cid = null;
    current.segments = [];
    current.status = "disabled";
    controller.setSegments([]);
    ui.setVisible(true);
    ui.setStatus({
      text: "扩展已停用",
      detail: "在设置中启用后会自动分析当前视频",
      kind: "muted",
    });
    return;
  }

  analyzeCurrent(parsed, false);
}

function checkVideo() {
  if (!lastUrlKey) {
    if (currentVideo) {
      currentVideo = null;
      controller.setVideo(null);
    }
    return;
  }

  const video = findMainVideo();
  if (video === currentVideo) return;

  currentVideo = video;
  controller.setVideo(video);

  if (
    video &&
    settings?.enabled &&
    settings.pauseUntilDetected &&
    current.status === "analyzing" &&
    !video.paused
  ) {
    try {
      video.pause();
      pausedByUs = true;
    } catch {
      // Ignore pause failures.
    }
  }
}

function handleNotAd(segment) {
  if (!segment) return;
  if (current.cid) {
    chrome.runtime
      .sendMessage({
        type: "MARK_NOT_AD",
        cid: current.cid,
        segment: { start: segment.start, end: segment.end },
      })
      .catch(() => {});
  }

  current.segments = current.segments.filter((item) => item.id !== segment.id);
  controller.setSegments(current.segments);

  if (current.segments.length === 0) {
    ui.setStatus({
      text: "未发现广告",
      detail: "已根据你的反馈忽略该片段",
      kind: "ok",
    });
  } else {
    ui.setStatus({
      text: `已识别 ${current.segments.length} 段广告`,
      detail: "已忽略一个片段",
      kind: "ok",
    });
  }
}

function openOptions() {
  chrome.runtime.sendMessage({ type: "OPEN_OPTIONS" }).catch(() => {});
}

async function handleStorageChanged(changes, area) {
  if (area !== "local" || !changes.settings) return;

  const wasEnabled = Boolean(settings?.enabled);
  settings = await getSettings();
  controller.setSettings(settings);

  if (wasEnabled && !settings.enabled) {
    current.generation += 1;
    abortAnalysis();
    controller.setSegments([]);
    controller.resetSession();
    current.segments = [];
    current.status = "disabled";
    resumeIfPausedByUs();
    if (lastUrlKey) {
      ui.setVisible(true);
      ui.setStatus({
        text: "扩展已停用",
        detail: "在设置中启用后会自动分析当前视频",
        kind: "muted",
      });
    }
    return;
  }

  if (!wasEnabled && settings.enabled) {
    const parsed = parseVideoUrl();
    if (parsed) analyzeCurrent(parsed, false);
  }
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type !== "PLAYLIST_ADD_REQUEST") return false;
  if (parseVideoUrl()) {
    sendResponse({ ok: false, error: "播放页不提供加入播放列表入口" });
    return false;
  }
  playlistUI.openAddDialog(message.video);
  sendResponse({ ok: true });
  return false;
});

async function init() {
  settings = await getSettings();
  controller.setSettings(settings);

  ui.bind({
    onManualSkip: () => controller.skipCurrentManually(),
    onRetry: () => {
      const parsed = parseVideoUrl();
      if (parsed) analyzeCurrent(parsed, true);
    },
    onSettings: openOptions,
  });

  checkUrl();
  checkVideo();

  setInterval(checkUrl, 500);
  setInterval(checkVideo, 500);

  chrome.storage.onChanged.addListener((changes, area) => {
    handleStorageChanged(changes, area).catch((error) => {
      console.error("[Bili Skip Self] settings update failed", error);
    });
  });
}

init().catch((error) => {
  console.error("[Bili Skip Self] init failed", error);
  ui.setVisible(true);
  ui.setStatus({
    text: "初始化失败",
    detail: error?.message || String(error),
    kind: "error",
  });
});
