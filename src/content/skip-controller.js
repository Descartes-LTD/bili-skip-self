/**
 * Content-script ad skipper.
 *
 * Polls the video element via RAF/timeupdate and seeks when the current time
 * enters a detected segment. Manual seeking into a segment is guarded unless the
 * user enabled skipOnManualSeek; undo/reject add per-session suppression.
 */
import {
  buildSkipTarget,
  findSegmentAt,
  segmentKey,
  shouldAutoSkip,
} from "../shared/skip-core.js";
import { formatClock } from "../shared/time.js";

export class SkipController {
  constructor({ ui, onNotAd }) {
    this.ui = ui;
    this.onNotAd = onNotAd;

    this.settings = null;
    this.segments = [];
    this.suppressed = new Set();

    this.video = null;
    this.attachedVideo = null;
    this.ownSeek = false;
    this.manualEntry = false;
    this.lastSkipAt = -Infinity;
    this.lastSkipped = null;
    this.manualVisible = false;

    this.boundTick = this.tick.bind(this);
    this.boundSeeking = this.handleSeeking.bind(this);
    this.boundTimeUpdate = this.handleTimeUpdate.bind(this);

    this.rafId = requestAnimationFrame(this.boundTick);
  }

  setSettings(settings) {
    this.settings = settings;
    this.updateManualVisibility();
  }

  setSegments(segments) {
    this.segments = Array.isArray(segments) ? segments.slice() : [];
    this.updateManualVisibility();
  }

  resetSession() {
    this.suppressed.clear();
    this.manualEntry = false;
    this.ownSeek = false;
    this.lastSkipped = null;
    this.lastSkipAt = -Infinity;
    this.ui.hideToast();
    this.updateManualVisibility();
  }

  setVideo(video) {
    if (this.attachedVideo === video) return;

    if (this.attachedVideo) {
      this.attachedVideo.removeEventListener("seeking", this.boundSeeking);
      this.attachedVideo.removeEventListener("timeupdate", this.boundTimeUpdate);
    }

    this.attachedVideo = video;
    this.video = video;
    this.manualEntry = false;
    this.ownSeek = false;
    this.lastSkipped = null;
    this.lastSkipAt = -Infinity;

    if (video) {
      video.addEventListener("seeking", this.boundSeeking);
      video.addEventListener("timeupdate", this.boundTimeUpdate);
    }

    this.updateManualVisibility();
  }

  handleSeeking() {
    if (this.ownSeek) return;
    const video = this.video;
    if (!video) return;

    const inside = findSegmentAt(this.segments, video.currentTime, this.suppressed);
    this.manualEntry = Boolean(inside) && !this.settings?.skipOnManualSeek;
    this.updateManualVisibility();
  }

  handleTimeUpdate() {
    if (!this.settings?.enabled) return;
    this.tryAutoSkip();
    this.updateManualVisibility();
  }

  tryAutoSkip() {
    const video = this.video;
    if (!video || !video.isConnected || !this.settings || !this.settings.enabled) return;
    if (!this.settings.autoSkip) return;
    if (video.paused || video.ended || video.readyState < 2) return;

    const inside = findSegmentAt(this.segments, video.currentTime, this.suppressed);
    if (!inside && this.manualEntry) this.manualEntry = false;

    const segment = findSegmentAt(this.segments, video.currentTime, this.suppressed, {
      leadIn: 0.15,
      tail: 0.3,
    });
    if (!segment) return;

    const blockedByManual = this.manualEntry && !this.settings.skipOnManualSeek;
    if (
      shouldAutoSkip({
        segment,
        t: video.currentTime,
        manualEntry: blockedByManual,
        suppressed: this.suppressed,
        now: performance.now(),
        lastSkipAt: this.lastSkipAt,
      })
    ) {
      this.performSkip(segment, video.currentTime);
    }
  }

  tick() {
    this.rafId = requestAnimationFrame(this.boundTick);
    this.tryAutoSkip();
    this.updateManualVisibility();
  }

  evaluateNow() {
    this.tryAutoSkip();
    this.updateManualVisibility();
  }

  performSkip(segment, from) {
    const video = this.video;
    if (!video || !segment) return;

    const target = buildSkipTarget(segment, video.duration);
    this.ownSeek = true;
    this.lastSkipAt = performance.now();
    this.lastSkipped = { segment, from };

    try {
      video.currentTime = target;
    } catch {
      this.ownSeek = false;
      return;
    }

    setTimeout(() => {
      this.ownSeek = false;
    }, 100);

    this.manualEntry = false;
    this.updateManualVisibility();

    if (this.settings?.showToast !== false) {
      const reason = String(segment.reason || "").trim().slice(0, 100);
      this.ui.showToast({
        title: "已跳过广告",
        message: `${formatClock(segment.start)} - ${formatClock(segment.end)}${reason ? `\n${reason}` : ""}`,
        actions: [
          { label: "撤销", kind: "primary", onClick: () => this.undoLast() },
          { label: "不是广告", kind: "ghost", onClick: () => this.rejectLast() },
        ],
      });
    }
  }

  undoLast() {
    const video = this.video;
    const last = this.lastSkipped;
    if (!video || !last) return;

    this.suppress(last.segment);
    this.ownSeek = true;
    const duration = Number.isFinite(video.duration) ? video.duration : Number.MAX_SAFE_INTEGER;
    const target = Math.max(0, Math.min(last.from, duration));
    try {
      video.currentTime = target;
    } catch {
      // Ignore seek failures.
    }
    setTimeout(() => {
      this.ownSeek = false;
    }, 100);

    this.manualEntry = true;
    this.lastSkipped = null;
    this.ui.hideToast();
    this.updateManualVisibility();
  }

  rejectLast() {
    const last = this.lastSkipped;
    this.ui.hideToast();
    if (!last) return;

    this.suppress(last.segment);
    this.lastSkipped = null;
    this.manualEntry = false;
    this.updateManualVisibility();
    this.onNotAd?.(last.segment);
  }

  suppress(segment) {
    if (segment) this.suppressed.add(segmentKey(segment));
  }

  skipCurrentManually() {
    const video = this.video;
    if (!video) return;
    const segment = findSegmentAt(this.segments, video.currentTime, this.suppressed);
    if (!segment) return;
    this.manualEntry = false;
    this.performSkip(segment, video.currentTime);
  }

  updateManualVisibility() {
    const video = this.video;
    const settings = this.settings;
    const segment = video ? findSegmentAt(this.segments, video.currentTime, this.suppressed) : null;
    const enabled = Boolean(settings?.enabled);
    const blockedByManual = Boolean(this.manualEntry && !settings?.skipOnManualSeek);
    const autoDisabled = Boolean(settings && !settings.autoSkip);
    const paused = Boolean(video && (video.paused || video.ended));

    const visible = Boolean(segment && enabled && (blockedByManual || autoDisabled || paused));
    if (visible !== this.manualVisible) {
      this.manualVisible = visible;
      this.ui.setManualSkipVisible(visible);
    }
  }
}
