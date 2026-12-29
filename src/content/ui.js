/**
 * Shadow-DOM overlay for the ad status panel and toast.
 *
 * Design: the panel starts collapsed and is rendered in its header summary while
 * minimized. Status updates (busy/ok/error/muted) update both the hidden body and
 * the minimized summary, so analysis progress/result is always visible without
 * auto-expanding the panel. Only the user's +/- click changes collapse state.
 */
const STYLE = `
:host {
  position: fixed;
  inset: 0;
  z-index: 2147483647;
  pointer-events: none;
  color-scheme: dark;
}
* { box-sizing: border-box; }
.panel {
  position: absolute;
  right: 16px;
  bottom: 16px;
  width: 236px;
  pointer-events: auto;
  background: rgba(18, 20, 26, 0.94);
  color: #eceef4;
  border: 1px solid rgba(255,255,255,0.10);
  border-radius: 12px;
  box-shadow: 0 10px 30px rgba(0,0,0,0.40);
  font: 12px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", sans-serif;
  overflow: hidden;
  backdrop-filter: blur(10px);
}
.panel-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 10px 6px 12px;
  border-bottom: 1px solid rgba(255,255,255,0.08);
}
.panel-summary {
  display: none;
  flex: 1 1 auto;
  min-width: 0;
  color: #e4e7ef;
  font-weight: 600;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.panel-summary.ok { color: #9be3b4; }
.panel-summary.error { color: #ff9a9a; }
.panel-summary.busy { color: #c7d7ff; }
.panel-summary.muted { color: #9aa0ac; }
.brand {
  display: flex;
  align-items: center;
  gap: 7px;
  font-weight: 600;
  letter-spacing: 0.2px;
  color: #f3f5fa;
}
.dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: #00a1d6;
  box-shadow: 0 0 0 3px rgba(0,161,214,0.18);
}
.panel-body { padding: 10px 12px 12px; }
.status-row {
  display: flex;
  align-items: center;
  gap: 7px;
  min-height: 18px;
  color: #e4e7ef;
}
.status-row.ok .status-text { color: #9be3b4; }
.status-row.error .status-text { color: #ff9a9a; }
.status-row.busy .status-text { color: #c7d7ff; }
.status-row.muted .status-text { color: #9aa0ac; }
.spinner {
  width: 12px;
  height: 12px;
  border-radius: 50%;
  border: 2px solid rgba(255,255,255,0.18);
  border-top-color: #6ab8ff;
  animation: spin 0.9s linear infinite;
  flex: 0 0 auto;
}
.spinner[hidden] { display: none; }
@keyframes spin { to { transform: rotate(360deg); } }
.detail {
  margin-top: 5px;
  color: #8f96a3;
  font-size: 11px;
  line-height: 1.4;
  word-break: break-word;
  max-height: 54px;
  overflow: hidden;
}
.detail:empty { display: none; }
.actions {
  display: flex;
  gap: 6px;
  margin-top: 10px;
  flex-wrap: wrap;
}
.btn {
  appearance: none;
  border: 1px solid rgba(255,255,255,0.14);
  background: rgba(255,255,255,0.06);
  color: #e9ecf3;
  border-radius: 7px;
  padding: 5px 9px;
  font: inherit;
  cursor: pointer;
}
.btn:hover { background: rgba(255,255,255,0.13); }
.btn:active { transform: translateY(1px); }
.btn.primary {
  background: #008fc0;
  border-color: #19a7d8;
  color: #fff;
}
.btn.primary:hover { background: #00a1d6; }
.btn.ghost { background: transparent; color: #b9bfcc; }
.btn.blue { background: rgba(0,161,214,0.18); border-color: rgba(0,161,214,0.5); color: #9bdfff; }
.icon-btn {
  appearance: none;
  border: 0;
  background: transparent;
  color: #8f96a3;
  cursor: pointer;
  width: 22px;
  height: 22px;
  border-radius: 6px;
  font-size: 15px;
  line-height: 1;
}
.icon-btn:hover { background: rgba(255,255,255,0.10); color: #fff; }
.panel.collapsed { width: auto; min-width: 168px; max-width: 310px; }
.panel.collapsed .panel-body { display: none; }
.panel.collapsed .panel-head { border-bottom: 0; }
.panel.collapsed .brand-text { display: none; }
.panel.collapsed .panel-summary { display: block; }
.toast {
  position: absolute;
  left: 50%;
  bottom: 26px;
  transform: translateX(-50%);
  pointer-events: auto;
  min-width: 280px;
  max-width: min(440px, calc(100vw - 32px));
  background: rgba(18, 20, 26, 0.96);
  color: #eef0f6;
  border: 1px solid rgba(255,255,255,0.12);
  border-radius: 12px;
  box-shadow: 0 16px 44px rgba(0,0,0,0.45);
  padding: 11px 14px;
  font: 12px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", sans-serif;
}
.toast[hidden] { display: none; }
.toast-title { font-weight: 600; font-size: 13px; margin-bottom: 2px; }
.toast-msg { color: #b9c0cd; white-space: pre-wrap; word-break: break-word; }
.toast-actions { display: flex; gap: 8px; margin-top: 9px; }
.toast-actions .btn { padding: 4px 10px; }
`;

