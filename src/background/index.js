/**
 * Background entry point: ad-analysis orchestration, caching, and message routing.
 *
 * Ad pipeline:
 *   cache → view → danmaku windows → local candidates → danmaku LLM
 *   → partial ASR (anchor candidates are mandatory) → ASR verification LLM
 *   → stop after the first confirmed ad, otherwise full-ASR fallback.
 *
 * One video currently yields at most one confirmed segment. Strong time-code
 * anchors are never vetoed by the danmaku LLM: real samples exist where viewers
 * only leave an end timestamp and never discuss the advertised product.
 */
import { DETECTOR_VERSION } from "../shared/config.js";
import { applyNegativeFeedback, filterSegments } from "../shared/detection.js";
import { buildDanmakuAnalysis, summarizeCandidate } from "../shared/danmaku.js";
import {
  addNegativeFeedback,
  getDetection,
  getSettings,
  saveDetection,
} from "../shared/storage.js";
import { getVideoView, resolvePageFromView } from "./bilibili.js";
import { fetchDanmaku } from "./danmaku.js";
import { checkHelperHealth, transcribeWithHelper } from "./helper.js";
import {
  detectAdsWithLlm,
  detectDanmakuCandidateWithLlm,
  testLlmConnection,
  validateLlmConfig,
  verifyAdWithLlm,
} from "./llm.js";
import { initPlaylistModule } from "./playlists.js";

const inflight = new Map();

function llmFingerprint(llm) {
  return {
    provider: llm?.provider || "",
    model: llm?.model || "",
    baseUrl: llm?.baseUrl || "",
  };
}

function isCacheUsable(cache, settings) {
  if (!cache || typeof cache !== "object") return false;
  if (cache.detector !== DETECTOR_VERSION) return false;
  if (!Number(cache.expiresAt) || Number(cache.expiresAt) <= Date.now()) return false;
  if (!Array.isArray(cache.segments)) return false;

  const expected = llmFingerprint(settings.llm);
  const actual = llmFingerprint(cache.llm);
  return (
    expected.provider === actual.provider &&
    expected.model === actual.model &&
    expected.baseUrl === actual.baseUrl
  );
}

function filterCacheSegments(cache, settings) {
  const withFeedback = applyNegativeFeedback(cache.segments, cache.negativeFeedback);
  return filterSegments(withFeedback, {
    duration: cache.duration || 0,
    minConfidence: settings.minConfidence,
    minAdSeconds: settings.minAdSeconds,
  });
}

function pickBestSegment(segments) {
  return (Array.isArray(segments) ? segments : [])
    .slice()
    .sort((a, b) => (Number(b.confidence) || 0) - (Number(a.confidence) || 0) || a.start - b.start)[0] || null;
}

async function collectDanmaku(view, cid) {
  const statDanmaku = Number(view?.stat?.danmaku) || 0;
  try {
    const result = await fetchDanmaku(cid);
    const warnings = [];
    if (!result.entries.length) {
      warnings.push("未获取到弹幕，回退完整转写。");
    } else if (statDanmaku > 0 && result.entries.length + 20 < statDanmaku) {
      warnings.push(`弹幕数量少于页面统计（${result.entries.length}/${statDanmaku}），可能不完整。`);
    }
    return {
      entries: result.entries,
      warnings,
      stats: {
        fetched: result.entries.length,
        stat: statDanmaku,
        maxLimit: result.maxLimit,
      },
    };
  } catch (error) {
    return {
      entries: [],
      warnings: [`弹幕获取失败，回退完整转写：${error?.message || String(error)}`],
      stats: { fetched: 0, stat: statDanmaku, maxLimit: 0 },
    };
  }
}

