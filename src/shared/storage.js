/**
 * Thin chrome.storage.local wrappers for settings and detection caches.
 * Cache keys are "det:<cid>"; negative feedback is stored inside each cache.
 */
import { STORAGE_KEYS, mergeSettings } from "./config.js";

export async function getSettings() {
  const raw = await chrome.storage.local.get(STORAGE_KEYS.SETTINGS);
  return mergeSettings(raw[STORAGE_KEYS.SETTINGS]);
}

export async function saveSettings(settings) {
  const merged = mergeSettings(settings);
  await chrome.storage.local.set({ [STORAGE_KEYS.SETTINGS]: merged });
  return merged;
}

export async function getDetection(cid) {
  const key = `${STORAGE_KEYS.DETECTION_PREFIX}${cid}`;
  const raw = await chrome.storage.local.get(key);
  return raw[key] || null;
}

export async function saveDetection(cid, data) {
  const key = `${STORAGE_KEYS.DETECTION_PREFIX}${cid}`;
  await chrome.storage.local.set({ [key]: data });
}

export async function addNegativeFeedback(cid, segment) {
  const cached = await getDetection(cid);
  if (!cached) return null;

  const start = Number(segment?.start);
  const end = Number(segment?.end);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return cached;

  const negativeFeedback = Array.isArray(cached.negativeFeedback) ? cached.negativeFeedback.slice() : [];
  negativeFeedback.push({ start, end, at: Date.now() });
  const updated = { ...cached, negativeFeedback };
  await saveDetection(cid, updated);
  return updated;
}

export async function clearDetectionCache() {
  const all = await chrome.storage.local.get(null);
  const keys = Object.keys(all).filter((key) => key.startsWith(STORAGE_KEYS.DETECTION_PREFIX));
  if (keys.length) await chrome.storage.local.remove(keys);
  return keys.length;
}
