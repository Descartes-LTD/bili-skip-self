/**
 * Playlist background module: state persistence, per-tab playback sessions,
 * context menus, keyboard commands, popup state, and the playlist message API.
 *
 * State mutations are serialized through withLock(). Playback sessions live in
 * chrome.storage.session under "tab:<tabId>" and are cleared when tabs close or
 * navigate away. Natural playback completion removes the current item; manual
 * next/prev only changes the session cursor.
 */
import {
  PLAYLIST_STORAGE_KEYS,
  addItemToState,
  buildVideoUrl,
  clonePlaylistState,
  completeItemInState,
  createEmptyPlaylistState,
  deletePlaylistFromState,
  findMemberships,
  getItem,
  getPlaylist,
  getPlaylistProgress,
  nextItemInPlaylist,
  normalizePlaylistName,
  parseBilibiliVideoUrl,
  previousItemInPlaylist,
  removeItemFromState,
  renamePlaylistInState,
  reorderPlaylistItems,
} from "../shared/playlist.js";
import { getVideoView, resolvePageFromView } from "./bilibili.js";

const MENU_ID = "bili-playlist-add-link";
const SESSION_PREFIX = PLAYLIST_STORAGE_KEYS.SESSION_PREFIX;

let mutationQueue = Promise.resolve();

function withLock(task) {
  const run = mutationQueue.then(task, task);
  mutationQueue = run.catch(() => {});
  return run;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function loadState() {
  const raw = await chrome.storage.local.get(PLAYLIST_STORAGE_KEYS.STATE);
  const state = raw[PLAYLIST_STORAGE_KEYS.STATE];
  if (!state || !Array.isArray(state.playlists)) return createEmptyPlaylistState();
  return {
    ...createEmptyPlaylistState(),
    ...state,
    playlists: state.playlists.map((playlist) => ({
      ...playlist,
      items: Array.isArray(playlist.items) ? playlist.items : [],
    })),
  };
}

async function saveState(state) {
  await chrome.storage.local.set({ [PLAYLIST_STORAGE_KEYS.STATE]: state });
}

function sessionKey(tabId) {
  return `${SESSION_PREFIX}${tabId}`;
}

async function getSession(tabId) {
  if (!Number.isFinite(Number(tabId))) return null;
  const raw = await chrome.storage.session.get(sessionKey(tabId));
  return raw[sessionKey(tabId)] || null;
}

async function setSession(tabId, session) {
  await chrome.storage.session.set({ [sessionKey(tabId)]: session });
}

async function clearSession(tabId) {
  await chrome.storage.session.remove(sessionKey(tabId));
}

async function getActiveSession(tabId) {
  const session = await getSession(tabId);
  return session && session.active ? session : null;
}

async function notifyTab(tabId, message) {
  try {
    await chrome.tabs.sendMessage(tabId, message);
  } catch {
    // The tab may not have a content script or may be closing.
  }
}

async function notifySessionChanged(tabId) {
  await notifyTab(tabId, { type: "PLAYLIST_SESSION_CHANGED" });
}

async function notifySessionWhenReady(tabId) {
  let delivered = false;
  for (let attempt = 0; attempt < 6 && !delivered; attempt += 1) {
    await sleep(500);
    try {
      await chrome.tabs.sendMessage(tabId, { type: "PLAYLIST_SESSION_CHANGED" });
      delivered = true;
    } catch {
      // Content script may still be loading.
    }
  }
}

async function showToastInTab(tabId, text) {
  await notifyTab(tabId, { type: "PLAYLIST_SHOW_TOAST", text });
}

async function updateBadgeForTab(tabId) {
  try {
    const session = await getActiveSession(tabId);
    if (!session) {
      await chrome.action.setBadgeText({ tabId, text: "" });
      await chrome.action.setTitle({ tabId, title: "Bili Skip Self" });
      return;
    }

    const state = await loadState();
    const playlist = getPlaylist(state, session.playlistId);
    const item = getItem(playlist, session.currentItemId);
    if (!playlist || !item) {
      await clearSession(tabId);
      await chrome.action.setBadgeText({ tabId, text: "" });
      await chrome.action.setTitle({ tabId, title: "Bili Skip Self" });
      return;
    }

    const progress = getPlaylistProgress(playlist, item.id);
    await chrome.action.setBadgeBackgroundColor({ tabId, color: "#008fc0" });
    await chrome.action.setBadgeText({
      tabId,
      text: progress ? `${progress.index + 1}/${progress.total}` : "",
    });
    await chrome.action.setTitle({
      tabId,
      title: progress
        ? `${playlist.name} · 第 ${progress.index + 1}/${progress.total} 首`
        : playlist.name,
    });
  } catch {
    // Tab may have been closed.
  }
}

async function refreshBadges() {
  try {
    const all = await chrome.storage.session.get(null);
    const tabIds = Object.keys(all)
      .filter((key) => key.startsWith(SESSION_PREFIX))
      .map((key) => Number(key.slice(SESSION_PREFIX.length)))
      .filter((id) => Number.isFinite(id));
    for (const tabId of tabIds) {
      await updateBadgeForTab(tabId);
    }
  } catch {
    // Ignore badge refresh failures.
  }
}

async function clearSessionsForPlaylist(playlistId) {
  const all = await chrome.storage.session.get(null);
  const tabIds = [];
  for (const [key, session] of Object.entries(all)) {
    if (!key.startsWith(SESSION_PREFIX)) continue;
    if (session?.playlistId !== playlistId) continue;
    const tabId = Number(key.slice(SESSION_PREFIX.length));
    if (Number.isFinite(tabId)) {
      await chrome.storage.session.remove(key);
      tabIds.push(tabId);
    }
  }
  return tabIds;
}

async function clearSessionsForItem(playlistId, itemId) {
  const all = await chrome.storage.session.get(null);
  const tabIds = [];
  for (const [key, session] of Object.entries(all)) {
    if (!key.startsWith(SESSION_PREFIX)) continue;
    if (session?.playlistId !== playlistId || session?.currentItemId !== itemId) continue;
    const tabId = Number(key.slice(SESSION_PREFIX.length));
    if (Number.isFinite(tabId)) {
      await chrome.storage.session.remove(key);
      tabIds.push(tabId);
    }
  }
  return tabIds;
}

async function getActiveTab() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    return tab || null;
  } catch {
    return null;
  }
}

