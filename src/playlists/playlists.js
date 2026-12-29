/**
 * Extension page for central playlist management.
 *
 * Reads/writes through the background PLAYLIST_* message API (never directly to
 * storage), renders the selected playlist, and supports HTML5 drag-and-drop
 * reordering. Drop position is decided by the pointer's upper/lower half of the
 * target row; the resulting id order is sent as PLAYLIST_REORDER.
 */
import {
  buildVideoUrl,
  parseBilibiliVideoUrl,
} from "../shared/playlist.js";
import { formatClock } from "../shared/time.js";

const NEW_VALUE = "__new__";

const els = {
  openSettings: document.getElementById("open-settings"),
  refresh: document.getElementById("refresh"),
  playlistCount: document.getElementById("playlist-count"),
  playlistList: document.getElementById("playlist-list"),
  sidebarEmpty: document.getElementById("sidebar-empty"),
  selectedHeader: document.getElementById("selected-header"),
  selectedName: document.getElementById("selected-name"),
  selectedMeta: document.getElementById("selected-meta"),
  noSelection: document.getElementById("no-selection"),
  playFirst: document.getElementById("play-first"),
  rename: document.getElementById("rename"),
  delete: document.getElementById("delete"),
  addForm: document.getElementById("add-form"),
  videoUrl: document.getElementById("video-url"),
  targetSelect: document.getElementById("target-select"),
  newNameField: document.getElementById("new-name-field"),
  newName: document.getElementById("new-name"),
  addBtn: document.getElementById("add-btn"),
  status: document.getElementById("status"),
  items: document.getElementById("items"),
  itemsEmpty: document.getElementById("items-empty"),
};

let state = null;
let selectedId = null;
let busy = false;
let dragItemId = null;

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function button(label, className, onClick, title) {
  const node = el("button", `btn ${className || ""}`.trim(), label);
  node.type = "button";
  if (title) node.title = title;
  node.addEventListener("click", onClick);
  return node;
}

function setStatus(text, kind = "") {
  els.status.textContent = text || "";
  els.status.className = `status${kind ? ` ${kind}` : ""}`;
}

async function send(message) {
  const response = await chrome.runtime.sendMessage(message);
  if (!response) throw new Error("扩展后台没有响应");
  if (!response.ok) throw new Error(response.error || "操作失败");
  return response;
}

function playlists() {
  return Array.isArray(state?.playlists) ? state.playlists : [];
}

function selectedPlaylist() {
  return playlists().find((playlist) => playlist.id === selectedId) || null;
}

function totalDuration(playlist) {
  return (playlist?.items || []).reduce((sum, item) => {
    const duration = Number(item.duration);
    return sum + (Number.isFinite(duration) && duration > 0 ? duration : 0);
  }, 0);
}

function normalizeSelection() {
  const list = playlists();
  if (selectedId && list.some((playlist) => playlist.id === selectedId)) return;
  const preferred = list.find((playlist) => playlist.id === state?.lastPlaylistId);
  selectedId = preferred?.id || list[0]?.id || null;
}

function applyState(nextState) {
  state = nextState && typeof nextState === "object" ? nextState : { playlists: [] };
  normalizeSelection();
  render();
}

function renderSidebar() {
  const list = playlists();
  els.playlistCount.textContent = list.length ? `${list.length} 个` : "";
  els.sidebarEmpty.hidden = list.length > 0;
  els.playlistList.replaceChildren();

  for (const playlist of list) {
    const item = el("button", `playlist-item${playlist.id === selectedId ? " active" : ""}`);
    item.type = "button";
    item.appendChild(el("span", "name", playlist.name || "未命名列表"));
    item.appendChild(
      el(
        "span",
        "meta",
        `${(playlist.items || []).length} 首 · ${formatClock(totalDuration(playlist))}`,
      ),
    );
    item.addEventListener("click", async () => {
      selectedId = playlist.id;
      render();
      try {
        await send({ type: "PLAYLIST_SET_LAST", playlistId: playlist.id });
      } catch {
        // Not critical; selection is still valid in this page.
      }
    });
    els.playlistList.appendChild(item);
  }
}

function renderAddTargets() {
  const list = playlists();
  const previous = els.targetSelect.value;
  els.targetSelect.replaceChildren();

  for (const playlist of list) {
    const option = el("option", "", `${playlist.name || "未命名列表"}（${(playlist.items || []).length} 首）`);
    option.value = playlist.id;
    els.targetSelect.appendChild(option);
  }
  const newOption = el("option", "", "＋ 新建播放列表");
  newOption.value = NEW_VALUE;
  els.targetSelect.appendChild(newOption);

  const canKeepPrevious =
    previous &&
    (previous === NEW_VALUE || list.some((playlist) => playlist.id === previous));
  els.targetSelect.value = selectedId && list.some((playlist) => playlist.id === selectedId)
    ? selectedId
    : canKeepPrevious
      ? previous
      : list[0]?.id || NEW_VALUE;

  updateNewNameVisibility();
}

