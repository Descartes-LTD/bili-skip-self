/**
 * Action-popup controller for the playlist remote. It renders one of three states
 * (playing / member / none) from PLAYLIST_POPUP_STATE and forwards controls to
 * the background. The footer links open the playlist manager or options page.
 */
import { formatClock } from "../shared/time.js";

const content = document.getElementById("content");
const manageButton = document.getElementById("manage");
const settingsButton = document.getElementById("settings");
const shortcutsEl = document.getElementById("shortcuts");

let activeTab = null;
let state = null;
let busy = false;

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function button(label, className, onClick) {
  const node = el("button", `btn ${className || ""}`.trim(), label);
  node.type = "button";
  node.addEventListener("click", onClick);
  return node;
}

async function send(message) {
  const response = await chrome.runtime.sendMessage(message);
  if (!response) throw new Error("扩展后台没有响应");
  return response;
}

function renderLoading() {
  content.replaceChildren(el("div", "loading", "正在读取播放列表…"));
}

function renderError(message) {
  content.replaceChildren(el("div", "error", message || "加载失败"));
}

function renderShortcuts() {
  chrome.commands
    .getAll()
    .then((commands) => {
      const labels = {
        "playlist-next": "下一首",
        "playlist-prev": "上一首",
        "playlist-stop": "停止",
        "playlist-toggle": "播放/暂停",
      };
      const assigned = commands.filter(
        (command) => command.name.startsWith("playlist-") && command.shortcut,
      );
      if (!assigned.length) {
        shortcutsEl.textContent = "快捷键未设置：chrome://extensions/shortcuts";
        return;
      }
      shortcutsEl.textContent = assigned
        .map((command) => `${command.shortcut} ${labels[command.name] || command.name}`)
        .join(" · ");
    })
    .catch(() => {});
}

function renderPlaying() {
  const data = state;
  const wrap = el("div", "playing");

  const head = el("div", "playing-head");
  head.append(
    el("div", "playlist-name", data.playlistName || "播放列表"),
    el("div", "progress", data.progress ? `${data.progress.index + 1} / ${data.progress.total}` : ""),
  );

  const title = el("div", "current-title", data.currentItem?.title || data.currentItem?.bvid || "");
  const next = el(
    "div",
    "next-title",
    data.nextItem ? `下一首：${data.nextItem.title || data.nextItem.bvid}` : "已是该列表最后一项",
  );

  const controls = el("div", "controls");
  const prevBtn = button("⏮ 上一首", "", () => runControl("prev"));
  prevBtn.disabled = !data.hasPrevious;
  const toggleBtn = button(
    data.paused === true ? "▶ 继续" : data.paused === false ? "⏸ 暂停" : "播放/暂停",
    "primary",
    () => runControl("toggle"),
  );
  const nextBtn = button("下一首 ⏭", "", () => runControl("next"));
  nextBtn.disabled = !data.hasNext;
  controls.append(prevBtn, toggleBtn, nextBtn);

  const secondary = el("div", "secondary-row");
  const remaining = data.progress?.total ?? 0;
  const totalText =
    Number(data.totalDuration) > 0 ? ` · 总时长 ${formatClock(data.totalDuration)}` : "";
  const count = el("span", "muted", `还剩 ${remaining} 首${totalText}`);
  const stopBtn = button("停止连播", "stop", () => runControl("stop"));
  secondary.append(count, stopBtn);

  wrap.append(head, title, next, controls, secondary);
  content.replaceChildren(wrap);
}

function renderMember() {
  const wrap = el("div", "member");
  wrap.appendChild(el("div", "member-title", "当前视频在以下播放列表中："));

  const list = el("div", "member-list");
  for (const membership of state.memberships || []) {
    const itemButton = button("", "member-btn", () =>
      runControl("start", {
        playlistId: membership.playlistId,
        itemId: membership.itemId,
      }),
    );
    itemButton.append(
      el("span", "name", membership.playlistName),
      el("span", "go", "从这里开始播放"),
    );
    list.appendChild(itemButton);
  }
  wrap.appendChild(list);
  content.replaceChildren(wrap);
}

function renderNone() {
  const wrap = el("div", "none");
  const message = state.currentVideo
    ? "当前视频未加入任何播放列表。"
    : "当前页面不是 Bilibili 视频页。";
  wrap.appendChild(el("div", "muted", message));
  wrap.appendChild(
    el(
      "div",
      "muted",
      "在搜索结果页、首页或 UP 主空间使用卡片上的“＋ 列表”或右键视频链接，可以把视频加入播放列表。",
    ),
  );
  content.replaceChildren(wrap);
}

function render() {
  if (!state) return;
  if (state.mode === "playing") renderPlaying();
  else if (state.mode === "member") renderMember();
  else renderNone();
}

async function load() {
  if (!activeTab?.id) {
    renderError("找不到当前标签页");
    return;
  }
  renderLoading();
  try {
    const response = await send({ type: "PLAYLIST_POPUP_STATE", tabId: activeTab.id });
    if (!response.ok) throw new Error(response.error || "读取失败");
    state = response;
    render();
  } catch (error) {
    renderError(error?.message || String(error));
  }
}

async function runControl(action, extra = {}) {
  if (busy || !activeTab?.id) return;
  busy = true;
  try {
    const response = await send({
      type: "PLAYLIST_POPUP_CONTROL",
      tabId: activeTab.id,
      action,
      ...extra,
    });
    if (!response.ok) throw new Error(response.error || "操作失败");

    if (action === "next" || action === "prev") {
      window.close();
      return;
    }

    if (action === "toggle") {
      if (state?.mode === "playing" && typeof response.paused === "boolean") {
        state.paused = response.paused;
      }
      render();
      return;
    }

    await load();
  } catch (error) {
    renderError(error?.message || String(error));
  } finally {
    busy = false;
  }
}

manageButton.addEventListener("click", () => {
  chrome.tabs.create({ url: chrome.runtime.getURL("playlists.html") });
  window.close();
});

settingsButton.addEventListener("click", () => {
  chrome.runtime.openOptionsPage();
  window.close();
});

async function init() {
  renderShortcuts();
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    activeTab = tab || null;
  } catch {
    activeTab = null;
  }
  await load();
}

init();
