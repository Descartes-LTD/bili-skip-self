/**
 * Silent continuous-playback controller for video pages.
 *
 * It never renders playlist UI. It syncs the tab session, attempts autoplay,
 * reports near-end/ended events to the background, and exposes Media Session
 * metadata/commands so media keys can drive next/prev/toggle.
 */
import { getSettings } from "../shared/storage.js";
import { findMainVideo, parseVideoUrl } from "./video-utils.js";

export class PlaylistController {
  constructor({ ui }) {
    this.ui = ui;
    this.video = null;
    this.attachedVideo = null;
    this.currentKey = "";
    this.currentInfo = null;
    this.sessionState = null;
    this.syncToken = 0;
    this.nearEndSent = false;
    this.endedSent = false;
    this.autoPlayTimer = 0;
    this.autoPlayAttempts = 0;
    this.mediaHandlersSet = false;

    this.boundEnded = () => this.handleEnded();
    this.boundTimeUpdate = () => this.handleTimeUpdate();
    this.boundLoadedMetadata = () => this.handleMediaReset();
    this.boundEmptied = () => this.handleMediaReset();
    this.boundPlaying = () => {
      if (this.sessionState) this.updateMediaSession();
    };

    chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
      const type = message?.type;
      if (type === "PLAYLIST_SESSION_CHANGED") {
        if (parseVideoUrl()) this.syncSession();
        sendResponse({ ok: true });
        return false;
      }
      if (type === "PLAYLIST_TOGGLE_PLAY") {
        if (!this.video) {
          sendResponse({ ok: false, error: "当前页面没有可控制的视频" });
          return false;
        }
        const paused = this.togglePlay();
        sendResponse({ ok: true, paused });
        return false;
      }
      if (type === "PLAYLIST_GET_VIDEO_STATE") {
        sendResponse({ ok: true, paused: this.video ? this.video.paused : null });
        return false;
      }
      if (type === "PLAYLIST_SHOW_TOAST") {
        this.ui.showToast(message.text || "", message.duration || 2500);
        sendResponse({ ok: true });
        return false;
      }
      return false;
    });

    this.checkUrl();
    this.checkVideo();
    setInterval(() => this.checkUrl(), 500);
    setInterval(() => this.checkVideo(), 500);
    setInterval(() => this.checkNearEnd(), 300);
  }

  checkUrl() {
    const info = parseVideoUrl();
    const key = info ? `${info.bvid}:${info.page}` : "";
    if (key === this.currentKey) return;

    this.currentKey = key;
    this.currentInfo = info;
    this.nearEndSent = false;
    this.endedSent = false;
    this.sessionState = null;
    this.clearAutoPlayTimer();

    if (!info) {
      this.clearMediaSession();
      return;
    }

    this.syncSession();
  }

  checkVideo() {
    if (!this.currentInfo) {
      if (this.video) this.setVideo(null);
      return;
    }

    const video = findMainVideo();
    if (video !== this.video) {
      this.setVideo(video);
      this.nearEndSent = false;
      this.endedSent = false;
    }
  }

  setVideo(video) {
    if (this.attachedVideo) {
      this.attachedVideo.removeEventListener("ended", this.boundEnded);
      this.attachedVideo.removeEventListener("timeupdate", this.boundTimeUpdate);
      this.attachedVideo.removeEventListener("loadedmetadata", this.boundLoadedMetadata);
      this.attachedVideo.removeEventListener("emptied", this.boundEmptied);
      this.attachedVideo.removeEventListener("playing", this.boundPlaying);
    }

    this.attachedVideo = video;
    this.video = video;

    if (video) {
      video.addEventListener("ended", this.boundEnded);
      video.addEventListener("timeupdate", this.boundTimeUpdate);
      video.addEventListener("loadedmetadata", this.boundLoadedMetadata);
      video.addEventListener("emptied", this.boundEmptied);
      video.addEventListener("playing", this.boundPlaying);
      if (this.sessionState) this.scheduleAutoPlay();
    }
  }

  handleMediaReset() {
    this.nearEndSent = false;
    this.endedSent = false;
  }

  async syncSession() {
    const info = parseVideoUrl();
    if (!info) return;

    const token = ++this.syncToken;
    try {
      const response = await chrome.runtime.sendMessage({
        type: "PLAYLIST_SYNC",
        bvid: info.bvid,
        page: info.page,
      });
      if (token !== this.syncToken) return;

      this.sessionState = response?.sessionData || null;
      if (this.sessionState) {
        this.updateMediaSession();
        this.scheduleAutoPlay();
      } else {
        this.clearMediaSession();
        this.clearAutoPlayTimer();
      }
    } catch {
      // Background may be restarting; the next navigation will retry.
    }
  }

  clearAutoPlayTimer() {
    if (this.autoPlayTimer) {
      clearTimeout(this.autoPlayTimer);
      this.autoPlayTimer = 0;
    }
  }

  scheduleAutoPlay() {
    this.clearAutoPlayTimer();
    this.autoPlayAttempts = 0;

    const attempt = async () => {
      if (!this.sessionState) return;
      const video = this.video;
      if (!video) {
        this.autoPlayAttempts += 1;
        if (this.autoPlayAttempts < 6) {
          this.autoPlayTimer = setTimeout(attempt, 500);
        }
        return;
      }
      if (video.readyState < 2) {
        this.autoPlayAttempts += 1;
        if (this.autoPlayAttempts < 6) {
          this.autoPlayTimer = setTimeout(attempt, 500);
        }
        return;
      }
      if (!video.paused || video.ended) return;

      const settings = await getSettings();
      if (settings.pauseUntilDetected) {
        // The ad-skip controller pauses during analysis and resumes afterwards.
        return;
      }

      try {
        await video.play();
      } catch {
        this.ui.showToast("自动播放被浏览器拦截，请点击视频播放", 4000);
      }
    };

    this.autoPlayTimer = setTimeout(attempt, 700);
  }

  togglePlay() {
    const video = this.video;
    if (!video) return null;
    if (video.paused) {
      video.play().catch(() => {});
      return false;
    }
    video.pause();
    return true;
  }

  checkNearEnd() {
    if (!this.currentInfo || this.nearEndSent) return;
    const video = this.video;
    if (!video || video.paused || video.ended) return;
    if (!Number.isFinite(video.duration) || video.duration <= 0) return;

    if (video.duration - video.currentTime <= 0.8) {
      this.nearEndSent = true;
      chrome.runtime
        .sendMessage({
          type: "PLAYLIST_ITEM_NEAR_END",
          bvid: this.currentInfo.bvid,
          page: this.currentInfo.page,
        })
        .then((response) => {
          if (response?.ok && response.action === "finished") {
            if (response.playlistDeleted || response.remaining > 0) {
              this.ui.showToast(response.message || "播放列表已播放完毕", 3500);
            }
            this.sessionState = null;
            this.clearMediaSession();
            this.clearAutoPlayTimer();
          }
        })
        .catch(() => {});
    }
  }

  handleTimeUpdate() {
    this.checkNearEnd();
  }

  handleEnded() {
    if (!this.currentInfo || this.endedSent) return;
    this.endedSent = true;

    chrome.runtime
      .sendMessage({
        type: "PLAYLIST_ITEM_ENDED",
        bvid: this.currentInfo.bvid,
        page: this.currentInfo.page,
      })
      .then((response) => {
        if (response?.ok && response.action === "finished") {
          if (response.playlistDeleted || response.remaining > 0) {
            this.ui.showToast(response.message || "播放列表已播放完毕", 3500);
          }
          this.sessionState = null;
          this.clearMediaSession();
          this.clearAutoPlayTimer();
        }
      })
      .catch(() => {});
  }

  updateMediaSession() {
    if (!navigator.mediaSession) return;
    const data = this.sessionState;
    if (!data?.currentItem) {
      this.clearMediaSession();
      return;
    }

    try {
      const metadata = {
        title: data.currentItem.title || data.currentItem.bvid || "Bilibili 视频",
        artist: data.playlistName || "播放列表",
        album: "Bili Skip Self",
      };
      if (data.currentItem.cover) {
        metadata.artwork = [{ src: data.currentItem.cover }];
      }
      navigator.mediaSession.metadata = new MediaMetadata(metadata);
      navigator.mediaSession.setActionHandler("previoustrack", () => {
        this.sendTabControl("prev");
      });
      navigator.mediaSession.setActionHandler("nexttrack", () => {
        this.sendTabControl("next");
      });
      navigator.mediaSession.setActionHandler("stop", () => {
        this.sendTabControl("stop");
      });
      this.mediaHandlersSet = true;
    } catch {
      // Media Session is optional; ignore unsupported environments.
    }
  }

  clearMediaSession() {
    if (!navigator.mediaSession || !this.mediaHandlersSet) return;
    try {
      navigator.mediaSession.setActionHandler("previoustrack", null);
      navigator.mediaSession.setActionHandler("nexttrack", null);
      navigator.mediaSession.setActionHandler("stop", null);
      navigator.mediaSession.metadata = null;
    } catch {
      // Ignore.
    }
    this.mediaHandlersSet = false;
  }

  sendTabControl(action) {
    chrome.runtime
      .sendMessage({ type: "PLAYLIST_TAB_CONTROL", action })
      .then((response) => {
        if (response?.ok === false && response.error) {
          this.ui.showToast(response.error, 2500);
        }
      })
      .catch(() => {});
  }
}
