/**
 * Playlist UI on Bilibili pages:
 * - injects "＋ 列表" buttons into video cards (home/search/space);
 * - renders the floating panel on search/space pages;
 * - handles right-click add requests;
 * - implements the add dialog (single list = direct add, multiple = dropdown).
 *
 * Video playback pages never render playlist UI; the background/controller
 * handles silent continuous playback there.
 */
import {
  PLAYLIST_STORAGE_KEYS,
  parseBilibiliVideoUrl,
} from "../shared/playlist.js";
import { formatClock } from "../shared/time.js";
import { isPlaybackPage } from "./video-utils.js";

const CARD_CLASS = "bili-skip-playlist-btn";
const CARD_STYLE_ID = "bili-skip-playlist-card-style";
const NEW_LIST_VALUE = "__new__";

const STYLE = `
:host {
  position: fixed;
  inset: 0;
  z-index: 2147483646;
  pointer-events: none;
  color-scheme: dark;
}
* { box-sizing: border-box; }
[hidden] { display: none !important; }
.panel {
  position: absolute;
  right: 16px;
  bottom: 16px;
  width: 310px;
  max-height: min(70vh, 620px);
  display: flex;
  flex-direction: column;
  pointer-events: auto;
  background: rgba(18, 20, 26, 0.96);
  color: #eceef4;
  border: 1px solid rgba(255,255,255,0.10);
  border-radius: 12px;
  box-shadow: 0 12px 34px rgba(0,0,0,0.45);
  font: 12px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", sans-serif;
  overflow: hidden;
  backdrop-filter: blur(10px);
}
.panel-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 9px 10px 8px 13px;
  border-bottom: 1px solid rgba(255,255,255,0.08);
  flex: 0 0 auto;
}
.brand { display: flex; align-items: center; gap: 7px; font-weight: 600; letter-spacing: .2px; }
.dot { width: 8px; height: 8px; border-radius: 50%; background: #00a1d6; box-shadow: 0 0 0 3px rgba(0,161,214,.18); }
.icon-btn {
  appearance: none; border: 0; background: transparent; color: #8f96a3;
  cursor: pointer; width: 22px; height: 22px; border-radius: 6px; font-size: 15px; line-height: 1;
}
.icon-btn:hover { background: rgba(255,255,255,.10); color: #fff; }
.panel-head-actions { display: flex; align-items: center; gap: 2px; }
.head-link {
  appearance: none; border: 0; background: transparent; color: #9bdfff;
  cursor: pointer; padding: 3px 6px; border-radius: 5px;
  font: 11px/1 -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", sans-serif;
}
.head-link:hover { background: rgba(255,255,255,.10); }
.panel-body { padding: 10px 12px 12px; display: flex; flex-direction: column; min-height: 0; gap: 8px; }
.toolbar { display: flex; gap: 6px; align-items: center; }
.summary { color: #8f96a3; font-size: 11px; line-height: 1.4; }
.select {
  flex: 1 1 auto; min-width: 0; height: 30px; padding: 0 8px;
  background: rgba(255,255,255,.07); color: #eef0f6;
  border: 1px solid rgba(255,255,255,.14); border-radius: 7px; font: inherit; outline: none;
}
.select:focus { border-color: #00a1d6; }
.btn {
  appearance: none; border: 1px solid rgba(255,255,255,.14);
  background: rgba(255,255,255,.06); color: #e9ecf3;
  border-radius: 7px; padding: 5px 8px; font: inherit; cursor: pointer; white-space: nowrap;
}
.btn:hover { background: rgba(255,255,255,.13); }
.btn:active { transform: translateY(1px); }
.btn:disabled { opacity: .4; cursor: default; transform: none; }
.btn.primary { background: #008fc0; border-color: #19a7d8; color: #fff; }
.btn.primary:hover { background: #00a1d6; }
.btn.small { padding: 3px 7px; font-size: 11px; }
.list { overflow: auto; min-height: 0; max-height: 44vh; display: flex; flex-direction: column; gap: 4px; padding-right: 2px; }
.list:empty { display: none; }
.empty { color: #8f96a3; font-size: 11px; padding: 8px 2px; line-height: 1.6; }
.item {
  display: grid; grid-template-columns: 18px 1fr auto auto; gap: 6px; align-items: center;
  padding: 5px 6px; border-radius: 7px; border: 1px solid transparent; cursor: pointer;
}
.item:hover { background: rgba(255,255,255,.07); border-color: rgba(255,255,255,.08); }
.item .idx { color: #7e8695; font-size: 11px; text-align: right; }
.item .title { min-width: 0; overflow: hidden; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; color: #e9ecf3; }
.item .dur { color: #8f96a3; font-size: 11px; white-space: nowrap; }
.item-actions { display: inline-flex; gap: 2px; }
.item-actions button {
  appearance: none; border: 0; background: transparent; color: #9aa2b1; cursor: pointer;
  width: 20px; height: 22px; border-radius: 5px; font-size: 12px; line-height: 1;
}
.item-actions button:hover { background: rgba(255,255,255,.12); color: #fff; }
.item-actions button:disabled { opacity: .25; cursor: default; }
.footer { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding-top: 2px; flex: 0 0 auto; }
.check { display: inline-flex; align-items: center; gap: 5px; color: #aab1bf; font-size: 11px; cursor: pointer; user-select: none; }
.check input { width: 13px; height: 13px; accent-color: #00a1d6; }
.toast {
  position: absolute; top: 18px; left: 50%; transform: translateX(-50%);
  pointer-events: none; max-width: min(460px, calc(100vw - 32px));
  background: rgba(18, 20, 26, 0.95); color: #f0f2f7;
  border: 1px solid rgba(255,255,255,.12); border-radius: 999px;
  box-shadow: 0 8px 26px rgba(0,0,0,.38);
  padding: 8px 14px; font: 12px/1.4 -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", sans-serif;
  text-align: center; word-break: break-word;
}
.modal-backdrop {
  position: absolute; inset: 0; pointer-events: auto;
  background: rgba(0,0,0,.48); display: flex; align-items: center; justify-content: center;
  padding: 20px; z-index: 2;
}
.modal {
  width: min(380px, calc(100vw - 32px));
  background: #171a21; color: #eef0f6;
  border: 1px solid rgba(255,255,255,.12); border-radius: 14px;
  box-shadow: 0 20px 60px rgba(0,0,0,.55);
  padding: 16px; font: 13px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", sans-serif;
  max-height: calc(100vh - 40px); overflow: auto;
}
.modal-title { font-size: 15px; font-weight: 700; margin-bottom: 8px; }
.modal-video { color: #b9c0cd; margin-bottom: 12px; word-break: break-word; }
.modal-sub { color: #8f96a3; font-size: 11px; margin: 10px 0 6px; }
.modal-list { display: flex; flex-direction: column; gap: 4px; max-height: 210px; overflow: auto; }
.modal-option { display: flex; align-items: center; gap: 7px; padding: 5px 6px; border-radius: 6px; cursor: pointer; }
.modal-option:hover { background: rgba(255,255,255,.07); }
.modal-option input { accent-color: #00a1d6; }
.modal-input {
  width: 100%; height: 34px; padding: 0 9px; margin-top: 6px;
  background: rgba(255,255,255,.07); color: #f0f2f7;
  border: 1px solid rgba(255,255,255,.16); border-radius: 7px; font: inherit; outline: none;
}
.modal-input:focus { border-color: #00a1d6; }
.modal-error { color: #ff9a9a; font-size: 11px; min-height: 16px; margin-top: 7px; }
.modal-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 10px; }
${""}
`;

