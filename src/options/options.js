/**
 * Options page controller: bind settings form, test helper/LLM connections,
 * clear detection cache, and open the playlist management page.
 */
import { PROVIDER_DEFAULTS, mergeSettings } from "../shared/config.js";
import { clearDetectionCache, getSettings, saveSettings } from "../shared/storage.js";

const $ = (id) => document.getElementById(id);

const els = {
  enabled: $("enabled"),
  autoSkip: $("auto-skip"),
  autoWebFullscreen: $("auto-web-fullscreen"),
  skipOnManualSeek: $("skip-on-manual-seek"),
  pauseUntilDetected: $("pause-until-detected"),
  showToast: $("show-toast"),
  minConfidence: $("min-confidence"),
  minAdSeconds: $("min-ad-seconds"),
  helperUrl: $("helper-url"),
  helperToken: $("helper-token"),
  detectionTimeout: $("detection-timeout"),
  testHelper: $("test-helper"),
  helperStatus: $("helper-status"),
  provider: $("llm-provider"),
  model: $("llm-model"),
  baseUrl: $("llm-base-url"),
  apiKey: $("llm-api-key"),
  testLlm: $("test-llm"),
  llmStatus: $("llm-status"),
  clearCache: $("clear-cache"),
  cacheStatus: $("cache-status"),
  openPlaylists: $("open-playlists"),
  save: $("save"),
  saveStatus: $("save-status"),
};

let loadedSettings = null;

function setStatus(element, text, kind = "") {
  element.textContent = text || "";
  element.className = `status${kind ? ` ${kind}` : ""}`;
}

function fillForm(settings) {
  els.enabled.checked = Boolean(settings.enabled);
  els.autoSkip.checked = Boolean(settings.autoSkip);
  els.autoWebFullscreen.checked = Boolean(settings.autoWebFullscreen);
  els.skipOnManualSeek.checked = Boolean(settings.skipOnManualSeek);
  els.pauseUntilDetected.checked = Boolean(settings.pauseUntilDetected);
  els.showToast.checked = Boolean(settings.showToast);
  els.minConfidence.value = String(settings.minConfidence);
  els.minAdSeconds.value = String(settings.minAdSeconds);

  els.helperUrl.value = settings.helper.url;
  els.helperToken.value = settings.helper.token;
  els.detectionTimeout.value = String(Math.round(settings.detectionTimeoutMs / 1000));

  els.provider.value = settings.llm.provider;
  els.model.value = settings.llm.model;
  els.baseUrl.value = settings.llm.baseUrl;
  els.apiKey.value = settings.llm.apiKey;
}

function collectSettings() {
  const base = loadedSettings || {};
  return mergeSettings({
    ...base,
    enabled: els.enabled.checked,
    autoSkip: els.autoSkip.checked,
    autoWebFullscreen: els.autoWebFullscreen.checked,
    skipOnManualSeek: els.skipOnManualSeek.checked,
    pauseUntilDetected: els.pauseUntilDetected.checked,
    showToast: els.showToast.checked,
    minConfidence: Number(els.minConfidence.value),
    minAdSeconds: Number(els.minAdSeconds.value),
    detectionTimeoutMs: Number(els.detectionTimeout.value) * 1000,
    helper: {
      ...(base.helper || {}),
      url: els.helperUrl.value.trim(),
      token: els.helperToken.value.trim(),
    },
    llm: {
      ...(base.llm || {}),
      provider: els.provider.value,
      baseUrl: els.baseUrl.value.trim(),
      model: els.model.value.trim(),
      apiKey: els.apiKey.value.trim(),
    },
  });
}

function applyProviderDefaults() {
  const provider = els.provider.value;
  const defaults = PROVIDER_DEFAULTS[provider] || { baseUrl: "", model: "" };

  if (provider === "custom") {
    const known = Object.values(PROVIDER_DEFAULTS).some(
      (item) => item.baseUrl && item.baseUrl === els.baseUrl.value.trim(),
    );
    if (known) {
      els.baseUrl.value = "";
      els.model.value = "";
    }
    return;
  }

  els.baseUrl.value = defaults.baseUrl;
  els.model.value = defaults.model;
}