function isBilibiliPage(url) {
  return /^https:\/\/(?:www\.|search\.|space\.)bilibili\.com(?:\/|$)/i.test(String(url || ""));
}

async function updateMenuVisibility(tabOverride = null) {
  try {
    const tab = tabOverride || (await getActiveTab());
    const url = tab?.url || "";
    const isVideoPage = /^https?:\/\/www\.bilibili\.com\/video\//i.test(url);
    const visible = isBilibiliPage(url) && !isVideoPage;
    await chrome.contextMenus.update(MENU_ID, { visible });
  } catch {
    // Menu may not exist yet.
  }
}

async function setupMenus() {
  try {
    await chrome.contextMenus.removeAll();
  } catch {
    // Ignore.
  }

  try {
    chrome.contextMenus.create(
      {
        id: MENU_ID,
        title: "将链接视频加入播放列表…",
        contexts: ["link"],
        targetUrlPatterns: ["https://www.bilibili.com/video/*"],
        documentUrlPatterns: [
          "https://www.bilibili.com/*",
          "https://search.bilibili.com/*",
          "https://space.bilibili.com/*",
        ],
        visible: false,
      },
      () => {
        void chrome.runtime.lastError;
        updateMenuVisibility();
      },
    );
  } catch {
    // Ignore duplicate menu creation.
  }
}