const TEMPLATE = `
<div class="panel" hidden>
  <div class="panel-head">
    <div class="brand"><span class="dot"></span><span>播放列表</span></div>
    <div class="panel-head-actions">
      <button class="head-link manage" type="button" title="打开播放列表管理">管理</button>
      <button class="icon-btn collapse" type="button" title="折叠/展开">−</button>
    </div>
  </div>
  <div class="panel-body">
    <div class="toolbar">
      <select class="select playlist-select" aria-label="选择播放列表"></select>
      <button class="btn small rename" type="button" title="重命名当前播放列表">改名</button>
      <button class="btn small delete" type="button" title="删除当前播放列表">删除</button>
    </div>
    <div class="summary"></div>
    <div class="list"></div>
    <div class="empty">暂无播放列表。在搜索结果、首页或 UP 主空间卡片上点击“＋ 列表”即可创建并加入视频。</div>
    <div class="footer">
      <button class="btn primary play-first" type="button">▶ 从头播放</button>
      <label class="check"><input class="newtab" type="checkbox" />新标签页</label>
    </div>
  </div>
</div>
<div class="toast" hidden></div>
<div class="modal-backdrop" hidden>
  <div class="modal" role="dialog" aria-modal="true">
    <div class="modal-title"></div>
    <div class="modal-video"></div>
    <div class="modal-body"></div>
  </div>
</div>
`;

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

