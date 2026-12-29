/**
 * Bilibili view API access plus a small in-memory cache.
 *
 * resolvePageFromView returns the selected page's cid, title, duration, and
 * bvid so the analysis pipeline can pass a complete context to helper/LLM.
 */
import { clamp } from "../shared/time.js";

const VIEW_CACHE_TTL_MS = 5 * 60 * 1000;
const viewCache = new Map();

/**
 * Pure helper so page selection can be tested without Chrome or the network.
 */
export function resolvePageFromView(view, pageNumber = 1) {
  if (!view || typeof view !== "object") {
    throw new Error("视频信息为空");
  }

  const pages = Array.isArray(view.pages) ? view.pages : [];
  if (pages.length > 0) {
    const index = clamp(Math.trunc(Number(pageNumber) || 1), 1, pages.length) - 1;
    const page = pages[index];
    const cid = Number(page?.cid);
    if (!Number.isFinite(cid) || cid <= 0) {
      throw new Error("无法解析视频 cid");
    }

    const part = String(page.part || "").trim();
    const pageNo = Number(page.page) || index + 1;
    let title = String(view.title || "");
    if (pages.length > 1 && part && part !== title) {
      title = `${title} - P${pageNo} ${part}`;
    }
    const duration = Number(page.duration ?? view.duration ?? 0);

    return {
      bvid: String(view.bvid || ""),
      cid,
      page: index + 1,
      pageCount: pages.length,
      part,
      title,
      duration: Number.isFinite(duration) && duration > 0 ? duration : 0,
      pubdate: Number(view.pubdate) || 0,
    };
  }

  const cid = Number(view.cid);
  if (!Number.isFinite(cid) || cid <= 0) {
    throw new Error("无法解析视频 cid");
  }

  const duration = Number(view.duration) || 0;
  return {
    bvid: String(view.bvid || ""),
    cid,
    page: 1,
    pageCount: 1,
    part: "",
    title: view.title || "",
    duration: Number.isFinite(duration) && duration > 0 ? duration : 0,
    pubdate: Number(view.pubdate) || 0,
  };
}

export async function getVideoView(bvid) {
  const key = String(bvid || "").trim();
  if (!/^BV[0-9A-Za-z]+$/i.test(key)) {
    throw new Error("BV 号格式不正确");
  }

  const cached = viewCache.get(key);
  if (cached && Date.now() - cached.at < VIEW_CACHE_TTL_MS) {
    return cached.data;
  }

  const url = `https://api.bilibili.com/x/web-interface/view?bvid=${encodeURIComponent(key)}`;
  let response;
  try {
    response = await fetch(url, {
      credentials: "include",
      headers: { Accept: "application/json" },
    });
  } catch (error) {
    throw new Error(`无法访问 B 站 API：${error?.message || error}`);
  }

  const text = await response.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`B 站 API 返回非 JSON（HTTP ${response.status}）`);
  }

  if (!response.ok || json.code !== 0) {
    throw new Error(`B 站接口错误：${json.message || json.code || response.status}`);
  }

  viewCache.set(key, { at: Date.now(), data: json.data });
  return json.data;
}
