import test from "node:test";
import assert from "node:assert/strict";
import {
  applyNegativeFeedback,
  buildPrompt,
  chunkTranscript,
  filterSegments,
  formatTranscript,
  mergeSegments,
  normalizeSegments,
  parseModelOutput,
} from "../src/shared/detection.js";

test("parseModelOutput handles raw, fenced, object and prose-wrapped JSON", () => {
  assert.deepEqual(parseModelOutput("[]"), []);
  assert.deepEqual(parseModelOutput("[{\"start\":\"00:50\",\"end\":\"01:20\"}]"), [
    { start: "00:50", end: "01:20" },
  ]);
  assert.deepEqual(
    parseModelOutput("```json\n[{\"start\":\"00:10\",\"end\":\"00:20\",\"confidence\":1}]\n```"),
    [{ start: "00:10", end: "00:20", confidence: 1 }],
  );
  assert.deepEqual(parseModelOutput("{\"segments\":[{\"start\":\"0:01\",\"end\":\"0:02\"}]}"), [
    { start: "0:01", end: "0:02" },
  ]);
  assert.deepEqual(parseModelOutput("结果如下： [{\"start\":\"0:05\",\"end\":\"0:09\"}] 完毕"), [
    { start: "0:05", end: "0:09" },
  ]);
  assert.throws(() => parseModelOutput("没有广告"), /JSON|数组/);
  assert.throws(() => parseModelOutput(""), /为空/);
});

test("normalizeSegments, mergeSegments and filterSegments compose", () => {
  const raw = [
    { start: "00:50", end: "01:10", confidence: 0.8, reason: "ad A" },
    { start: "01:12", end: "01:53", confidence: 0.9, reason: "ad B" },
    { start: "00:60", end: "00:70", confidence: 0.5 },
    { start: "bad", end: "00:10", confidence: 0.9 },
    { start: "00:00", end: "00:03", confidence: 0.99, reason: "too short" },
  ];
  const normalized = normalizeSegments(raw);
  assert.equal(normalized.length, 3);

  const merged = mergeSegments(normalized);
  assert.equal(merged.length, 2);
  const combined = merged[1];
  assert.equal(combined.start, 50);
  assert.equal(combined.end, 113);
  assert.equal(combined.confidence, 0.9);
  assert.equal(combined.reason, "ad B");

  const filtered = filterSegments(merged, {
    duration: 120,
    minConfidence: 0.7,
    minAdSeconds: 5,
  });
  assert.equal(filtered.length, 1);
  assert.equal(filtered[0].id, "s50000-e113000");
});

test("filterSegments applies confidence, length and duration bounds", () => {
  const segments = normalizeSegments([
    { start: "00:10", end: "00:40", confidence: 0.6 },
    { start: "00:20", end: "00:22", confidence: 0.9 },
    { start: "01:50", end: "02:20", confidence: 0.9 },
  ]);
  const filtered = filterSegments(segments, {
    duration: 120,
    minConfidence: 0.7,
    minAdSeconds: 5,
  });
  assert.equal(filtered.length, 1);
  assert.equal(filtered[0].start, 110);
  assert.equal(filtered[0].end, 120);
});

test("applyNegativeFeedback drops overlapping segments", () => {
  const segments = normalizeSegments([
    { start: "00:50", end: "01:53", confidence: 0.9 },
    { start: "03:00", end: "03:30", confidence: 0.9 },
  ]);
  const filtered = applyNegativeFeedback(segments, [{ start: 50, end: 113 }]);
  assert.equal(filtered.length, 1);
  assert.equal(filtered[0].start, 180);
});

test("chunkTranscript keeps every segment and overlaps boundaries", () => {
  const segments = Array.from({ length: 6 }, (_, index) => ({
    start: index * 10,
    end: index * 10 + 5,
    text: `segment ${index} ` + "x".repeat(60),
  }));

  const chunks = chunkTranscript(segments, 200, 1);
  assert.ok(chunks.length > 1);

  const covered = new Set(chunks.flat().map((item) => item.text));
  assert.equal(covered.size, segments.length);
  for (const segment of segments) {
    assert.ok(covered.has(segment.text));
  }

  assert.equal(chunks[1][0].text, chunks[0][chunks[0].length - 1].text);
});

test("prompt and transcript include the absolute timestamps", () => {
  const transcript = formatTranscript([
    { start: 50, end: 70, text: "先说个事" },
    { start: 70, end: 113, text: "这个产品很好" },
  ]);
  assert.match(transcript, /\[00:50 - 01:10\] 先说个事/);

  const prompt = buildPrompt({
    title: "测试视频",
    duration: 300,
    transcriptText: transcript,
  });
  assert.match(prompt, /测试视频/);
  assert.match(prompt, /05:00/);
  assert.match(prompt, /\[00:50 - 01:10\]/);
});
