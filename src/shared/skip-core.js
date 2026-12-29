/**
 * Pure skip-decision helpers shared by the content controller and unit tests.
 * Timing/boundary rules live here; DOM and video-element access stay elsewhere.
 */
import { segmentId } from "./detection.js";

export function segmentKey(segment) {
  if (!segment) return "";
  return segment.id || segmentId(Number(segment.start) || 0, Number(segment.end) || 0);
}

export function isSuppressed(segment, suppressed) {
  return Boolean(suppressed && suppressed.has(segmentKey(segment)));
}

/**
 * Find the first active segment containing t.
 * leadIn expands the start slightly so natural playback can trigger just before the boundary.
 * tail shortens the end slightly so we never skip when only milliseconds remain.
 */
export function findSegmentAt(segments, t, suppressed, { leadIn = 0, tail = 0 } = {}) {
  for (const segment of Array.isArray(segments) ? segments : []) {
    if (isSuppressed(segment, suppressed)) continue;
    if (t >= segment.start - leadIn && t < segment.end - tail) return segment;
  }
  return null;
}

export function isInAnySegment(segments, t, suppressed) {
  return Boolean(findSegmentAt(segments, t, suppressed));
}

export function shouldAutoSkip({
  segment,
  t,
  manualEntry,
  suppressed,
  now,
  lastSkipAt,
  cooldownMs = 1200,
}) {
  if (!segment) return false;
  if (manualEntry) return false;
  if (isSuppressed(segment, suppressed)) return false;
  if (t < segment.start - 0.15 || t >= segment.end - 0.3) return false;
  if (now - lastSkipAt < cooldownMs) return false;
  return true;
}

export function buildSkipTarget(segment, duration) {
  const end = Number(segment?.end) || 0;
  if (Number.isFinite(duration) && duration > 0) {
    return Math.min(end + 0.05, Math.max(0, duration - 0.05));
  }
  return end + 0.05;
}