function updateNewNameVisibility() {
  const isNew = els.targetSelect.value === NEW_VALUE;
  els.newNameField.hidden = !isNew;
  els.addForm.classList.toggle("no-new-name", !isNew);
}

function clearDragIndicators(except = null) {
  els.items.querySelectorAll(".item").forEach((node) => {
    if (node !== except) node.classList.remove("drop-before", "drop-after");
  });
}

function renderItems(playlist) {
  const items = Array.isArray(playlist?.items) ? playlist.items : [];
  els.items.replaceChildren();
  els.itemsEmpty.hidden = items.length > 0;
  clearDragIndicators();

  items.forEach((item, index) => {
    const row = el("div", "item");
    row.draggable = true;
    row.dataset.itemId = item.id;
    row.appendChild(el("div", "item-index", String(index + 1)));

    const body = el("div", "item-body");
    const link = el("a", "item-title", item.title || item.bvid || "未命名视频");
    link.href = item.url || buildVideoUrl(item.bvid, item.page);
    link.target = "_blank";
    link.rel = "noreferrer";
    link.draggable = false;
    body.appendChild(link);

    const metaParts = [];
    if (item.ownerName) metaParts.push(item.ownerName);
    if (item.part) metaParts.push(item.part);
    if (Number(item.duration) > 0) metaParts.push(formatClock(item.duration));
    if (Number(item.page) > 1) metaParts.push(`P${item.page}`);
    body.appendChild(el("div", "item-meta", metaParts.join(" · ") || item.bvid || ""));
    row.appendChild(body);

    const actions = el("div", "item-actions");

    const upBtn = button("↑", "small", () => moveItem(playlist, index, -1), "上移");
    upBtn.disabled = index === 0;
    const downBtn = button("↓", "small", () => moveItem(playlist, index, 1), "下移");
    downBtn.disabled = index === items.length - 1;
    const playBtn = button("▶ 播放", "small primary", () => startItem(playlist.id, item.id));
    const removeBtn = button("移除", "small danger", () => removeItem(playlist, item));
    actions.append(upBtn, downBtn, playBtn, removeBtn);
    row.appendChild(actions);

    row.addEventListener("dragstart", (event) => {
      if (event.target.closest("button")) {
        event.preventDefault();
        return;
      }
      dragItemId = item.id;
      row.classList.add("dragging");
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData("text/plain", item.id);
    });

    row.addEventListener("dragend", () => {
      dragItemId = null;
      row.classList.remove("dragging");
      clearDragIndicators();
    });

    row.addEventListener("dragover", (event) => {
      if (!dragItemId || dragItemId === item.id) return;
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
      clearDragIndicators(row);
      const rect = row.getBoundingClientRect();
      const after = event.clientY > rect.top + rect.height / 2;
      row.classList.toggle("drop-before", !after);
      row.classList.toggle("drop-after", after);
    });

    row.addEventListener("dragleave", (event) => {
      if (event.relatedTarget && row.contains(event.relatedTarget)) return;
      row.classList.remove("drop-before", "drop-after");
    });

    row.addEventListener("drop", async (event) => {
      event.preventDefault();
      if (!dragItemId || dragItemId === item.id) return;

      const currentPlaylist = selectedPlaylist();
      if (!currentPlaylist || currentPlaylist.id !== playlist.id) {
        dragItemId = null;
        clearDragIndicators();
        return;
      }

      const currentItems = currentPlaylist.items || [];
      const ids = currentItems.map((entry) => entry.id);
      const from = ids.indexOf(dragItemId);
      if (from < 0) {
        dragItemId = null;
        clearDragIndicators();
        return;
      }

      const rect = row.getBoundingClientRect();
      const after = event.clientY > rect.top + rect.height / 2;
      const targetIndex = currentItems.findIndex((entry) => entry.id === item.id);
      if (targetIndex < 0) {
        dragItemId = null;
        clearDragIndicators();
        return;
      }

      ids.splice(from, 1);
      let insertAt = targetIndex + (after ? 1 : 0);
      if (from < insertAt) insertAt -= 1;
      ids.splice(insertAt, 0, dragItemId);
      dragItemId = null;
      clearDragIndicators();

      if (ids.every((id, position) => id === currentItems[position]?.id)) return;
      await mutate(
        { type: "PLAYLIST_REORDER", playlistId: playlist.id, itemIds: ids },
        "已拖拽排序。",
      );
    });

    els.items.appendChild(row);
  });
}

function render() {
  renderSidebar();
  renderAddTargets();

  const playlist = selectedPlaylist();
  if (!playlist) {
    els.selectedHeader.hidden = true;
    els.noSelection.hidden = false;
    els.itemsEmpty.hidden = true;
    els.items.replaceChildren();
    return;
  }

  els.selectedHeader.hidden = false;
  els.noSelection.hidden = true;
  els.selectedName.textContent = playlist.name || "未命名列表";
  els.selectedMeta.textContent = `${(playlist.items || []).length} 首 · 总时长 ${formatClock(totalDuration(playlist))} · 可拖动条目排序`;
  els.playFirst.disabled = !(playlist.items || []).length;
  renderItems(playlist);
}