async function resolveVideoMeta(bvid, page) {
  const safePage = Math.max(1, Math.trunc(Number(page) || 1));
  try {
    const view = await getVideoView(bvid);
    const resolved = resolvePageFromView(view, safePage);
    return {
      bvid,
      page: resolved.page,
      cid: resolved.cid,
      title: resolved.title || bvid,
      part: resolved.part || "",
      ownerName: view.owner?.name || "",
      duration: resolved.duration || 0,
      cover: view.pic || "",
      url: buildVideoUrl(bvid, resolved.page),
    };
  } catch (error) {
    return {
      bvid,
      page: safePage,
      cid: null,
      title: bvid,
      part: "",
      ownerName: "",
      duration: 0,
      cover: "",
      url: buildVideoUrl(bvid, safePage),
      error: error?.message || String(error),
    };
  }
}

async function sendToTabWithRetry(tabId, message) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      await chrome.tabs.sendMessage(tabId, message);
      return true;
    } catch {
      await sleep(400);
    }
  }
  return false;
}

function summarizeSession(tabId, session, playlist, item) {
  const progress = getPlaylistProgress(playlist, item.id);
  const next = nextItemInPlaylist(playlist, item.id);
  const previous = previousItemInPlaylist(playlist, item.id);
  const totalDuration = (playlist.items || []).reduce((sum, entry) => {
    const duration = Number(entry.duration);
    return sum + (Number.isFinite(duration) && duration > 0 ? duration : 0);
  }, 0);
  return {
    tabId,
    playlistId: playlist.id,
    playlistName: playlist.name,
    currentItem: item,
    progress,
    totalDuration,
    hasPrevious: Boolean(previous),
    hasNext: Boolean(next),
    nextItem: next ? { id: next.id, title: next.title, url: next.url } : null,
    previousItem: previous ? { id: previous.id, title: previous.title, url: previous.url } : null,
  };
}

async function advanceTab(tabId, direction) {
  return withLock(async () => {
    const session = await getActiveSession(tabId);
    if (!session) return { ok: false, error: "当前没有播放列表连播" };

    const state = await loadState();
    const playlist = getPlaylist(state, session.playlistId);
    const current = getItem(playlist, session.currentItemId);
    if (!playlist || !current) {
      await clearSession(tabId);
      await updateBadgeForTab(tabId);
      return { ok: false, error: "播放列表会话已失效" };
    }

    const target =
      direction === "prev"
        ? previousItemInPlaylist(playlist, current.id)
        : nextItemInPlaylist(playlist, current.id);

    if (!target) {
      return {
        ok: false,
        disabled: true,
        error: direction === "prev" ? "已经是第一首" : "已经是最后一首",
      };
    }

    const updatedSession = { ...session, currentItemId: target.id };
    await setSession(tabId, updatedSession);
    await updateBadgeForTab(tabId);
    await chrome.tabs.update(tabId, { url: target.url });
    return {
      ok: true,
      navigated: true,
      tabId,
      url: target.url,
      item: target,
      playlistName: playlist.name,
    };
  });
}

async function stopTab(tabId, { toast = false } = {}) {
  const session = await getActiveSession(tabId);
  if (!session) return { ok: false, error: "当前没有播放列表连播" };
  await clearSession(tabId);
  await updateBadgeForTab(tabId);
  await notifySessionChanged(tabId);
  if (toast) await showToastInTab(tabId, "已停止连播");
  return { ok: true };
}

async function togglePlay(tabId) {
  try {
    const response = await chrome.tabs.sendMessage(tabId, { type: "PLAYLIST_TOGGLE_PLAY" });
    if (!response?.ok) return { ok: false, error: response?.error || "无法控制视频播放" };
    return { ok: true, paused: Boolean(response.paused) };
  } catch {
    return { ok: false, error: "当前页面没有可控制的视频" };
  }
}