async function ensureHostPermission(baseUrl) {
  if (!baseUrl) return { ok: true };
  try {
    const url = new URL(baseUrl);
    if (url.protocol !== "http:" && url.protocol !== "https:") return { ok: true };
    // Chrome match patterns do not include ports; a host pattern covers every port.
    const origin = `${url.protocol}//${url.hostname}/*`;
    const already = await chrome.permissions.contains({ origins: [origin] });
    if (already) return { ok: true, origin };
    const granted = await chrome.permissions.request({ origins: [origin] });
    return { ok: granted, origin };
  } catch (error) {
    return { ok: false, error: error?.message || String(error) };
  }
}

els.provider.addEventListener("change", applyProviderDefaults);

els.save.addEventListener("click", async () => {
  try {
    const settings = collectSettings();
    const permission = await ensureHostPermission(settings.llm.baseUrl);
    const saved = await saveSettings(settings);
    loadedSettings = saved;

    if (!permission.ok) {
      setStatus(
        els.saveStatus,
        `已保存，但未授权访问 LLM 域名 ${permission.origin || ""}，请求可能失败`,
        "warn",
      );
    } else {
      setStatus(els.saveStatus, "已保存", "ok");
    }
  } catch (error) {
    setStatus(els.saveStatus, `保存失败：${error?.message || error}`, "error");
  }
});

els.testHelper.addEventListener("click", async () => {
  setStatus(els.helperStatus, "测试中…");
  els.testHelper.disabled = true;
  try {
    const result = await chrome.runtime.sendMessage({
      type: "TEST_HELPER",
      helper: {
        url: els.helperUrl.value.trim(),
        token: els.helperToken.value.trim(),
      },
    });
    if (result?.ok) {
      const info = result.info || {};
      const parts = [];
      if (info.model) parts.push(`模型 ${info.model}`);
      if (info.device) parts.push(info.device);
      setStatus(els.helperStatus, `连接成功${parts.length ? `（${parts.join("，")}）` : ""}`, "ok");
    } else {
      setStatus(els.helperStatus, result?.error || "连接失败", "error");
    }
  } catch (error) {
    setStatus(els.helperStatus, `测试失败：${error?.message || error}`, "error");
  } finally {
    els.testHelper.disabled = false;
  }
});

els.testLlm.addEventListener("click", async () => {
  setStatus(els.llmStatus, "测试中…");
  els.testLlm.disabled = true;
  try {
    const llm = {
      provider: els.provider.value,
      baseUrl: els.baseUrl.value.trim(),
      model: els.model.value.trim(),
      apiKey: els.apiKey.value.trim(),
    };
    const permission = await ensureHostPermission(llm.baseUrl);
    if (!permission.ok) {
      setStatus(els.llmStatus, "未授权访问该 LLM 域名，请先点击“保存设置”并允许权限", "warn");
      return;
    }

    const result = await chrome.runtime.sendMessage({ type: "TEST_LLM", llm });
    if (result?.ok) {
      setStatus(els.llmStatus, "连接成功", "ok");
    } else {
      setStatus(els.llmStatus, result?.error || "连接失败", "error");
    }
  } catch (error) {
    setStatus(els.llmStatus, `测试失败：${error?.message || error}`, "error");
  } finally {
    els.testLlm.disabled = false;
  }
});

els.clearCache.addEventListener("click", async () => {
  els.clearCache.disabled = true;
  try {
    const count = await clearDetectionCache();
    setStatus(els.cacheStatus, `已清空 ${count} 条识别缓存`, "ok");
  } catch (error) {
    setStatus(els.cacheStatus, `清空失败：${error?.message || error}`, "error");
  } finally {
    els.clearCache.disabled = false;
  }
});

async function init() {
  try {
    loadedSettings = await getSettings();
    fillForm(loadedSettings);
  } catch (error) {
    setStatus(els.saveStatus, `加载设置失败：${error?.message || error}`, "error");
  }
}

els.openPlaylists?.addEventListener("click", () => {
  chrome.tabs.create({ url: chrome.runtime.getURL("playlists.html") });
});

init();
