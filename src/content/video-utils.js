/**
 * Small DOM/URL helpers shared by content modules. Kept separate so modules do
 * not duplicate Bilibili's current video/URL selectors.
 */
export function parseVideoUrl() {
  const match = location.pathname.match(/\/video\/(BV[0-9A-Za-z]+)/i);
  if (!match) return null;
  const rawPage = new URLSearchParams(location.search).get("p");
  const page = Math.max(1, Math.trunc(Number(rawPage) || 1));
  return { bvid: match[1], page };
}

export function isPlaybackPage() {
  return Boolean(parseVideoUrl());
}

export function findMainVideo() {
  const selectors = [
    ".bpx-player-video-wrap video",
    "#bilibili-player video",
    ".bpx-player-container video",
  ];

  for (const selector of selectors) {
    const videos = Array.from(document.querySelectorAll(selector)).filter(
      (video) => video.isConnected && video.offsetWidth > 0 && video.offsetHeight > 0,
    );
    if (videos.length) {
      return videos.find((video) => !video.paused && !video.ended) || videos[0];
    }
  }

  const fallback = Array.from(document.querySelectorAll("video"))
    .filter((video) => video.isConnected && video.offsetWidth > 100 && video.offsetHeight > 60)
    .sort((a, b) => b.offsetWidth * b.offsetHeight - a.offsetWidth * a.offsetHeight);
  return fallback[0] || null;
}
