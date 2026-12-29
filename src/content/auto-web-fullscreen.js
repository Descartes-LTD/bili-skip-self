/**
 * Automatically clicks Bilibili's "web fullscreen" button after playback starts.
 * It runs at most once per video and never fights a user who already entered
 * fullscreen or exited web fullscreen manually.
 */
import { getSettings } from "../shared/storage.js";
import { findMainVideo, parseVideoUrl } from "./video-utils.js";

const WEB_FULLSCREEN_BUTTON = ".bpx-player-ctrl-web";

export class AutoWebFullscreen {
  constructor() {
    this.settings = null;
    this.currentKey = "";
    this.video = null;
    this.attachedVideo = null;
    this.attempted = false;
    this.retryTimer = 0;
    this.retryCount = 0;

    this.boundTry = () => this.maybeEnter();

    this.refreshSettings();
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === "local" && changes.settings) {
        this.refreshSettings();
      }
    });

    this.check();
    setInterval(() => this.check(), 500);
  }

  async refreshSettings() {
    try {
      this.settings = await getSettings();
      if (this.settings.autoWebFullscreen) this.maybeEnter();
    } catch {
      // Settings may not be ready yet.
    }
  }

  check() {
    const info = parseVideoUrl();
    const key = info ? `${info.bvid}:${info.page}` : "";
    if (key !== this.currentKey) {
      this.currentKey = key;
      this.attempted = false;
      this.retryCount = 0;
      this.clearRetry();
    }

    if (!info) {
      this.setVideo(null);
      return;
    }

    const video = findMainVideo();
    if (video !== this.video) this.setVideo(video);
    if (video && !video.paused && !video.ended) this.maybeEnter();
  }

  setVideo(video) {
    if (this.attachedVideo) {
      this.attachedVideo.removeEventListener("playing", this.boundTry);
      this.attachedVideo.removeEventListener("play", this.boundTry);
    }

    this.attachedVideo = video;
    this.video = video;

    if (video) {
      video.addEventListener("playing", this.boundTry);
      video.addEventListener("play", this.boundTry);
    }
  }

  clearRetry() {
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = 0;
    }
  }

  scheduleRetry() {
    if (this.retryTimer || this.retryCount >= 20) return;
    this.retryCount += 1;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = 0;
      this.maybeEnter();
    }, 300);
  }

  findButton() {
    const container = document.querySelector(".bpx-player-container");
    return container?.querySelector(WEB_FULLSCREEN_BUTTON) || document.querySelector(WEB_FULLSCREEN_BUTTON);
  }

  isWebFullscreen(button) {
    return (
      Boolean(button?.classList.contains("bpx-state-entered")) ||
      document.body.classList.contains("webscreen-fix")
    );
  }

  maybeEnter() {
    if (!this.settings?.autoWebFullscreen) return;
    if (this.attempted || !this.currentKey) return;
    if (!this.video || this.video.paused || this.video.ended) return;
    if (document.fullscreenElement) return;

    const button = this.findButton();
    if (!button) {
      this.scheduleRetry();
      return;
    }

    if (this.isWebFullscreen(button)) {
      this.attempted = true;
      return;
    }

    this.attempted = true;
    try {
      button.click();
    } catch {
      this.attempted = false;
      this.scheduleRetry();
      return;
    }

    setTimeout(() => {
      if (!this.attempted) return;
      const currentButton = this.findButton();
      if (currentButton && !this.isWebFullscreen(currentButton)) {
        this.attempted = false;
        this.scheduleRetry();
      }
    }, 700);
  }
}
