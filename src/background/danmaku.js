/**
 * Fetches Bilibili's XML danmaku list for a cid.
 *
 * The XML endpoint is intentionally used first because it needs no protobuf
 * dependency and needs no helper coupling. It can be capped for very dense
 * videos; the caller records a warning and falls back when data is missing.
 */
import { parseDanmakuXml } from "../shared/danmaku.js";

const DANMAKU_TIMEOUT_MS = 15000;

export async function fetchDanmaku(cid, { timeoutMs = DANMAKU_TIMEOUT_MS } = {}) {
  const id = Number(cid);
  if (!Number.isFinite(id) || id <= 0) {
    throw new Error("无法获取弹幕：cid 无效");
  }

  const url = `https://api.bilibili.com/x/v1/dm/list.so?oid=${encodeURIComponent(id)}`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  let response;
  try {
    response = await fetch(url, {
      method: "GET",
      credentials: "include",
      headers: {
        Accept: "application/xml,text/xml,*/*",
      },
      signal: controller.signal,
    });
  } catch (error) {
    if (error?.name === "AbortError") throw new Error("弹幕接口请求超时");
    throw new Error(`无法访问弹幕接口：${error?.message || error}`);
  } finally {
    clearTimeout(timeout);
  }

  const text = await response.text();
  if (!response.ok) {
    throw new Error(`弹幕接口返回 HTTP ${response.status}`);
  }

  const parsed = parseDanmakuXml(text);
  return {
    entries: parsed.entries,
    maxLimit: parsed.maxLimit,
  };
}