const TEMPLATE = `
<div class="panel" part="panel">
  <div class="panel-head">
    <div class="brand"><span class="dot"></span><span class="brand-text">Bili Skip Self</span></div>
    <span class="panel-summary"></span>
    <button class="icon-btn collapse" type="button" title="折叠/展开">−</button>
  </div>
  <div class="panel-body">
    <div class="status-row">
      <span class="spinner" hidden></span>
      <span class="status-text">等待视频页</span>
    </div>
    <div class="detail"></div>
    <div class="actions">
      <button class="btn blue manual-skip" type="button" hidden>跳过当前段</button>
      <button class="btn" type="button" data-action="retry">重新分析</button>
      <button class="btn" type="button" data-action="settings">设置</button>
    </div>
  </div>
</div>
<div class="toast" hidden>
  <div class="toast-title"></div>
  <div class="toast-msg"></div>
  <div class="toast-actions"></div>
</div>
`;

export class OverlayUI {
  constructor() {
    this.host = document.createElement("div");
    this.host.id = "bili-skip-self-root";
    this.shadow = this.host.attachShadow({ mode: "open" });

    const style = document.createElement("style");
    style.textContent = STYLE;
    this.shadow.appendChild(style);

    const wrapper = document.createElement("div");
    wrapper.innerHTML = TEMPLATE;
    while (wrapper.firstChild) this.shadow.appendChild(wrapper.firstChild);

    this.panel = this.shadow.querySelector(".panel");
    this.summaryEl = this.shadow.querySelector(".panel-summary");
    this.statusRow = this.shadow.querySelector(".status-row");
    this.statusText = this.shadow.querySelector(".status-text");
    this.detailEl = this.shadow.querySelector(".detail");
    this.spinner = this.shadow.querySelector(".spinner");
    this.manualSkipBtn = this.shadow.querySelector(".manual-skip");
    this.collapseBtn = this.shadow.querySelector(".collapse");
    this.retryBtn = this.shadow.querySelector('[data-action="retry"]');
    this.settingsBtn = this.shadow.querySelector('[data-action="settings"]');

    this.toast = this.shadow.querySelector(".toast");
    this.toastTitle = this.shadow.querySelector(".toast-title");
    this.toastMsg = this.shadow.querySelector(".toast-msg");
    this.toastActions = this.shadow.querySelector(".toast-actions");

    this.toastTimer = 0;
    this.handlers = { onManualSkip: null, onRetry: null, onSettings: null };

    this.collapseBtn.addEventListener("click", () => {
      const collapsed = this.panel.classList.toggle("collapsed");
      this.collapseBtn.textContent = collapsed ? "+" : "−";
    });
    this.manualSkipBtn.addEventListener("click", () => this.handlers.onManualSkip?.());
    this.retryBtn.addEventListener("click", () => this.handlers.onRetry?.());
    this.settingsBtn.addEventListener("click", () => this.handlers.onSettings?.());

    this.toast.addEventListener("mouseenter", () => this.pauseToastTimer());
    this.toast.addEventListener("mouseleave", () => {
      if (!this.toast.hidden) this.startToastTimer();
    });

    document.documentElement.appendChild(this.host);
    this.setCollapsed(true);
    this.setVisible(false);
  }

  bind(handlers = {}) {
    this.handlers = { ...this.handlers, ...handlers };
  }

  setVisible(visible) {
    this.host.style.display = visible ? "" : "none";
  }

  setCollapsed(collapsed) {
    this.panel.classList.toggle("collapsed", Boolean(collapsed));
    this.collapseBtn.textContent = collapsed ? "+" : "−";
  }

  setStatus({ text, detail = "", kind = "idle", busy = false }) {
    this.statusText.textContent = text || "";
    this.detailEl.textContent = detail || "";
    this.detailEl.title = detail || "";
    this.summaryEl.textContent = text || "";
    this.summaryEl.title = text || "";
    this.summaryEl.className = `panel-summary ${kind}`;
    this.statusRow.className = `status-row ${kind}`;
    this.spinner.hidden = !busy;
  }

  setManualSkipVisible(visible) {
    this.manualSkipBtn.hidden = !visible;
  }

  showToast({ title, message = "", actions = [] }) {
    this.pauseToastTimer();
    this.toastTitle.textContent = title || "";
    this.toastMsg.textContent = message || "";
    this.toastActions.replaceChildren();

    for (const action of actions) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = `btn ${action.kind || ""}`.trim();
      button.textContent = action.label;
      button.addEventListener("click", () => {
        try {
          action.onClick?.();
        } finally {
          // Keep the toast visible only if the action asked us to.
          if (!action.keepOpen) this.hideToast();
        }
      });
      this.toastActions.appendChild(button);
    }

    this.toast.hidden = false;
    this.startToastTimer();
  }

  hideToast() {
    this.pauseToastTimer();
    this.toast.hidden = true;
    this.toastActions.replaceChildren();
  }

  pauseToastTimer() {
    if (this.toastTimer) {
      clearTimeout(this.toastTimer);
      this.toastTimer = 0;
    }
  }

  startToastTimer() {
    this.pauseToastTimer();
    this.toastTimer = setTimeout(() => {
      this.toastTimer = 0;
      this.toast.hidden = true;
      this.toastActions.replaceChildren();
    }, 10000);
  }
}
