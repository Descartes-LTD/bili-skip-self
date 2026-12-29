/**
 * Danmaku pre-filter (pure functions; no Chrome or network dependency).
 *
 * Design:
 * - 30s windows and capped summaries keep LLM input bounded by duration, not by
 *   the total number of comments.
 * - "835工程" / "1015工程" / "空降8:35" are viewer-supplied skip targets and are
 *   interpreted as END anchors. The real ad is expected before the target.
 * - Bare decimal numbers are weak signals only; they must not trigger ASR on
 *   their own because prices/versions also look like "1.53W" or "8.35".
 * - The content-only prefilter is a fallback and never relies on brand lists.
 */
import { clamp, formatClock } from "./time.js";

export const DANMAKU_CONFIG = Object.freeze({
  windowSeconds: 30,
  anchorLookbackSeconds: 240,
  anchorMarginSeconds: 30,
  maxAnchorCandidates: 2,
  maxContentCandidates: 2,
  maxTopTexts: 6,
  maxSampleTexts: 6,
  maxTargetExamples: 3,
  maxTargetGroups: 8,
  minContentScore: 70,
});

const CHINESE_DIGITS = Object.freeze({
  零: 0,
  〇: 0,
  一: 1,
  二: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
});

const BOUNDARY_CUE_RE = /(前摇|欢迎回来|空降|广告|恰饭|赞助|商单|植入|推广)/;
const THANKS_RE = /谢/;