async function loadState({ announce = false } = {}) {
  try {
    const response = await send({ type: "PLAYLIST_GET_STATE" });
    applyState(response.state);
    if (announce) setStatus("已刷新", "ok");
  } catch (error) {
    setStatus(error?.message || String(error), "error");
  }
}

async function mutate(message, successMessage) {
  if (busy) return;
  busy = true;
  els.addBtn.disabled = true;
  try {
    const response = await send(message);
    applyState(response.state);
    if (successMessage) setStatus(successMessage, "ok");
    return response;
  } catch (error) {
    setStatus(error?.message || String(error), "error");
    return null;
  } finally {
    busy = false;
    els.addBtn.disabled = false;
  }
}

async function startItem(playlistId, itemId) {
  if (busy) return;
  busy = true;
  try {
    await send({
      type: "PLAYLIST_START",
      playlistId,
      itemId,
      newTab: true,
    });
    setStatus("已在新标签页开始播放。", "ok");
  } catch (error) {
    setStatus(error?.message || String(error), "error");
  } finally {
    busy = false;
  }
}

async function moveItem(playlist, index, offset) {
  const ids = (playlist.items || []).map((item) => item.id);
  const target = index + offset;
  if (target < 0 || target >= ids.length) return;
  [ids[index], ids[target]] = [ids[target], ids[index]];
  await mutate(
    { type: "PLAYLIST_REORDER", playlistId: playlist.id, itemIds: ids },
    offset < 0 ? "已上移。" : "已下移。",
  );
}

async function removeItem(playlist, item) {
  const name = item.title || item.bvid || "该视频";
  if (!window.confirm(`从「${playlist.name}」移除：${name}？`)) return;
  await mutate(
    {
      type: "PLAYLIST_REMOVE_ITEM",
      playlistId: playlist.id,
      itemId: item.id,
    },
    "已移除。",
  );
}

function parseVideoInput(raw) {
  const text = String(raw || "").trim();
  if (!text) return null;
  if (/^BV[0-9A-Za-z]+$/i.test(text)) {
    return parseBilibiliVideoUrl(buildVideoUrl(text, 1));
  }
  if (/^www\.bilibili\.com\//i.test(text)) {
    return parseBilibiliVideoUrl(`https://${text}`);
  }
  return parseBilibiliVideoUrl(text);
}

els.addForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (busy) return;

  const video = parseVideoInput(els.videoUrl.value);
  if (!video) {
    setStatus("无法识别视频链接，请输入 B 站视频链接或 BV 号。", "error");
    return;
  }

  const target = els.targetSelect.value;
  const newPlaylistName = target === NEW_VALUE ? els.newName.value.trim() : null;
  if (target === NEW_VALUE && !newPlaylistName) {
    setStatus("请输入新播放列表名称。", "error");
    els.newName.focus();
    return;
  }

  busy = true;
  els.addBtn.disabled = true;
  try {
    const response = await send({
      type: "PLAYLIST_ADD_VIDEO",
      bvid: video.bvid,
      page: video.page,
      playlistId: target === NEW_VALUE ? null : target,
      newPlaylistName,
    });
    selectedId = response.playlist?.id || selectedId;
    applyState(response.state);
    els.videoUrl.value = "";
    els.newName.value = "";
    if (response.duplicate) {
      setStatus("该视频已经在该播放列表中。", "warn");
    } else {
      setStatus(`已加入「${response.playlist?.name || "播放列表"}」。`, "ok");
    }
  } catch (error) {
    setStatus(error?.message || String(error), "error");
  } finally {
    busy = false;
    els.addBtn.disabled = false;
  }
});

els.targetSelect.addEventListener("change", updateNewNameVisibility);

els.playFirst.addEventListener("click", async () => {
  const playlist = selectedPlaylist();
  const first = playlist?.items?.[0];
  if (first) await startItem(playlist.id, first.id);
});

els.rename.addEventListener("click", async () => {
  const playlist = selectedPlaylist();
  if (!playlist || busy) return;
  const name = window.prompt("重命名播放列表", playlist.name || "");
  if (name == null) return;
  await mutate(
    { type: "PLAYLIST_RENAME", playlistId: playlist.id, name },
    "已改名。",
  );
});

els.delete.addEventListener("click", async () => {
  const playlist = selectedPlaylist();
  if (!playlist || busy) return;
  if (!window.confirm(`删除播放列表「${playlist.name}」及其中的 ${playlist.items?.length || 0} 个视频？`)) return;
  await mutate({ type: "PLAYLIST_DELETE", playlistId: playlist.id }, "已删除播放列表。");
});

els.refresh.addEventListener("click", () => loadState({ announce: true }));
els.openSettings.addEventListener("click", () => chrome.runtime.openOptionsPage());

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes.playlistsState) {
    loadState();
  }
});

loadState();