async function analyzeDanmakuCandidates(settings, resolved, danmaku) {
  const { bvid, cid, page, title, duration } = resolved;
  const warnings = Array.isArray(danmaku.warnings) ? danmaku.warnings.slice() : [];
  const analysis = buildDanmakuAnalysis({
    entries: danmaku.entries,
    duration,
  });
  const danmakuStats = {
    ...analysis.stats,
    fetched: danmaku.stats?.fetched ?? analysis.stats.entries,
    stat: danmaku.stats?.stat ?? 0,
    maxLimit: danmaku.stats?.maxLimit ?? 0,
  };

  if (!analysis.candidates.length) {
    return {
      confirmed: false,
      segments: [],
      warnings: [...warnings, "没有生成弹幕候选区间，回退完整转写。"],
      llmCalls: 0,
      strategy: "asr-fallback",
      danmakuStats,
    };
  }

  let llmCalls = 0;

  for (const candidate of analysis.candidates) {
    const candidateSummary = summarizeCandidate(
      candidate,
      analysis.windows,
      analysis.targetEvents,
    );

    if (candidate.kind === "content") {
      let candidateResult;
      try {
        llmCalls += 1;
        candidateResult = await detectDanmakuCandidateWithLlm({
          llm: settings.llm,
          title,
          duration,
          candidate: candidateSummary,
        });
      } catch (error) {
        warnings.push(`弹幕内容候选 LLM 判断失败：${error?.message || String(error)}`);
        continue;
      }
      if (!candidateResult.segments.length) {
        warnings.push("弹幕内容候选未被 LLM 确认。");
        continue;
      }
    } else {
      // A time-code anchor is a strong local signal: LLM can add context/reasoning,
      // but a negative danmaku verdict must not veto ASR verification.
      try {
        llmCalls += 1;
        await detectDanmakuCandidateWithLlm({
          llm: settings.llm,
          title,
          duration,
          candidate: candidateSummary,
        });
      } catch (error) {
        warnings.push(`锚点弹幕语义判断失败，继续做 ASR 校验：${error?.message || String(error)}`);
      }
    }

    let transcript;
    try {
      transcript = await transcribeWithHelper(settings, {
        bvid,
        cid,
        page,
        title,
        duration,
        startSec: candidate.start,
        endSec: candidate.end,
      });
    } catch (error) {
      warnings.push(`候选区间转写失败：${error?.message || String(error)}`);
      continue;
    }

    if (!transcript.segments.length) {
      warnings.push("候选区间没有转写结果。");
      continue;
    }

    let verification;
    try {
      llmCalls += 1;
      verification = await verifyAdWithLlm({
        llm: settings.llm,
        title,
        duration,
        candidate: candidateSummary,
        transcriptSegments: transcript.segments,
      });
    } catch (error) {
      const wrapped = new Error(`候选窗口 ASR 校验 LLM 失败：${error?.message || String(error)}`);
      wrapped.code = "llm_error";
      throw wrapped;
    }

    const accepted = filterSegments(verification.segments, {
      duration,
      minConfidence: settings.minConfidence,
      minAdSeconds: settings.minAdSeconds,
    });
    if (!accepted.length) {
      warnings.push("候选窗口 ASR 校验未确认广告。");
      continue;
    }

    const chosen = pickBestSegment(accepted);
    if (!chosen) continue;

    return {
      confirmed: true,
      segments: [chosen],
      warnings,
      llmCalls,
      strategy: "danmaku+asr",
      danmakuStats,
    };
  }

  return {
    confirmed: false,
    segments: [],
    warnings: [...warnings, "弹幕候选均未确认广告，回退完整转写。"],
    llmCalls,
    strategy: "asr-fallback",
    danmakuStats,
  };
}

async function analyzeFullAsr(settings, resolved, warnings, danmakuStats) {
  const { bvid, cid, page, title, duration } = resolved;
  let transcript;
  try {
    transcript = await transcribeWithHelper(settings, {
      bvid,
      cid,
      page,
      title,
      duration,
    });
  } catch (error) {
    throw error;
  }

  if (transcript.segments.length === 0) {
    return {
      segments: [],
      warnings: [...warnings, "转写结果为空，未识别到可分析的语音。"],
      llmCalls: 0,
      strategy: "asr-fallback",
      danmakuStats,
    };
  }

  let detection;
  try {
    detection = await detectAdsWithLlm({
      llm: settings.llm,
      title,
      duration,
      transcriptSegments: transcript.segments,
    });
  } catch (error) {
    const wrapped = new Error(`LLM 识别失败：${error?.message || String(error)}`);
    wrapped.code = "llm_error";
    throw wrapped;
  }

  return {
    segments: detection.segments,
    warnings: [...warnings, ...(detection.warnings || [])],
    llmCalls: Number(detection.chunks) || 0,
    strategy: "asr-fallback",
    danmakuStats,
  };
}

