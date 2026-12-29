/**
 * Pure playlist state model and mutations.
 *
 * State lives in chrome.storage.local (playlistsState). Every mutation returns a
 * new state object so the background can serialize writes through one queue and
 * so the same operations can be unit-tested without Chrome.
 *
 * Invariants:
 * - an empty playlist is removed when its last item is removed/completed;
 * - items are unique by bvid + page inside one playlist;
 * - natural completion removes the current item, manual next/prev does not;
 * - next/previous never wrap.
 */
export const PLAYLIST_STATE_VERSION = 1;

export const PLAYLIST_STORAGE_KEYS = Object.freeze({
  STATE: "playlistsState",
  SESSION_PREFIX: "tab:",
  NEW_TAB_PREF: "playlistNewTab",
});

export function createEmptyPlaylistState() {
  return {
    version: PLAYLIST_STATE_VERSION,
    playlists: [],
    lastPlaylistId: null,
  };
}

export function makeId(prefix) {
  return `${prefix}_${crypto.randomUUID()}`;
}

export function normalizePlaylistName(name) {
  return String(name ?? "")
    .trim()
    .replace(/\s+/g, " ");
}

export function parseBilibiliVideoUrl(input) {
  if (!input) return null;
  let url;
  try {
    url = new URL(String(input), "https://www.bilibili.com");
  } catch {
    return null;
  }

  if (!/^(?:www\.)?bilibili\.com$/i.test(url.hostname)) return null;

  const match = url.pathname.match(/^\/video\/(BV[0-9A-Za-z]+)(?:\/|$)/);
  if (!match) return null;

  const page = Math.max(1, Math.trunc(Number(url.searchParams.get("p")) || 1));
  return {
    bvid: match[1],
    page,
    url: buildVideoUrl(match[1], page),
  };
}

export function buildVideoUrl(bvid, page = 1) {
  const safePage = Math.max(1, Math.trunc(Number(page) || 1));
  return `https://www.bilibili.com/video/${bvid}/?p=${safePage}`;
}

export function itemKey(bvid, page) {
  return `${bvid}:${Math.max(1, Math.trunc(Number(page) || 1))}`;
}

export function playlistsOf(state) {
  return Array.isArray(state?.playlists) ? state.playlists : [];
}

export function getPlaylist(state, playlistId) {
  return playlistsOf(state).find((playlist) => playlist.id === playlistId) || null;
}

export function getItem(playlist, itemId) {
  return playlist?.items?.find((item) => item.id === itemId) || null;
}

export function getItemIndex(playlist, itemId) {
  return (playlist?.items || []).findIndex((item) => item.id === itemId);
}

export function findMemberships(state, bvid, page) {
  const key = itemKey(bvid, page);
  const matches = [];
  for (const playlist of playlistsOf(state)) {
    const item = (playlist.items || []).find((entry) => itemKey(entry.bvid, entry.page) === key);
    if (item) {
      matches.push({ playlist, item });
    }
  }
  return matches;
}

export function validatePlaylistName(state, rawName, excludePlaylistId = null) {
  const name = normalizePlaylistName(rawName);
  if (!name) return { ok: false, error: "播放列表名称不能为空" };
  if (name.length > 40) return { ok: false, error: "播放列表名称不能超过 40 个字符" };

  const duplicate = playlistsOf(state).some(
    (playlist) =>
      playlist.id !== excludePlaylistId &&
      normalizePlaylistName(playlist.name).toLowerCase() === name.toLowerCase(),
  );
  if (duplicate) return { ok: false, error: "已存在同名播放列表" };
  return { ok: true, name };
}

function ensureLastPlaylistId(state) {
  const ids = playlistsOf(state).map((playlist) => playlist.id);
  if (!ids.includes(state.lastPlaylistId)) {
    state.lastPlaylistId = ids[0] || null;
  }
  return state;
}

export function addItemToState(state, { playlistId = null, newPlaylistName = null, item, now = Date.now(), id = null }) {
  if (!item || !item.bvid) return { ok: false, error: "视频信息不完整" };
  const next = {
    version: PLAYLIST_STATE_VERSION,
    playlists: playlistsOf(state).map((playlist) => ({
      ...playlist,
      items: [...(playlist.items || [])],
    })),
    lastPlaylistId: state?.lastPlaylistId ?? null,
  };

  if (newPlaylistName != null) {
    const validation = validatePlaylistName(next, newPlaylistName);
    if (!validation.ok) return validation;
    const playlist = {
      id: id || makeId("pl"),
      name: validation.name,
      createdAt: now,
      updatedAt: now,
      items: [{ ...item, id: item.id || makeId("it") }],
    };
    next.playlists.unshift(playlist);
    next.lastPlaylistId = playlist.id;
    return { ok: true, state: next, playlist, item: playlist.items[0], duplicate: false };
  }

  const playlist = getPlaylist(next, playlistId);
  if (!playlist) return { ok: false, error: "播放列表不存在" };

  const key = itemKey(item.bvid, item.page);
  if (playlist.items.some((entry) => itemKey(entry.bvid, entry.page) === key)) {
    return { ok: true, state: next, playlist, item: null, duplicate: true };
  }

  const newItem = { ...item, id: item.id || makeId("it") };
  playlist.items.push(newItem);
  playlist.updatedAt = now;
  next.lastPlaylistId = playlist.id;
  return { ok: true, state: next, playlist, item: newItem, duplicate: false };
}