async function completeCurrentForTab(tabId, { nearEnd = false, bvid = null, page = null } = {}) {
  return withLock(async () => {
    const session = await getActiveSession(tabId);
    if (!session) return { ok: false, ignored: true, error: "当前没有连播会话" };

    let videoBvid = bvid;
    let videoPage = Number(page) || 1;
    if (!videoBvid) {
      const currentTab = await chrome.tabs.get(tabId).catch(() => null);
      const parsed = parseBilibiliVideoUrl(currentTab?.url || "");
      if (parsed) {
        videoBvid = parsed.bvid;
        videoPage = parsed.page;
      }
    }

    const state = await loadState();
    const playlist = getPlaylist(state, session.playlistId);
    const current = getItem(playlist, session.currentItemId);
    if (!playlist || !current) {
      await clearSession(tabId);
      await updateBadgeForTab(tabId);
      return { ok: false, ignored: true, error: "播放列表条目不存在" };
    }

    if (!videoBvid || videoBvid !== current.bvid || videoPage !== current.page) {
      return { ok: false, ignored: true, error: "当前视频与连播会话不一致" };
    }

    const completed = completeItemInState(state, playlist.id, current.id);
    if (!completed.completed) {
      return { ok: false, ignored: true, error: "条目不存在" };
    }

    await saveState(completed.state);

    if (completed.playlistDeleted) {
      await clearSession(tabId);
      await updateBadgeForTab(tabId);
      await notifySessionChanged(tabId);
      return {
        ok: true,
        action: "finished",
        playlistDeleted: true,
        remaining: 0,
        message: "播放列表已清空并删除",
      };
    }

    if (completed.nextItem) {
      await setSession(tabId, { ...session, currentItemId: completed.nextItem.id });
      await updateBadgeForTab(tabId);
      await chrome.tabs.update(tabId, { url: completed.nextItem.url });
      return {
        ok: true,
        action: "navigate",
        playlistDeleted: false,
        remaining: completed.remaining,
        nextItem: completed.nextItem,
      };
    }

    await clearSession(tabId);
    await updateBadgeForTab(tabId);
    await notifySessionChanged(tabId);
    return {
      ok: true,
      action: "finished",
      playlistDeleted: false,
      remaining: completed.remaining,
      message:
        completed.remaining > 0
          ? `已播放到列表末尾，前面还有 ${completed.remaining} 首`
          : "播放列表已播放完毕",
    };
  });
}

async function syncTabSession(tabId, bvid, page) {
  return withLock(async () => {
    if (!bvid) {
      await clearSession(tabId);
      await updateBadgeForTab(tabId);
      return { ok: true, sessionData: null };
    }

    const session = await getActiveSession(tabId);
    if (!session) {
      await updateBadgeForTab(tabId);
      return { ok: true, sessionData: null };
    }

    const state = await loadState();
    const playlist = getPlaylist(state, session.playlistId);
    if (!playlist) {
      await clearSession(tabId);
      await updateBadgeForTab(tabId);
      return { ok: true, sessionData: null };
    }

    let current = getItem(playlist, session.currentItemId);
    if (!current || current.bvid !== bvid || current.page !== Number(page)) {
      const matching = (playlist.items || []).find(
        (item) => item.bvid === bvid && item.page === Number(page),
      );
      if (!matching) {
        await clearSession(tabId);
        await updateBadgeForTab(tabId);
        return { ok: true, sessionData: null };
      }
      current = matching;
      await setSession(tabId, { ...session, currentItemId: current.id });
    }

    await updateBadgeForTab(tabId);
    return {
      ok: true,
      sessionData: summarizeSession(tabId, session, playlist, current),
    };
  });
}

async function getTabPaused(tabId) {
  try {
    const response = await Promise.race([
      chrome.tabs.sendMessage(tabId, { type: "PLAYLIST_GET_VIDEO_STATE" }),
      sleep(600).then(() => null),
    ]);
    return typeof response?.paused === "boolean" ? response.paused : null;
  } catch {
    return null;
  }
}

