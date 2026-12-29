/**
 * Local FastAPI helper client.
 *
 * transcribeWithHelper optionally passes startSec/endSec so the helper can
 * transcribe only a candidate window; segments are always in absolute video time.
 * HelperError preserves machine-readable codes for the background error paths.
 */
export class HelperError extends Error {
  constructor(message, code = "helper_error") {
    super(message);
    this.name = "HelperError";
    this.code = code;
  }
}

export function joinUrl(base, path) {
  const trimmed = String(base || "").trim().replace(/\/+$/, "");
  const suffix = String(path || "").startsWith("/") ? path : `/${path}`;
  return `${trimmed}${suffix}`;
}

function authHeaders(token) {
  const headers = { Accept: "application/json" };
  if (token) headers["X-Helper-Token"] = token;
  return headers;
}

function normalizeTranscriptSegments(raw) {
  return (Array.isArray(raw) ? raw : [])
    .map((item) => ({
      start: Number(item?.start),
      end: Number(item?.end),
      text: String(item?.text ?? "").replace(/\s+/g, " ").trim(),
    }))
    .filter(
      (item) =>
        Number.isFinite(item.start) &&
        Number.isFinite(item.end) &&
        item.end > item.start &&
        item.text,
    )
    .sort((a, b) => a.start - b.start || a.end - b.end);
}

export async function transcribeWithHelper(
  settings,
  { bvid, cid, page, title, duration, startSec, endSec },
) {
  const baseUrl = settings?.helper?.url;
  if (!baseUrl) throw new HelperError("未配置本地转写服务地址", "helper_config");

  const url = joinUrl(baseUrl, "/transcribe");
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), settings?.detectionTimeoutMs || 180000);
  const range =
    Number.isFinite(Number(startSec)) && Number.isFinite(Number(endSec))
      ? { startSec: Number(startSec), endSec: Number(endSec) }
      : {};

  let response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: {
        ...authHeaders(settings.helper.token),
        "Content-Type": "application/json",
      },
      credentials: "omit",
      body: JSON.stringify({ bvid, cid, page, title, duration, ...range }),
      signal: controller.signal,
    });
  } catch (error) {
    if (error?.name === "AbortError") {
      throw new HelperError("本地转写超时，请检查 helper 日志或换用更小的模型", "helper_timeout");
    }
    throw new HelperError(
      `无法连接本地转写服务（${url}）。请确认 helper 已启动。`,
      "helper_unreachable",
    );
  } finally {
    clearTimeout(timeout);
  }

  const text = await response.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new HelperError(`本地转写服务返回非 JSON（HTTP ${response.status}）`);
  }

  if (!response.ok) {
    if (response.status === 401) {
      throw new HelperError("本地转写服务令牌不匹配", "helper_auth");
    }
    const detail = typeof json?.detail === "string" ? json.detail : text.slice(0, 300);
    throw new HelperError(`本地转写服务错误：${detail || response.status}`, "helper_error");
  }

  const segments = normalizeTranscriptSegments(json.segments);
  return {
    segments,
    language: String(json.language || ""),
    cached: Boolean(json.cached),
    range: json.range && typeof json.range === "object" ? json.range : null,
  };
}

export async function checkHelperHealth(helperSettings, timeoutMs = 5000) {
  const baseUrl = helperSettings?.url;
  if (!baseUrl) throw new HelperError("未配置本地转写服务地址", "helper_config");

  const url = joinUrl(baseUrl, "/health");
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(url, {
      method: "GET",
      headers: authHeaders(helperSettings.token),
      credentials: "omit",
      signal: controller.signal,
    });
    const text = await response.text();
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      throw new HelperError(`本地服务返回非 JSON（HTTP ${response.status}）`);
    }
    if (!response.ok) {
      if (response.status === 401) throw new HelperError("本地转写服务令牌不匹配", "helper_auth");
      throw new HelperError(`本地服务错误：${json?.detail || response.status}`);
    }
    return { ok: true, info: json };
  } catch (error) {
    if (error instanceof HelperError) throw error;
    if (error?.name === "AbortError") throw new HelperError("连接本地服务超时", "helper_timeout");
    throw new HelperError(`无法连接本地转写服务（${url}）`, "helper_unreachable");
  } finally {
    clearTimeout(timeout);
  }
}