export function renamePlaylistInState(state, playlistId, rawName, now = Date.now()) {
  const validation = validatePlaylistName(state, rawName, playlistId);
  if (!validation.ok) return validation;

  const next = {
    version: PLAYLIST_STATE_VERSION,
    playlists: playlistsOf(state).map((playlist) => ({ ...playlist })),
    lastPlaylistId: state?.lastPlaylistId ?? null,
  };
  const playlist = getPlaylist(next, playlistId);
  if (!playlist) return { ok: false, error: "播放列表不存在" };

  playlist.name = validation.name;
  playlist.updatedAt = now;
  return { ok: true, state: next, playlist };
}

export function deletePlaylistFromState(state, playlistId) {
  const next = {
    version: PLAYLIST_STATE_VERSION,
    playlists: playlistsOf(state).filter((playlist) => playlist.id !== playlistId),
    lastPlaylistId: state?.lastPlaylistId ?? null,
  };
  const existed = next.playlists.length !== playlistsOf(state).length;
  ensureLastPlaylistId(next);
  return { ok: true, state: next, existed };
}

export function removeItemFromState(state, playlistId, itemId, now = Date.now()) {
  const next = {
    version: PLAYLIST_STATE_VERSION,
    playlists: playlistsOf(state).map((playlist) => ({
      ...playlist,
      items: [...(playlist.items || [])],
    })),
    lastPlaylistId: state?.lastPlaylistId ?? null,
  };

  const playlist = getPlaylist(next, playlistId);
  if (!playlist) return { ok: false, error: "播放列表不存在" };

  const index = getItemIndex(playlist, itemId);
  if (index < 0) return { ok: false, error: "条目不存在" };

  playlist.items.splice(index, 1);
  playlist.updatedAt = now;

  if (playlist.items.length === 0) {
    next.playlists = next.playlists.filter((entry) => entry.id !== playlistId);
    ensureLastPlaylistId(next);
    return { ok: true, state: next, removed: true, playlistDeleted: true, playlist: null };
  }

  return { ok: true, state: next, removed: true, playlistDeleted: false, playlist };
}

export function reorderPlaylistItems(state, playlistId, orderedIds, now = Date.now()) {
  const playlist = getPlaylist(state, playlistId);
  if (!playlist) return { ok: false, error: "播放列表不存在" };

  const currentIds = (playlist.items || []).map((item) => item.id);
  if (
    !Array.isArray(orderedIds) ||
    orderedIds.length !== currentIds.length ||
    new Set(orderedIds).size !== orderedIds.length ||
    orderedIds.some((id) => !currentIds.includes(id))
  ) {
    return { ok: false, error: "排序参数不正确" };
  }

  const byId = new Map(playlist.items.map((item) => [item.id, item]));
  const next = {
    version: PLAYLIST_STATE_VERSION,
    playlists: playlistsOf(state).map((entry) => ({ ...entry, items: [...(entry.items || [])] })),
    lastPlaylistId: state?.lastPlaylistId ?? null,
  };
  const target = getPlaylist(next, playlistId);
  target.items = orderedIds.map((id) => byId.get(id));
  target.updatedAt = now;
  return { ok: true, state: next, playlist: target };
}

export function nextItemInPlaylist(playlist, currentItemId) {
  const items = playlist?.items || [];
  const index = items.findIndex((item) => item.id === currentItemId);
  if (index < 0) return null;
  return items[index + 1] || null;
}

export function previousItemInPlaylist(playlist, currentItemId) {
  const items = playlist?.items || [];
  const index = items.findIndex((item) => item.id === currentItemId);
  if (index <= 0) return null;
  return items[index - 1] || null;
}

/**
 * Remove the currently completed item from its playlist.
 * Returns the next remaining item after the original position (does not wrap).
 */
export function completeItemInState(state, playlistId, itemId, now = Date.now()) {
  const next = {
    version: PLAYLIST_STATE_VERSION,
    playlists: playlistsOf(state).map((playlist) => ({
      ...playlist,
      items: [...(playlist.items || [])],
    })),
    lastPlaylistId: state?.lastPlaylistId ?? null,
  };

  const playlist = getPlaylist(next, playlistId);
  if (!playlist) {
    return { completed: false, state: next, playlistDeleted: false, nextItem: null, remaining: 0 };
  }

  const index = getItemIndex(playlist, itemId);
  if (index < 0) {
    return { completed: false, state: next, playlistDeleted: false, nextItem: null, remaining: playlist.items.length };
  }

  playlist.items.splice(index, 1);
  playlist.updatedAt = now;

  if (playlist.items.length === 0) {
    next.playlists = next.playlists.filter((entry) => entry.id !== playlistId);
    ensureLastPlaylistId(next);
    return {
      completed: true,
      state: next,
      playlistDeleted: true,
      nextItem: null,
      remaining: 0,
      playlist: null,
    };
  }

  const nextItem = playlist.items[index] || null;
  return {
    completed: true,
    state: next,
    playlistDeleted: false,
    nextItem,
    remaining: playlist.items.length,
    playlist,
  };
}

export function getPlaylistProgress(playlist, itemId) {
  const items = playlist?.items || [];
  const index = items.findIndex((item) => item.id === itemId);
  if (index < 0) return null;
  return {
    index,
    total: items.length,
    hasPrevious: index > 0,
    hasNext: index < items.length - 1,
  };
}

export function clonePlaylistState(state) {
  return {
    version: PLAYLIST_STATE_VERSION,
    playlists: playlistsOf(state).map((playlist) => ({
      ...playlist,
      items: (playlist.items || []).map((item) => ({ ...item })),
    })),
    lastPlaylistId: state?.lastPlaylistId ?? null,
  };
}
