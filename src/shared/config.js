/**
 * Defaults and sanitizers shared by the background, options page, and popup.
 *
 * DETECTOR_VERSION is part of the detection cache fingerprint: bump it when the
 * ad-detection pipeline or LLM prompt semantics change so old caches are ignored.
 */
export const DETECTOR_VERSION = "danmaku-asr-llm-v2";

export const STORAGE_KEYS = Object.freeze({
  SETTINGS: "settings",
  DETECTION_PREFIX: "det:",
});

export const PROVIDER_DEFAULTS = Object.freeze({
  deepseek: {
    baseUrl: "https://api.deepseek.com",
    model: "deepseek-chat",
  },
  ollama: {
    baseUrl: "http://127.0.0.1:11434",
    model: "qwen2.5:7b",
  },
  custom: {
    baseUrl: "",
    model: "",
  },
});

export const DEFAULT_SETTINGS = Object.freeze({
  enabled: true,
  autoSkip: true,
  autoWebFullscreen: true,
  skipOnManualSeek: false,
  pauseUntilDetected: false,
  showToast: true,
  minConfidence: 0.7,
  minAdSeconds: 5,
  detectionTimeoutMs: 180000,
  cacheTtlDays: 30,
  helper: {
    url: "http://127.0.0.1:8765",
    token: "",
  },
  llm: {
    provider: "deepseek",
    baseUrl: "https://api.deepseek.com",
    model: "deepseek-chat",
    apiKey: "",
    timeoutMs: 60000,
  },
});

function toFiniteNumber(value, fallback, { min = -Infinity, max = Infinity } = {}) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

/**
 * Deep-merge raw settings from chrome.storage with defaults and sanitize numeric fields.
 */
export function mergeSettings(raw) {
  const source = raw && typeof raw === "object" ? raw : {};
  const helperRaw = source.helper && typeof source.helper === "object" ? source.helper : {};
  const llmRaw = source.llm && typeof source.llm === "object" ? source.llm : {};

  const merged = {
    ...DEFAULT_SETTINGS,
    ...source,
    helper: { ...DEFAULT_SETTINGS.helper, ...helperRaw },
    llm: { ...DEFAULT_SETTINGS.llm, ...llmRaw },
  };

  merged.enabled = Boolean(merged.enabled);
  merged.autoSkip = Boolean(merged.autoSkip);
  merged.autoWebFullscreen = Boolean(merged.autoWebFullscreen);
  merged.skipOnManualSeek = Boolean(merged.skipOnManualSeek);
  merged.pauseUntilDetected = Boolean(merged.pauseUntilDetected);
  merged.showToast = Boolean(merged.showToast);

  merged.minConfidence = toFiniteNumber(merged.minConfidence, DEFAULT_SETTINGS.minConfidence, {
    min: 0,
    max: 1,
  });
  merged.minAdSeconds = toFiniteNumber(merged.minAdSeconds, DEFAULT_SETTINGS.minAdSeconds, {
    min: 1,
    max: 600,
  });
  merged.detectionTimeoutMs = toFiniteNumber(merged.detectionTimeoutMs, DEFAULT_SETTINGS.detectionTimeoutMs, {
    min: 10000,
    max: 600000,
  });
  merged.cacheTtlDays = toFiniteNumber(merged.cacheTtlDays, DEFAULT_SETTINGS.cacheTtlDays, {
    min: 0,
    max: 365,
  });

  merged.helper.url = String(merged.helper.url || "").trim().replace(/\/+$/, "") || DEFAULT_SETTINGS.helper.url;
  merged.helper.token = String(merged.helper.token || "").trim();

  merged.llm.provider = String(merged.llm.provider || "deepseek").trim() || "deepseek";
  merged.llm.baseUrl = String(merged.llm.baseUrl || "").trim().replace(/\/+$/, "");
  merged.llm.model = String(merged.llm.model || "").trim();
  merged.llm.apiKey = String(merged.llm.apiKey || "").trim();
  merged.llm.timeoutMs = toFiniteNumber(merged.llm.timeoutMs, DEFAULT_SETTINGS.llm.timeoutMs, {
    min: 3000,
    max: 600000,
  });

  return merged;
}