async function sendPlaylistMessage(message) {
  const response = await chrome.runtime.sendMessage(message);
  if (!response || response.ok === false) {
    throw new Error(response?.error || "操作失败");
  }
  return response;
}

export class PlaylistUI {
  constructor() {
    this.host = document.createElement("div");
    this.host.id = "bili-skip-playlist-root";
    this.shadow = this.host.attachShadow({ mode: "open" });

    const style = document.createElement("style");
    style.textContent = STYLE;
    this.shadow.appendChild(style);

    const wrapper = document.createElement("div");
    wrapper.innerHTML = TEMPLATE;
    while (wrapper.firstChild) this.shadow.appendChild(wrapper.firstChild);

    this.panel = this.shadow.querySelector(".panel");
    this.select = this.shadow.querySelector(".playlist-select");
    this.renameBtn = this.shadow.querySelector(".rename");
    this.deleteBtn = this.shadow.querySelector(".delete");
    this.summary = this.shadow.querySelector(".summary");
    this.list = this.shadow.querySelector(".list");
    this.empty = this.shadow.querySelector(".empty");
    this.playFirstBtn = this.shadow.querySelector(".play-first");
    this.newTabCheckbox = this.shadow.querySelector(".newtab");
    this.toast = this.shadow.querySelector(".toast");
    this.modalBackdrop = this.shadow.querySelector(".modal-backdrop");
    this.modalTitle = this.shadow.querySelector(".modal-title");
    this.modalVideo = this.shadow.querySelector(".modal-video");
    this.modalBody = this.shadow.querySelector(".modal-body");

    this.state = { playlists: [], lastPlaylistId: null };
    this.selectedPlaylistId = null;
    this.newTab = false;
    this.toastTimer = 0;
    this.cardObserver = null;
    this.cardScanTimer = 0;
    this.modalResolve = null;

    this.bindEvents();
    document.documentElement.appendChild(this.host);

    this.updateSurface();
    chrome.storage.local
      .get(PLAYLIST_STORAGE_KEYS.NEW_TAB_PREF)
      .then((raw) => {
        this.newTab = Boolean(raw[PLAYLIST_STORAGE_KEYS.NEW_TAB_PREF]);
        this.newTabCheckbox.checked = this.newTab;
      })
      .catch(() => {});

    this.refreshState().catch(() => {});
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== "local") return;
      if (changes[PLAYLIST_STORAGE_KEYS.STATE]) {
        const next = changes[PLAYLIST_STORAGE_KEYS.STATE].newValue;
        if (next && Array.isArray(next.playlists)) {
          this.state = next;
          this.ensureSelection();
          this.render();
        }
      }
      if (changes[PLAYLIST_STORAGE_KEYS.NEW_TAB_PREF]) {
        this.newTab = Boolean(changes[PLAYLIST_STORAGE_KEYS.NEW_TAB_PREF].newValue);
        this.newTabCheckbox.checked = this.newTab;
      }
    });

    setInterval(() => this.updateSurface(), 1000);
  }

  isPanelPage() {
    return (
      location.hostname === "search.bilibili.com" ||
      location.hostname === "space.bilibili.com"
    );
  }

  canInjectCards() {
    if (this.isPanelPage()) return true;
    if (location.hostname === "www.bilibili.com" && !isPlaybackPage()) return true;
    return false;
  }

  updateSurface() {
    const onPanelPage = this.isPanelPage();
    this.panel.hidden = !onPanelPage;
    if (this.canInjectCards()) {
      this.injectCardStyle();
      this.startSearchScan();
    } else {
      this.stopSearchScan();
    }
  }

  bindEvents() {
    this.select.addEventListener("change", () => {
      this.selectedPlaylistId = this.select.value || null;
      this.updateCardButtonTitles();
      if (this.selectedPlaylistId) {
        sendPlaylistMessage({ type: "PLAYLIST_SET_LAST", playlistId: this.selectedPlaylistId }).catch(() => {});
      }
    });

    this.renameBtn.addEventListener("click", () => this.renameSelectedPlaylist());
    this.deleteBtn.addEventListener("click", () => this.deleteSelectedPlaylist());
    this.shadow.querySelector(".head-link.manage")?.addEventListener("click", () => {
      sendPlaylistMessage({ type: "PLAYLIST_OPEN_MANAGER" }).catch((error) => {
        this.showToast(error?.message || String(error));
      });
    });
    this.playFirstBtn.addEventListener("click", () => {
      const playlist = this.selectedPlaylist();
      const first = playlist?.items?.[0];
      if (playlist && first) this.startPlaylist(playlist.id, first.id);
    });

    this.newTabCheckbox.addEventListener("change", () => {
      this.newTab = this.newTabCheckbox.checked;
      chrome.storage.local
        .set({ [PLAYLIST_STORAGE_KEYS.NEW_TAB_PREF]: this.newTab })
        .catch(() => {});
    });

    this.shadow.querySelector(".collapse").addEventListener("click", (event) => {
      const collapsed = this.panel.classList.toggle("collapsed");
      event.currentTarget.textContent = collapsed ? "+" : "−";
      const body = this.panel.querySelector(".panel-body");
      if (body) body.hidden = collapsed;
    });

    this.modalBackdrop.addEventListener("click", (event) => {
      if (event.target === this.modalBackdrop) this.closeModal(null);
    });

    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && !this.modalBackdrop.hidden) {
        this.closeModal(null);
      }
    });
  }

  ensureSelection() {
    const playlists = this.state.playlists || [];
    if (!playlists.some((playlist) => playlist.id === this.selectedPlaylistId)) {
      const last = playlists.find((playlist) => playlist.id === this.state.lastPlaylistId);
      this.selectedPlaylistId = last?.id || playlists[0]?.id || null;
    }
  }

  selectedPlaylist() {
    return (this.state.playlists || []).find((playlist) => playlist.id === this.selectedPlaylistId) || null;
  }

  async refreshState() {
    const response = await sendPlaylistMessage({ type: "PLAYLIST_GET_STATE" });
    if (response.state && Array.isArray(response.state.playlists)) {
      this.state = response.state;
      this.ensureSelection();
      this.render();
    }
  }

  render() {
    const playlists = this.state.playlists || [];
    this.select.replaceChildren();
    for (const playlist of playlists) {
      const option = document.createElement("option");
      option.value = playlist.id;
      option.textContent = `${playlist.name} (${(playlist.items || []).length})`;
      if (playlist.id === this.selectedPlaylistId) option.selected = true;
      this.select.appendChild(option);
    }
    this.select.disabled = playlists.length === 0;

    const playlist = this.selectedPlaylist();
    this.renameBtn.disabled = !playlist;
    this.deleteBtn.disabled = !playlist;
    this.playFirstBtn.disabled = !playlist || !(playlist.items || []).length;

    const items = playlist?.items || [];
    const totalDuration = items.reduce((sum, item) => {
      const duration = Number(item.duration);
      return sum + (Number.isFinite(duration) && duration > 0 ? duration : 0);
    }, 0);
    this.summary.hidden = !playlist;
    this.summary.textContent = playlist
      ? `共 ${items.length} 首 · 总时长 ${totalDuration > 0 ? formatClock(totalDuration) : "未知"}`
      : "";

    this.list.replaceChildren();
    this.empty.hidden = Boolean(playlist && items.length);
    if (playlist) {
      items.forEach((item, index) => {
        const row = el("div", "item");
        row.dataset.id = item.id;
        row.title = item.title || item.bvid;
        const idx = el("span", "idx", String(index + 1));
        const title = el("span", "title", item.title || item.bvid);
        const duration = el("span", "dur", item.duration ? formatClock(item.duration) : "");
        const actions = el("span", "item-actions");

        const up = el("button", "", "↑");
        up.type = "button";
        up.title = "上移";
        up.disabled = index === 0;
        up.addEventListener("click", (event) => {
          event.stopPropagation();
          this.moveItem(playlist, index, -1);
        });

        const down = el("button", "", "↓");
        down.type = "button";
        down.title = "下移";
        down.disabled = index === items.length - 1;
        down.addEventListener("click", (event) => {
          event.stopPropagation();
          this.moveItem(playlist, index, 1);
        });

        const remove = el("button", "", "×");
        remove.type = "button";
        remove.title = "从列表移除";
        remove.addEventListener("click", (event) => {
          event.stopPropagation();
          this.removeItem(playlist, item);
        });

        actions.append(up, down, remove);
        row.append(idx, title, duration, actions);
        row.addEventListener("click", (event) => {
          if (event.target.closest("button")) return;
          this.startPlaylist(playlist.id, item.id);
        });
        this.list.appendChild(row);
      });
    }

    this.updateCardButtonTitles();
  }

  updateCardButtonTitles() {
    const playlists = this.state.playlists || [];
    const onlyPlaylist = playlists.length === 1 ? playlists[0] : null;
    const hasVideo = (playlist, bvid, page) =>
      (playlist?.items || []).some(
        (item) => item.bvid === bvid && Number(item.page) === Number(page),
      );

    document.querySelectorAll(`.${CARD_CLASS}`).forEach((button) => {
      const bvid = button.dataset.bvid;
      const page = Number(button.dataset.page || 1);
      if (!bvid) return;

      const matches = playlists.filter((playlist) => hasVideo(playlist, bvid, page));
      const added = matches.length > 0;
      let title;

      if (added) {
        title = `已在：${matches.map((playlist) => playlist.name).join("、")}`;
        if (playlists.length > 1) title += "；点击可选择其他播放列表";
      } else {
        title = onlyPlaylist ? `加入「${onlyPlaylist.name}」` : "加入播放列表…";
      }

      const label = added ? "✓ 已加入" : "＋ 列表";
      if (button.textContent !== label) button.textContent = label;
      if (button.classList.contains("added") !== added) button.classList.toggle("added", added);
      if (button.title !== title) button.title = title;
    });
  }

  async startPlaylist(playlistId, itemId) {
    try {
      const response = await sendPlaylistMessage({
        type: "PLAYLIST_START",
        playlistId,
        itemId,
        newTab: this.newTab,
      });
      if (response.newTab) {
        this.showToast("已在新标签页开始播放");
      } else if (response.url) {
        location.assign(response.url);
      }
    } catch (error) {
      this.showToast(error?.message || String(error), 3500);
    }
  }

  async moveItem(playlist, index, delta) {
    const target = index + delta;
    const items = playlist.items || [];
    if (target < 0 || target >= items.length) return;
    const ids = items.map((item) => item.id);
    [ids[index], ids[target]] = [ids[target], ids[index]];
    try {
      await sendPlaylistMessage({
        type: "PLAYLIST_REORDER",
        playlistId: playlist.id,
        itemIds: ids,
      });
      await this.refreshState();
    } catch (error) {
      this.showToast(error?.message || String(error), 3500);
    }
  }

  async removeItem(playlist, item) {
    try {
      await sendPlaylistMessage({
        type: "PLAYLIST_REMOVE_ITEM",
        playlistId: playlist.id,
        itemId: item.id,
      });
      await this.refreshState();
      this.showToast("已从列表移除");
    } catch (error) {
      this.showToast(error?.message || String(error), 3500);
    }
  }

  async renameSelectedPlaylist() {
    const playlist = this.selectedPlaylist();
    if (!playlist) return;
    const name = window.prompt("播放列表名称", playlist.name);
    if (name == null) return;
    try {
      await sendPlaylistMessage({
        type: "PLAYLIST_RENAME",
        playlistId: playlist.id,
        name,
      });
      await this.refreshState();
      this.showToast("已重命名");
    } catch (error) {
      this.showToast(error?.message || String(error), 3500);
    }
  }

  async deleteSelectedPlaylist() {
    const playlist = this.selectedPlaylist();
    if (!playlist) return;
    if (!window.confirm(`删除播放列表「${playlist.name}」？列表中的视频条目也会一并删除。`)) return;
    try {
      await sendPlaylistMessage({ type: "PLAYLIST_DELETE", playlistId: playlist.id });
      await this.refreshState();
      this.showToast("已删除播放列表");
    } catch (error) {
      this.showToast(error?.message || String(error), 3500);
    }
  }

  /* ---------- 搜索结果卡片 ---------- */

  injectCardStyle() {
    if (document.getElementById(CARD_STYLE_ID)) return;
    const style = document.createElement("style");
    style.id = CARD_STYLE_ID;
    style.textContent = `
      .${CARD_CLASS} {
        position: absolute !important;
        top: 6px !important;
        right: 6px !important;
        z-index: 30 !important;
        appearance: none;
        border: 1px solid rgba(255,255,255,.35);
        background: rgba(0, 143, 192, .92);
        color: #fff;
        border-radius: 6px;
        padding: 3px 7px;
        font: 12px/1.4 -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", sans-serif;
        cursor: pointer;
        box-shadow: 0 2px 8px rgba(0,0,0,.25);
      }
      .${CARD_CLASS}:hover { background: #00a1d6; }
      .${CARD_CLASS}.added {
        background: rgba(21, 128, 61, .94) !important;
        border-color: rgba(255,255,255,.28) !important;
      }
      .${CARD_CLASS}.added:hover { background: rgb(22, 163, 74) !important; }
    `;
    (document.head || document.documentElement).appendChild(style);
  }

  startSearchScan() {
    if (this.cardObserver) return;
    this.scanSearchCards();
    this.cardObserver = new MutationObserver(() => this.scanSearchCards());
    this.cardObserver.observe(document.body || document.documentElement, {
      childList: true,
      subtree: true,
    });
    this.cardScanTimer = setInterval(() => this.scanSearchCards(), 1500);
  }

  stopSearchScan() {
    if (this.cardObserver) {
      this.cardObserver.disconnect();
      this.cardObserver = null;
    }
    if (this.cardScanTimer) {
      clearInterval(this.cardScanTimer);
      this.cardScanTimer = 0;
    }
  }

  scanSearchCards() {
    if (!this.canInjectCards()) return;
    const cards = document.querySelectorAll(".bili-video-card");
    let addedAny = false;
    for (const card of cards) {
      const existing = card.querySelector(`.${CARD_CLASS}`);
      if (existing) continue;
      const link = card.querySelector('a[href*="/video/BV"]');
      if (!link) continue;
      const parsed = parseBilibiliVideoUrl(link.href);
      if (!parsed) continue;

      if (getComputedStyle(card).position === "static") {
        card.style.position = "relative";
      }
      const button = document.createElement("button");
      button.type = "button";
      button.className = CARD_CLASS;
      button.textContent = "＋ 列表";
      button.title = "加入播放列表…";
      button.dataset.bvid = parsed.bvid;
      button.dataset.page = String(parsed.page);
      button.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        this.quickAddFromCard(parsed);
      });
      card.appendChild(button);
      addedAny = true;
    }
    if (addedAny) this.updateCardButtonTitles();
  }

  async quickAddFromCard(parsed) {
    this.openAddDialog({ bvid: parsed.bvid, page: parsed.page });
  }

  /* ---------- 加入播放列表对话框 ---------- */

  openAddDialog(video) {
    if (!video?.bvid || isPlaybackPage()) return;
    this.closeModal(null);
    this.refreshState()
      .then(async () => {
        const playlists = this.state.playlists || [];
        if (playlists.length === 1) {
          await this.addVideoDirectly(video, playlists[0]);
          return;
        }
        this.showAddDialog(video);
      })
      .catch((error) => this.showToast(error?.message || String(error), 3500));
  }

  async addVideoDirectly(video, playlist) {
    try {
      const response = await sendPlaylistMessage({
        type: "PLAYLIST_ADD_VIDEO",
        playlistId: playlist.id,
        video,
      });
      if (response.duplicate) {
        this.showToast(`已在「${playlist.name}」中`);
      } else {
        this.showToast(`已加入「${playlist.name}」`);
      }
      this.selectedPlaylistId = response.playlist?.id || playlist.id;
      await this.refreshState();
    } catch (error) {
      this.showToast(error?.message || String(error), 3500);
    }
  }

  showAddDialog(video) {
    const playlists = this.state.playlists || [];
    this.modalTitle.textContent = "加入播放列表";
    this.modalVideo.textContent = video.title || `${video.bvid}${video.page > 1 ? ` · P${video.page}` : ""}`;
    this.modalBody.replaceChildren();

    const selectLabel = el("div", "modal-sub", "选择播放列表");
    this.modalBody.appendChild(selectLabel);
    const select = document.createElement("select");
    select.className = "modal-input";
    select.setAttribute("aria-label", "选择播放列表");
    for (const playlist of playlists) {
      const option = document.createElement("option");
      option.value = playlist.id;
      option.textContent = `${playlist.name} (${(playlist.items || []).length})`;
      select.appendChild(option);
    }
    const newOption = document.createElement("option");
    newOption.value = NEW_LIST_VALUE;
    newOption.textContent = "＋ 新建播放列表";
    select.appendChild(newOption);

    const selectedId =
      playlists.find((playlist) => playlist.id === this.selectedPlaylistId)?.id ||
      playlists.find((playlist) => playlist.id === this.state.lastPlaylistId)?.id ||
      playlists[0]?.id ||
      NEW_LIST_VALUE;
    select.value = selectedId;
    this.modalBody.appendChild(select);

    const nameWrap = el("div", "modal-sub", "新播放列表名称");
    const nameInput = document.createElement("input");
    nameInput.type = "text";
    nameInput.className = "modal-input";
    nameInput.placeholder = "例如：待看";
    nameInput.maxLength = 40;
    nameWrap.appendChild(nameInput);
    this.modalBody.appendChild(nameWrap);

    const syncNameVisibility = () => {
      const isNew = select.value === NEW_LIST_VALUE;
      nameWrap.hidden = !isNew;
      if (isNew) nameInput.focus();
    };
    select.addEventListener("change", syncNameVisibility);
    syncNameVisibility();

    const error = el("div", "modal-error");
    this.modalBody.appendChild(error);

    const actions = el("div", "modal-actions");
    const cancel = el("button", "btn", "取消");
    cancel.type = "button";
    const confirm = el("button", "btn primary", "加入");
    confirm.type = "button";
    actions.append(cancel, confirm);
    this.modalBody.appendChild(actions);

    const close = () => this.closeModal(null);
    cancel.addEventListener("click", close);

    const submit = async () => {
      const target = select.value;
      const isNew = target === NEW_LIST_VALUE;
      const newName = isNew ? nameInput.value.trim() : "";
      if (isNew && !newName) {
        error.textContent = "请填写新播放列表名称";
        nameInput.focus();
        return;
      }

      confirm.disabled = true;
      error.textContent = "";
      try {
        const response = await sendPlaylistMessage({
          type: "PLAYLIST_ADD_VIDEO",
          playlistId: isNew ? null : target,
          newPlaylistName: isNew ? newName : null,
          video,
        });
        if (response.duplicate) {
          this.showToast("该视频已在所选的播放列表中");
        } else {
          this.selectedPlaylistId = response.playlist?.id || target || this.selectedPlaylistId;
          this.showToast(`已加入「${response.playlist?.name || "播放列表"}」`);
        }
        this.closeModal(true);
        await this.refreshState();
      } catch (submitError) {
        error.textContent = submitError?.message || String(submitError);
        confirm.disabled = false;
      }
    };

    confirm.addEventListener("click", submit);
    nameInput.addEventListener("keydown", (event) => {
      if (event.key === "Enter") submit();
    });

    this.modalBackdrop.hidden = false;
    this.modalResolve = true;

    if (!video.title) {
      sendPlaylistMessage({
        type: "PLAYLIST_RESOLVE_VIDEO",
        bvid: video.bvid,
        page: video.page,
      })
        .then((response) => {
          if (this.modalBackdrop.hidden) return;
          if (response.video?.title) {
            this.modalVideo.textContent = response.video.title;
            video.title = response.video.title;
          }
        })
        .catch(() => {});
    }
  }

  closeModal(value) {
    this.modalBackdrop.hidden = true;
    this.modalBody.replaceChildren();
    const resolve = this.modalResolve;
    this.modalResolve = null;
    if (typeof resolve === "function") resolve(value);
  }

  showToast(text, duration = 2500) {
    if (!text) return;
    if (this.toastTimer) clearTimeout(this.toastTimer);
    this.toast.textContent = text;
    this.toast.hidden = false;
    this.toastTimer = setTimeout(() => {
      this.toast.hidden = true;
      this.toastTimer = 0;
    }, duration);
  }
}
