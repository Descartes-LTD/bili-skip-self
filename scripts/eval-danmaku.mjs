import { readFileSync } from "node:fs";
import { fetchDanmaku } from "../src/background/danmaku.js";
import {
  buildDanmakuAnalysis,
  normalizeDanmaku,
  parseDanmakuXml,
  summarizeCandidate,
} from "../src/shared/danmaku.js";

function arg(name) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : "";
}

const cid = Number(arg("cid"));
const duration = Number(arg("duration"));
const file = arg("file");
const name = arg("name") || (cid ? `cid-${cid}` : "danmaku");

if (!Number.isFinite(duration) || duration <= 0 || (!cid && !file)) {
  console.error("Usage: node scripts/eval-danmaku.mjs --duration 756 (--cid 44702501337 | --file danmaku.json|xml) [--name label]");
  process.exit(1);
}

let entries;
if (file) {
  const raw = readFileSync(file, "utf8");
  entries = raw.trimStart().startsWith("<")
    ? parseDanmakuXml(raw).entries
    : normalizeDanmaku(JSON.parse(raw), duration);
} else {
  entries = (await fetchDanmaku(cid)).entries;
}

const analysis = buildDanmakuAnalysis({ entries, duration });
console.log(`[${name}] entries=${analysis.stats.entries} windows=${analysis.stats.windows} targets=${analysis.stats.targetEvents} candidates=${analysis.stats.candidates}`);
for (const event of analysis.targetEvents) {
  console.log(`  target event ${event.t.toFixed(1)} ${event.text} => ${event.target} (${event.strength}/${event.kind})`);
}
for (const candidate of analysis.candidates) {
  const summary = summarizeCandidate(candidate, analysis.windows, analysis.targetEvents);
  const json = JSON.stringify(summary);
  console.log(
    `  candidate ${candidate.id} ${candidate.start}-${candidate.end} kind=${candidate.kind} target=${candidate.target ?? "-"} support=${candidate.support ?? "-"} windows=${summary.windows.length} chars=${json.length} estTokens=${Math.round(json.length / 1.5)}`,
  );
}