function decodeXmlEntities(value) {
  return String(value || "")
    .replace(/&#x([0-9a-f]+);/gi, (_match, hex) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    })
    .replace(/&#(\d+);/g, (_match, dec) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    })
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

export function normalizeDanmaku(raw, duration = 0) {
  const maxDuration = Number(duration);
  const list = Array.isArray(raw) ? raw : [];
  return list
    .map((item) => {
      const t = Number(item?.t ?? item?.progress);
      const text = String(item?.text ?? item?.content ?? "")
        .replace(/\s+/g, " ")
        .trim();
      if (!Number.isFinite(t) || t < 0 || !text) return null;
      if (Number.isFinite(maxDuration) && maxDuration > 0 && t > maxDuration + 1) return null;
      return { t, text };
    })
    .filter(Boolean)
    .sort((a, b) => a.t - b.t || a.text.localeCompare(b.text));
}

export function parseDanmakuXml(xml) {
  const source = String(xml || "");
  const entries = [];
  const pattern = /<d\s+p="([^"]*)"[^>]*>([\s\S]*?)<\/d>/g;
  for (const match of source.matchAll(pattern)) {
    const fields = String(match[1] || "").split(",");
    const t = Number(fields[0]);
    const text = decodeXmlEntities(match[2]);
    if (!Number.isFinite(t) || !text.trim()) continue;
    entries.push({ t, text });
  }
  const maxLimitMatch = source.match(/<maxlimit>(\d+)<\/maxlimit>/);
  const maxLimit = maxLimitMatch ? Number(maxLimitMatch[1]) : 0;
  return {
    entries: normalizeDanmaku(entries),
    maxLimit: Number.isFinite(maxLimit) ? maxLimit : 0,
  };
}

function parseDigitsTarget(digits) {
  const value = String(digits || "");
  if (!/^\d{3,4}$/.test(value)) return null;
  const minutes = value.length === 3 ? Number(value[0]) : Number(value.slice(0, 2));
  const seconds = Number(value.slice(-2));
  if (!Number.isFinite(minutes) || !Number.isFinite(seconds) || seconds >= 60) return null;
  return minutes * 60 + seconds;
}

function parseChineseTarget(text) {
  const value = String(text || "");
  if (!/^[零〇一二三四五六七八九]{3,4}$/.test(value)) return null;
  const digits = [...value].map((char) => CHINESE_DIGITS[char]);
  if (digits.some((digit) => digit == null)) return null;
  if (digits.length === 3) return digits[0] * 60 + digits[1] * 10 + digits[2];
  return digits[0] * 600 + digits[1] * 60 + digits[2] * 10 + digits[3];
}

/**
 * Parse a viewer-supplied skip target. "835工程"/"8.35"/"空降8:35" all mean 08:35.
 * A bare dot number is weak; it is only useful when several support the same target.
 */
export function parseDanmakuTimeTarget(rawText) {
  const text = String(rawText || "").trim();
  if (!text) return null;

  let match = text.match(/空降\s*(\d{1,2})[:：.](\d{2})/);
  if (match) {
    const minutes = Number(match[1]);
    const seconds = Number(match[2]);
    if (seconds < 60) return { target: minutes * 60 + seconds, strength: "strong", kind: "空降时间" };
  }

  match = text.match(/(?<!\d)(\d{3,4})\s*工程/);
  if (match) {
    const target = parseDigitsTarget(match[1]);
    if (target != null) return { target, strength: "strong", kind: "数字+工程" };
  }

  match = text.match(/([零〇一二三四五六七八九]{3,4})工程/);
  if (match) {
    const target = parseChineseTarget(match[1]);
    if (target != null) return { target, strength: "strong", kind: "中文数字+工程" };
  }

  match = text.match(/(?:^|[^\d])(\d{1,2})[:：](\d{2})(?!\d)/);
  if (match) {
    const minutes = Number(match[1]);
    const seconds = Number(match[2]);
    if (seconds < 60) return { target: minutes * 60 + seconds, strength: "strong", kind: "时间格式" };
  }

  match = text.match(/(?:^|[^\d.])(\d{1,2})\.(\d{2})(?![\d.])/);
  if (match) {
    const minutes = Number(match[1]);
    const seconds = Number(match[2]);
    if (seconds < 60) return { target: minutes * 60 + seconds, strength: "weak", kind: "裸数字时间" };
  }

  return null;
}

/** Attach parsed target metadata to danmaku entries, sorted by time. */
export function parseTargetEvents(entries) {
  return (Array.isArray(entries) ? entries : [])
    .map((entry) => {
      const parsed = parseDanmakuTimeTarget(entry.text);
      return parsed ? { t: entry.t, text: entry.text, ...parsed } : null;
    })
    .filter(Boolean)
    .sort((a, b) => a.t - b.t);
}

/**
 * Bucket sorted danmaku into fixed windows. A single cursor keeps this O(N)
 * instead of filtering the full list for every window.
 */
export function buildDanmakuWindows(entries, duration, { windowSeconds = DANMAKU_CONFIG.windowSeconds } = {}) {
  const width = Number(windowSeconds);
  if (!Number.isFinite(width) || width <= 0) return [];
  const sorted = Array.isArray(entries) ? entries.slice().sort((a, b) => a.t - b.t) : [];
  const durationNumber = Number(duration);
  const total =
    Number.isFinite(durationNumber) && durationNumber > 0
      ? durationNumber
      : sorted.length
        ? sorted[sorted.length - 1].t + width
        : 0;
  if (!(total > 0)) return [];

  const windows = [];
  let cursor = 0;
  for (let start = 0; start < total; start += width) {
    const end = Math.min(total, start + width);
    const items = [];
    while (cursor < sorted.length && sorted[cursor].t < end) {
      if (sorted[cursor].t >= start) items.push(sorted[cursor]);
      cursor += 1;
    }
    windows.push({ index: windows.length + 1, start, end, items });
  }
  return windows;
}

function sampleEvenly(list, count) {
  if (!list.length || count <= 0) return [];
  if (list.length <= count) return list.slice();
  const result = [];
  for (let i = 0; i < count; i += 1) {
    const index = Math.floor((i * (list.length - 1)) / Math.max(1, count - 1));
    result.push(list[index]);
  }
  return result;
}

/**
 * Build the bounded, LLM-facing representation of one window. Frequency/sample
 * caps and grouped target examples are essential for high-danmaku videos.
 */
export function summarizeWindow(
  window,
  {
    targetEvents = null,
    maxTopTexts = DANMAKU_CONFIG.maxTopTexts,
    maxSampleTexts = DANMAKU_CONFIG.maxSampleTexts,
    maxTargetExamples = DANMAKU_CONFIG.maxTargetExamples,
    maxTargetGroups = DANMAKU_CONFIG.maxTargetGroups,
  } = {},
) {
  const items = Array.isArray(window?.items) ? window.items : [];
  const frequency = new Map();
  for (const item of items) {
    frequency.set(item.text, (frequency.get(item.text) || 0) + 1);
  }
  const top = [...frequency.entries()]
    .map(([text, count], order) => ({ text, count, order }))
    .sort((a, b) => b.count - a.count || a.order - b.order)
    .slice(0, maxTopTexts)
    .map(({ text, count }) => ({ text, count }));

  const uniqueTexts = [...frequency.keys()];
  const samples = sampleEvenly(uniqueTexts, maxSampleTexts);

  const events = Array.isArray(targetEvents)
    ? targetEvents.filter((event) => event.t >= window.start && event.t < window.end)
    : parseTargetEvents(items);
  const targetGroups = new Map();
  for (const event of events) {
    const key = Math.round(event.target);
    if (!targetGroups.has(key)) {
      targetGroups.set(key, {
        target: key,
        count: 0,
        strongCount: 0,
        examples: [],
      });
    }
    const group = targetGroups.get(key);
    group.count += 1;
    if (event.strength === "strong") group.strongCount += 1;
    if (group.examples.length < maxTargetExamples) {
      group.examples.push({ t: formatClock(event.t), text: event.text });
    }
  }

  return {
    index: window.index,
    start: formatClock(window.start),
    end: formatClock(window.end),
    count: items.length,
    top,
    samples,
    targets: [...targetGroups.values()]
      .sort((a, b) => b.count - a.count || b.strongCount - a.strongCount || a.target - b.target)
      .slice(0, maxTargetGroups)
      .map((group) => ({
        target: formatClock(group.target),
        targetSeconds: group.target,
        count: group.count,
        strongCount: group.strongCount,
        examples: group.examples,
      })),
    cues: {
      boundary: items.filter((item) => BOUNDARY_CUE_RE.test(item.text)).length,
      thanks: items.filter((item) => THANKS_RE.test(item.text)).length,
    },
  };
}

function intervalOverlapRatio(a, b) {
  const overlap = Math.min(a.end, b.end) - Math.max(a.start, b.start);
  if (overlap <= 0) return 0;
  const shorter = Math.min(a.end - a.start, b.end - b.start);
  return shorter > 0 ? overlap / shorter : 0;
}

function dedupeCandidates(candidates) {
  const sorted = candidates.slice().sort((a, b) => b.score - a.score || a.start - b.start);
  const result = [];
  for (const candidate of sorted) {
    if (result.some((existing) => intervalOverlapRatio(existing, candidate) >= 0.5)) continue;
    result.push(candidate);
  }
  return result;
}

/**
 * Turn viewer skip targets into ASR windows. Only strong cues (工程/time/空降)
 * may create an anchor; a target is treated as an end anchor, hence lookback.
 * Overlapping candidates are deduped by score so 8:33/8:35-style variants do not
 * multiply helper/LLM calls.
 */
export function buildAnchorCandidates(
  targetEvents,
  duration,
  {
    lookbackSeconds = DANMAKU_CONFIG.anchorLookbackSeconds,
    marginSeconds = DANMAKU_CONFIG.anchorMarginSeconds,
    maxCandidates = DANMAKU_CONFIG.maxAnchorCandidates,
  } = {},
) {
  const total = Number(duration);
  if (!Number.isFinite(total) || total <= 0) return [];
  const groups = new Map();
  for (const event of Array.isArray(targetEvents) ? targetEvents : []) {
    if (!Number.isFinite(event.target) || event.target < 0) continue;
    const key = Math.round(event.target);
    if (!groups.has(key)) {
      groups.set(key, { target: key, support: 0, strongSupport: 0 });
    }
    const group = groups.get(key);
    group.support += 1;
    if (event.strength === "strong") group.strongSupport += 1;
  }

  const candidates = [];
  for (const group of groups.values()) {
    // Bare dot numbers are usually prices/versions rather than skip targets.
    // Only create an ASR-triggering anchor when at least one strong cue exists.
    if (group.strongSupport === 0) continue;
    const start = clamp(group.target - lookbackSeconds, 0, total);
    const end = clamp(group.target + marginSeconds, 0, total);
    if (!(end > start)) continue;
    const score = group.strongSupport * 10 + group.support * 2;
    candidates.push({
      id: `anchor-${group.target}`,
      kind: "anchor",
      start,
      end,
      target: group.target,
      support: group.support,
      strongSupport: group.strongSupport,
      score,
      reason: "弹幕时间码目标",
    });
  }

  return dedupeCandidates(candidates).slice(0, maxCandidates);
}

function cjkTerms(text) {
  const terms = [];
  const runs = String(text || "").replace(/[^\u4e00-\u9fff]/g, " ").split(/\s+/);
  for (const run of runs) {
    if (run.length < 2) continue;
    for (let size = 2; size <= 3; size += 1) {
      for (let index = 0; index + size <= run.length; index += 1) {
        terms.push(run.slice(index, index + size));
      }
    }
  }
  return terms;
}

function buildWindowScores(windows) {
  const termMaps = windows.map((window) => {
    const map = new Map();
    for (const item of window.items) {
      for (const term of new Set(cjkTerms(item.text))) {
        map.set(term, (map.get(term) || 0) + 1);
      }
    }
    return map;
  });

  const documentFrequency = new Map();
  for (const map of termMaps) {
    for (const term of map.keys()) {
      documentFrequency.set(term, (documentFrequency.get(term) || 0) + 1);
    }
  }

  const windowCount = Math.max(1, windows.length);
  return windows.map((window, index) => {
    const map = termMaps[index];
    let lexical = 0;
    for (const [term, count] of map) {
      const df = documentFrequency.get(term) || 0;
      if (count >= 2 && df <= 3) {
        lexical += count * Math.log((windowCount + 1) / (df + 1));
      }
    }
    const boundary = window.items.filter((item) => BOUNDARY_CUE_RE.test(item.text)).length;
    const thanks = window.items.filter((item) => THANKS_RE.test(item.text)).length;
    const thanksRatio = window.items.length ? thanks / window.items.length : 0;
    const score =
      lexical
      + boundary * 8
      + Math.min(30, window.items.length / 5)
      + (thanks >= 5 && thanksRatio >= 0.35 ? 20 : 0);
    return { window, score };
  });
}

/**
 * Fallback when no time anchor exists: rank windows by rare-term concentration,
 * generic boundary cues, burst size, and thanks flood. This is intentionally
 * coarse; the LLM gates these candidates before ASR.
 */
export function buildContentCandidates(
  windows,
  duration,
  {
    maxCandidates = DANMAKU_CONFIG.maxContentCandidates,
    minScore = DANMAKU_CONFIG.minContentScore,
    windowSeconds = DANMAKU_CONFIG.windowSeconds,
  } = {},
) {
  const total = Number(duration);
  if (!Number.isFinite(total) || total <= 0 || !Array.isArray(windows) || !windows.length) return [];

  const scored = buildWindowScores(windows);
  const seeds = scored
    .filter((entry) => entry.score >= minScore)
    .sort((a, b) => b.score - a.score || a.window.start - b.window.start)
    .slice(0, maxCandidates);

  const candidates = [];
  for (const seed of seeds) {
    const start = Math.max(0, seed.window.start - windowSeconds);
    const end = Math.min(total, seed.window.end + windowSeconds);
    if (!(end > start)) continue;
    candidates.push({
      id: `content-${Math.round(seed.window.start)}-${Math.round(seed.window.end)}`,
      kind: "content",
      start,
      end,
      score: seed.score,
      reason: "弹幕内容异常",
    });
  }
  return dedupeCandidates(candidates).slice(0, maxCandidates);
}

/**
 * One-shot local analysis: normalize, window, parse targets, and choose either
 * anchored candidates or content fallback candidates (never both).
 */
export function buildDanmakuAnalysis({
  entries,
  duration,
  windowSeconds = DANMAKU_CONFIG.windowSeconds,
  ...options
} = {}) {
  const normalized = normalizeDanmaku(entries, duration);
  const windows = buildDanmakuWindows(normalized, duration, { windowSeconds });
  const targetEvents = parseTargetEvents(normalized);
  const anchors = buildAnchorCandidates(targetEvents, duration, options);
  const content = anchors.length ? [] : buildContentCandidates(windows, duration, options);
  const candidates = [...anchors, ...content];
  return {
    entries: normalized,
    windows,
    targetEvents,
    anchors,
    content,
    candidates,
    stats: {
      entries: normalized.length,
      windows: windows.length,
      targetEvents: targetEvents.length,
      candidates: candidates.length,
    },
  };
}

/** Build the exact payload handed to the danmaku-candidate LLM. */
export function summarizeCandidate(
  candidate,
  windows,
  targetEvents,
  {
    maxTopTexts = DANMAKU_CONFIG.maxTopTexts,
    maxSampleTexts = DANMAKU_CONFIG.maxSampleTexts,
    maxTargetExamples = DANMAKU_CONFIG.maxTargetExamples,
    maxTargetGroups = DANMAKU_CONFIG.maxTargetGroups,
  } = {},
) {
  if (!candidate) return null;
  const relevant = (Array.isArray(windows) ? windows : []).filter(
    (window) => window.end > candidate.start && window.start < candidate.end,
  );
  return {
    id: candidate.id,
    kind: candidate.kind,
    start: formatClock(candidate.start),
    end: formatClock(candidate.end),
    target: candidate.target != null ? formatClock(candidate.target) : undefined,
    support: candidate.support,
    strongSupport: candidate.strongSupport,
    reason: candidate.reason,
    windows: relevant.map((window) =>
      summarizeWindow(window, {
        targetEvents,
        maxTopTexts,
        maxSampleTexts,
        maxTargetExamples,
        maxTargetGroups,
      }),
    ),
  };
}