async function getPopupState(tabId) {
  const tab = await chrome.tabs.get(Number(tabId)).catch(() => null);
  if (!tab) return { ok: false, error: "找不到当前标签页" };

  const parsed = parseBilibiliVideoUrl(tab.url || "");
  const state = await loadState();
  const session = await getActiveSession(Number(tabId));

  if (session) {
    const playlist = getPlaylist(state, session.playlistId);
    const current = getItem(playlist, session.currentItemId);
    if (playlist && current) {
      if (parsed && parsed.bvid === current.bvid && parsed.page === current.page) {
        const base = summarizeSession(Number(tabId), session, playlist, current);
        return {
          ok: true,
          mode: "playing",
          ...base,
          paused: await getTabPaused(Number(tabId)),
        };
      }

      if (parsed) {
        const matching = (playlist.items || []).find(
          (item) => item.bvid === parsed.bvid && item.page === parsed.page,
        );
        if (matching) {
          await setSession(Number(tabId), { ...session, currentItemId: matching.id });
          await updateBadgeForTab(Number(tabId));
          const base = summarizeSession(Number(tabId), session, playlist, matching);
          return {
            ok: true,
            mode: "playing",
            ...base,
            paused: await getTabPaused(Number(tabId)),
          };
        }
      }
    }
  }

  const memberships = parsed
    ? findMemberships(state, parsed.bvid, parsed.page).map(({ playlist, item }) => ({
        playlistId: playlist.id,
        playlistName: playlist.name,
        itemId: item.id,
        itemTitle: item.title,
      }))
    : [];

  if (memberships.length) {
    return {
      ok: true,
      mode: "member",
      tabId: Number(tabId),
      currentVideo: parsed,
      memberships,
      paused: await getTabPaused(Number(tabId)),
    };
  }

  return {
    ok: true,
    mode: "none",
    tabId: Number(tabId),
    currentVideo: parsed,
  };
}

async function startPlaylistForTab(tabId, playlistId, itemId, { newTab = false } = {}) {
  return withLock(async () => {
    const state = await loadState();
    const playlist = getPlaylist(state, playlistId);
    const item = getItem(playlist, itemId);
    if (!playlist || !item) return { ok: false, error: "播放列表条目不存在" };

    const session = {
      playlistId: playlist.id,
      currentItemId: item.id,
      active: true,
      startedAt: Date.now(),
    };

    if (newTab) {
      const tab = await chrome.tabs.create({ url: item.url, active: true });
      if (!tab.id) return { ok: false, error: "无法创建播放标签页" };
      await setSession(tab.id, session);
      state.lastPlaylistId = playlist.id;
      await saveState(state);
      await updateBadgeForTab(tab.id);
      void notifySessionWhenReady(tab.id);
      return { ok: true, newTab: true, tabId: tab.id, url: item.url };
    }

    await setSession(Number(tabId), session);
    state.lastPlaylistId = playlist.id;
    await saveState(state);
    await updateBadgeForTab(Number(tabId));
    await notifySessionChanged(Number(tabId));
    return { ok: true, newTab: false, tabId: Number(tabId), url: item.url };
  });
}

