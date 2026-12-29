/**
 * Time formatting/parsing helpers. All clocks are video-relative seconds and
 * may be displayed as mm:ss or h:mm:ss in prompts, UI, and cache payloads.
 */
export function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

export function formatClock(seconds) {
  const total = Math.max(0, Math.floor(Number(seconds) || 0));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const mm = String(m).padStart(2, "0");
  const ss = String(s).padStart(2, "0");
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

/**
 * Parse a clock string or numeric value into seconds.
 * Accepts "mm:ss", "hh:mm:ss", "90", "90.5", and "1分30秒".
 * Returns null when the value is not a valid non-negative time.
 */
export function parseClock(value) {
  if (typeof value === "number") {
    return Number.isFinite(value) && value >= 0 ? value : null;
  }
  if (typeof value !== "string") return null;

  const text = value.trim();
  if (!text) return null;

  if (/^\d+(?:\.\d+)?$/.test(text)) {
    const n = Number(text);
    return Number.isFinite(n) && n >= 0 ? n : null;
  }

  const cn = text.match(/^(?:(\d+)\s*小时)?\s*(?:(\d+)\s*分)?\s*(?:(\d+(?:\.\d+)?)\s*秒)?$/);
  if (cn && (cn[1] || cn[2] || cn[3]) && /[小时分秒]/.test(text)) {
    const h = Number(cn[1] || 0);
    const m = Number(cn[2] || 0);
    const s = Number(cn[3] || 0);
    const total = h * 3600 + m * 60 + s;
    return Number.isFinite(total) && total >= 0 ? total : null;
  }

  const parts = text.split(":");
  if (parts.length < 2 || parts.length > 3) return null;
  if (parts.some((part) => !/^\d+(?:\.\d+)?$/.test(part))) return null;

  const nums = parts.map(Number);
  if (parts.length === 2) {
    const [m, s] = nums;
    if (s >= 60) return null;
    return m * 60 + s;
  }
  const [h, m, s] = nums;
  if (m >= 60 || s >= 60) return null;
  return h * 3600 + m * 60 + s;
}