async function analyzeVideo({ bvid, page = 1, force = false }) {
  try {
    const settings = await getSettings();
    if (!settings.enabled) {
      return { ok: false, code: "disabled", error: "扩展已停用，请在设置中启用。" };
    }
    if (!/^BV[0-9A-Za-z]+$/i.test(String(bvid || "").trim())) {
      return { ok: false, code: "invalid_bvid", error: "BV 号格式不正确。" };
    }

    const view = await getVideoView(bvid);
    const resolved = resolvePageFromView(view, page);
    const context = { ...resolved, bvid };
    const { cid, title, duration } = resolved;

    if (!force) {
      const cached = await getDetection(cid);
      if (isCacheUsable(cached, settings)) {
        return {
          ok: true,
          cid,
          bvid,
          title: cached.title || title,
          duration: cached.duration || duration,
          segments: filterCacheSegments(cached, settings),
          cached: true,
          warnings: Array.isArray(cached.warnings) ? cached.warnings : [],
          strategy: cached.strategy || "asr-fallback",
          llmCalls: Number(cached.llmCalls) || 0,
          danmakuStats: cached.danmakuStats || null,
        };
      }
    }

    const existing = inflight.get(cid);
    if (existing) return await existing;

    const promise = (async () => {
      try {
        const llmConfigError = validateLlmConfig(settings.llm);
        if (llmConfigError) {
          return { ok: false, code: "llm_config", error: llmConfigError };
        }

        const danmaku = await collectDanmaku(view, cid);
        let rawSegments = [];
        let warnings = Array.isArray(danmaku.warnings) ? danmaku.warnings.slice() : [];
        let llmCalls = 0;
        let strategy = "asr-fallback";
        let danmakuStats = null;

        if (danmaku.entries.length) {
          const candidateResult = await analyzeDanmakuCandidates(settings, context, danmaku);
          warnings = candidateResult.warnings || warnings;
          llmCalls = candidateResult.llmCalls || 0;
          danmakuStats = candidateResult.danmakuStats || null;

          if (candidateResult.confirmed) {
            rawSegments = candidateResult.segments;
            strategy = "danmaku+asr";
          } else {
            const fallback = await analyzeFullAsr(settings, context, warnings, danmakuStats);
            rawSegments = fallback.segments;
            warnings = fallback.warnings;
            llmCalls += fallback.llmCalls || 0;
          }
        } else {
          const fallback = await analyzeFullAsr(settings, context, warnings, null);
          rawSegments = fallback.segments;
          warnings = fallback.warnings;
          llmCalls += fallback.llmCalls || 0;
        }

        const now = Date.now();
        const ttlMs = Math.max(0, settings.cacheTtlDays) * 24 * 60 * 60 * 1000;
        const cache = {
          cid,
          bvid,
          title,
          duration,
          segments: rawSegments,
          detector: DETECTOR_VERSION,
          llm: llmFingerprint(settings.llm),
          createdAt: now,
          expiresAt: now + ttlMs,
          negativeFeedback: [],
          warnings,
          strategy,
          llmCalls,
          danmakuStats,
        };
        await saveDetection(cid, cache);

        return {
          ok: true,
          cid,
          bvid,
          title,
          duration,
          segments: filterSegments(rawSegments, {
            duration,
            minConfidence: settings.minConfidence,
            minAdSeconds: settings.minAdSeconds,
          }),
          cached: false,
          warnings,
          strategy,
          llmCalls,
          danmakuStats,
        };
      } catch (error) {
        return {
          ok: false,
          code: error?.code || "internal",
          error: error?.message || String(error),
        };
      }
    })();

    inflight.set(cid, promise);
    try {
      return await promise;
    } finally {
      inflight.delete(cid);
    }
  } catch (error) {
    return {
      ok: false,
      code: error?.code || "internal",
      error: error?.message || String(error),
    };
  }
}

async function handleTestHelper(helperOverride) {
  try {
    const settings = await getSettings();
    const helper = helperOverride && typeof helperOverride === "object" ? helperOverride : settings.helper;
    return await checkHelperHealth(helper);
  } catch (error) {
    return {
      ok: false,
      code: error?.code || "helper_error",
      error: error?.message || String(error),
    };
  }
}

async function handleTestLlm(llmOverride) {
  try {
    const settings = await getSettings();
    const llm = llmOverride && typeof llmOverride === "object" ? llmOverride : settings.llm;
    return await testLlmConnection(llm);
  } catch (error) {
    return {
      ok: false,
      code: "llm_error",
      error: error?.message || String(error),
    };
  }
}

async function handleNotAd({ cid, segment }) {
  if (!cid || !segment) return { ok: false, error: "参数不完整" };
  const updated = await addNegativeFeedback(cid, segment);
  return updated ? { ok: true } : { ok: false, error: "未找到该视频的识别缓存" };
}

function safePost(port, message) {
  try {
    port.postMessage(message);
  } catch {
    // Port already disconnected.
  }
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "analyze") return;

  port.onMessage.addListener((message) => {
    if (!message || typeof message !== "object") return;

    if (message.type === "PING") {
      safePost(port, { type: "PONG" });
      return;
    }

    if (message.type === "ANALYZE_VIDEO") {
      const requestId = message.requestId;
      analyzeVideo(message)
        .then((result) => safePost(port, { type: "RESULT", requestId, ...result }))
        .catch((error) =>
          safePost(port, {
            type: "RESULT",
            requestId,
            ok: false,
            code: "internal",
            error: error?.message || String(error),
          }),
        );
    }
  });
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || typeof message !== "object") return false;

  if (message.type === "OPEN_OPTIONS") {
    chrome.runtime.openOptionsPage();
    sendResponse({ ok: true });
    return false;
  }

  if (message.type === "MARK_NOT_AD") {
    handleNotAd(message)
      .then((result) => sendResponse(result))
      .catch((error) => sendResponse({ ok: false, error: error?.message || String(error) }));
    return true;
  }

  if (message.type === "TEST_HELPER") {
    handleTestHelper(message.helper).then((result) => sendResponse(result));
    return true;
  }

  if (message.type === "TEST_LLM") {
    handleTestLlm(message.llm).then((result) => sendResponse(result));
    return true;
  }

  return false;
});

initPlaylistModule();