async function handleMessage(message, sender) {
  const type = message?.type;
  const senderTabId = sender?.tab?.id;

  switch (type) {
    case "PLAYLIST_GET_STATE": {
      const state = await loadState();
      return { ok: true, state: clonePlaylistState(state) };
    }

    case "PLAYLIST_SET_LAST": {
      return withLock(async () => {
        const state = await loadState();
        if (message.playlistId === null || getPlaylist(state, message.playlistId)) {
          state.lastPlaylistId = message.playlistId;
          await saveState(state);
        }
        return { ok: true };
      });
    }

    case "PLAYLIST_RESOLVE_VIDEO": {
      const meta = await resolveVideoMeta(message.bvid, message.page);
      return { ok: true, video: meta };
    }

    case "PLAYLIST_ADD_VIDEO": {
      const videoInput = message.video || {};
      const inputBvid = videoInput.bvid || message.bvid;
      const inputPage = videoInput.page || message.page || 1;
      if (!inputBvid) return { ok: false, error: "视频信息不完整" };

      const meta = await resolveVideoMeta(inputBvid, inputPage);
      if (meta.cid == null && !videoInput.title) {
        return { ok: false, error: meta.error || "无法获取视频信息" };
      }

      const item = {
        bvid: meta.bvid,
        page: meta.page,
        cid: meta.cid ?? videoInput.cid ?? null,
        title: videoInput.title || meta.title || meta.bvid,
        part: videoInput.part || meta.part || "",
        ownerName: videoInput.ownerName || meta.ownerName || "",
        duration: meta.duration || videoInput.duration || 0,
        cover: videoInput.cover || meta.cover || "",
        url: buildVideoUrl(meta.bvid, meta.page),
        addedAt: Date.now(),
      };

      return withLock(async () => {
        const state = await loadState();
        const result = addItemToState(state, {
          playlistId: message.playlistId || null,
          newPlaylistName: message.newPlaylistName ?? null,
          item,
        });
        if (!result.ok) return result;
        await saveState(result.state);
        await refreshBadges();
        return {
          ok: true,
          state: clonePlaylistState(result.state),
          playlist: result.playlist,
          item: result.item,
          duplicate: result.duplicate,
        };
      });
    }

    case "PLAYLIST_RENAME": {
      return withLock(async () => {
        const state = await loadState();
        const result = renamePlaylistInState(state, message.playlistId, message.name);
        if (!result.ok) return result;
        await saveState(result.state);
        await refreshBadges();
        return { ok: true, state: clonePlaylistState(result.state), playlist: result.playlist };
      });
    }

    case "PLAYLIST_DELETE": {
      return withLock(async () => {
        const state = await loadState();
        const result = deletePlaylistFromState(state, message.playlistId);
        await saveState(result.state);
        const tabIds = await clearSessionsForPlaylist(message.playlistId);
        for (const tabId of tabIds) await notifySessionChanged(tabId);
        await refreshBadges();
        return { ok: true, state: clonePlaylistState(result.state) };
      });
    }

    case "PLAYLIST_REMOVE_ITEM": {
      return withLock(async () => {
        const state = await loadState();
        const result = removeItemFromState(state, message.playlistId, message.itemId);
        if (!result.ok) return result;
        await saveState(result.state);

        let stoppedTabs = [];
        if (result.playlistDeleted) {
          stoppedTabs = await clearSessionsForPlaylist(message.playlistId);
        } else {
          stoppedTabs = await clearSessionsForItem(message.playlistId, message.itemId);
        }
        for (const tabId of stoppedTabs) await notifySessionChanged(tabId);
        await refreshBadges();
        return {
          ok: true,
          state: clonePlaylistState(result.state),
          playlistDeleted: result.playlistDeleted,
          stoppedTabs,
        };
      });
    }

    case "PLAYLIST_REORDER": {
      return withLock(async () => {
        const state = await loadState();
        const result = reorderPlaylistItems(state, message.playlistId, message.itemIds);
        if (!result.ok) return result;
        await saveState(result.state);
        await refreshBadges();
        return { ok: true, state: clonePlaylistState(result.state), playlist: result.playlist };
      });
    }

    case "PLAYLIST_START": {
      if (!message.newTab && !senderTabId) return { ok: false, error: "缺少标签页信息" };
      return startPlaylistForTab(senderTabId, message.playlistId, message.itemId, {
        newTab: Boolean(message.newTab),
      });
    }

    case "PLAYLIST_SYNC": {
      if (!senderTabId) return { ok: false, error: "缺少标签页信息" };
      return syncTabSession(senderTabId, message.bvid || null, message.page || 1);
    }

    case "PLAYLIST_ITEM_NEAR_END": {
      if (!senderTabId) return { ok: false, error: "缺少标签页信息" };
      return completeCurrentForTab(senderTabId, {
        nearEnd: true,
        bvid: message.bvid || null,
        page: message.page || null,
      });
    }

    case "PLAYLIST_ITEM_ENDED": {
      if (!senderTabId) return { ok: false, error: "缺少标签页信息" };
      return completeCurrentForTab(senderTabId, {
        nearEnd: false,
        bvid: message.bvid || null,
        page: message.page || null,
      });
    }

    case "PLAYLIST_TAB_CONTROL": {
      if (!senderTabId) return { ok: false, error: "缺少标签页信息" };
      if (message.action === "stop") return stopTab(senderTabId, { toast: true });
      if (message.action === "toggle") return togglePlay(senderTabId);
      return advanceTab(senderTabId, message.action);
    }

    case "PLAYLIST_OPEN_MANAGER": {
      const tab = await chrome.tabs.create({
        url: chrome.runtime.getURL("playlists.html"),
        active: true,
      });
      return { ok: true, tabId: tab.id || null };
    }

    case "PLAYLIST_POPUP_STATE": {
      return getPopupState(message.tabId);
    }

    case "PLAYLIST_POPUP_CONTROL": {
      const tabId = Number(message.tabId);
      if (!Number.isFinite(tabId)) return { ok: false, error: "缺少标签页信息" };
      if (message.action === "start") {
        return startPlaylistForTab(tabId, message.playlistId, message.itemId, { newTab: false });
      }
      if (message.action === "stop") return stopTab(tabId, { toast: false });
      if (message.action === "toggle") return togglePlay(tabId);
      return advanceTab(tabId, message.action);
    }

    default:
      return { ok: false, error: `未知播放列表消息：${type}` };
  }
}

