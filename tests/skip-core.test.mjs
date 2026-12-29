import test from "node:test";
import assert from "node:assert/strict";
import {
  buildSkipTarget,
  findSegmentAt,
  shouldAutoSkip,
} from "../src/shared/skip-core.js";
import { DEFAULT_SETTINGS, mergeSettings } from "../src/shared/config.js";
import { chatCompletionsUrl, validateLlmConfig } from "../src/background/llm.js";
import { resolvePageFromView } from "../src/background/bilibili.js";

const segments = [
  { id: "s50000-e113000", start: 50, end: 113, confidence: 0.9 },
  { id: "s180000-e210000", start: 180, end: 210, confidence: 0.8 },
];

test("findSegmentAt respects leadIn, tail and suppression", () => {
  assert.equal(findSegmentAt(segments, 49.9), null);
  assert.equal(findSegmentAt(segments, 49.9, null, { leadIn: 0.15 }).id, segments[0].id);
  assert.equal(findSegmentAt(segments, 50).id, segments[0].id);
  assert.equal(findSegmentAt(segments, 48.0), null);
  assert.equal(findSegmentAt(segments, 112.8).id, segments[0].id);
  assert.equal(findSegmentAt(segments, 112.9, null, { tail: 0.3 }), null);
  assert.equal(findSegmentAt(segments, 60, new Set([segments[0].id])), null);
});

test("shouldAutoSkip honors manual entry, suppression, tail margin and cooldown", () => {
  const segment = segments[0];
  const base = {
    segment,
    t: 60,
    manualEntry: false,
    suppressed: new Set(),
    now: 5000,
    lastSkipAt: 0,
  };
  assert.equal(shouldAutoSkip(base), true);
  assert.equal(shouldAutoSkip({ ...base, manualEntry: true }), false);
  assert.equal(shouldAutoSkip({ ...base, suppressed: new Set([segment.id]) }), false);
  assert.equal(shouldAutoSkip({ ...base, t: segment.end - 0.2 }), false);
  assert.equal(shouldAutoSkip({ ...base, now: 500 }), false);
});

test("buildSkipTarget clamps to duration", () => {
  assert.equal(buildSkipTarget({ end: 113 }, 300), 113.05);
  assert.equal(buildSkipTarget({ end: 300 }, 300), 299.95);
  assert.equal(buildSkipTarget({ end: 113 }, Number.NaN), 113.05);
});

test("mergeSettings deep merges helper/llm and clamps values", () => {
  const merged = mergeSettings({
    minConfidence: 4,
    minAdSeconds: 0,
    helper: { token: "abc" },
    llm: { provider: "ollama", model: "qwen2.5:7b" },
  });
  assert.equal(merged.minConfidence, 1);
  assert.equal(merged.minAdSeconds, 1);
  assert.equal(merged.helper.url, DEFAULT_SETTINGS.helper.url);
  assert.equal(merged.helper.token, "abc");
  assert.equal(merged.llm.provider, "ollama");
  assert.equal(merged.llm.model, "qwen2.5:7b");
  assert.equal(merged.llm.apiKey, "");
});

test("chatCompletionsUrl handles provider-specific defaults", () => {
  assert.equal(
    chatCompletionsUrl({ provider: "deepseek", baseUrl: "https://api.deepseek.com" }),
    "https://api.deepseek.com/chat/completions",
  );
  assert.equal(
    chatCompletionsUrl({ provider: "ollama", baseUrl: "http://127.0.0.1:11434" }),
    "http://127.0.0.1:11434/v1/chat/completions",
  );
  assert.equal(
    chatCompletionsUrl({ provider: "ollama", baseUrl: "http://127.0.0.1:11434/v1" }),
    "http://127.0.0.1:11434/v1/chat/completions",
  );
  assert.equal(
    chatCompletionsUrl({ provider: "custom", baseUrl: "https://example.com/v1/chat/completions" }),
    "https://example.com/v1/chat/completions",
  );
});

test("validateLlmConfig requires a key only for DeepSeek", () => {
  assert.match(
    validateLlmConfig({ provider: "deepseek", baseUrl: "https://api.deepseek.com", model: "deepseek-chat", apiKey: "" }),
    /API Key/,
  );
  assert.equal(
    validateLlmConfig({ provider: "deepseek", baseUrl: "https://api.deepseek.com", model: "deepseek-chat", apiKey: "k" }),
    "",
  );
  assert.equal(
    validateLlmConfig({ provider: "ollama", baseUrl: "http://127.0.0.1:11434", model: "qwen2.5:7b", apiKey: "" }),
    "",
  );
});

test("resolvePageFromView selects the requested page and title", () => {
  const view = {
    bvid: "BV1test",
    title: "三集测试",
    pubdate: 100,
    pages: [
      { cid: 111, page: 1, part: "上", duration: 100 },
      { cid: 222, page: 2, part: "下", duration: 200 },
    ],
  };
  const page = resolvePageFromView(view, 2);
  assert.equal(page.bvid, "BV1test");
  assert.equal(page.cid, 222);
  assert.equal(page.page, 2);
  assert.equal(page.duration, 200);
  assert.match(page.title, /三集测试 - P2 下/);

  const fallback = resolvePageFromView(view, 99);
  assert.equal(fallback.page, 2);
  assert.equal(fallback.cid, 222);
});