export function initPlaylistModule() {
  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!message || typeof message.type !== "string" || !message.type.startsWith("PLAYLIST_")) {
      return false;
    }
    handleMessage(message, sender)
      .then((result) => sendResponse(result))
      .catch((error) =>
        sendResponse({ ok: false, error: error?.message || String(error) }),
      );
    return true;
  });

  chrome.contextMenus.onClicked.addListener(async (info, tab) => {
    if (info.menuItemId !== MENU_ID) return;
    if (!tab?.id) return;
    if (/^https?:\/\/www\.bilibili\.com\/video\//i.test(tab.url || "")) return;

    const parsed = parseBilibiliVideoUrl(info.linkUrl);
    if (!parsed) return;

    const video = await resolveVideoMeta(parsed.bvid, parsed.page);
    await sendToTabWithRetry(tab.id, { type: "PLAYLIST_ADD_REQUEST", video });
  });

  chrome.commands.onCommand.addListener(async (command) => {
    const actions = {
      "playlist-next": "next",
      "playlist-prev": "prev",
      "playlist-stop": "stop",
      "playlist-toggle": "toggle",
    };
    const action = actions[command];
    if (!action) return;

    const tab = await getActiveTab();
    if (!tab?.id) return;

    let result;
    if (action === "stop") result = await stopTab(tab.id, { toast: true });
    else if (action === "toggle") result = await togglePlay(tab.id);
    else result = await advanceTab(tab.id, action);

    if (!result.ok && (result.disabled || result.error === "当前没有播放列表连播")) {
      await showToastInTab(tab.id, result.error || "当前没有播放列表连播");
    }
  });

  chrome.tabs.onRemoved.addListener((tabId) => {
    clearSession(tabId).catch(() => {});
  });

  chrome.tabs.onActivated.addListener(({ tabId }) => {
    updateMenuVisibility().catch(() => {});
    updateBadgeForTab(tabId).catch(() => {});
  });

  chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
    if (!changeInfo.url) return;
    if (tab.active) await updateMenuVisibility(tab);

    if (/^https?:/i.test(changeInfo.url) && !parseBilibiliVideoUrl(changeInfo.url)) {
      const session = await getActiveSession(tabId);
      if (session) {
        await clearSession(tabId);
        await updateBadgeForTab(tabId);
        await notifySessionChanged(tabId);
        return;
      }
    }
    await updateBadgeForTab(tabId);
  });

  chrome.windows.onFocusChanged.addListener(() => {
    updateMenuVisibility().catch(() => {});
  });

  chrome.runtime.onInstalled.addListener(() => {
    setupMenus().catch(() => {});
  });

  chrome.runtime.onStartup.addListener(() => {
    setupMenus().catch(() => {});
  });

  setupMenus().catch(() => {});
}
