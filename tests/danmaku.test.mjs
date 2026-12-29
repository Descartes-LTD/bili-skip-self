import test from "node:test";
import assert from "node:assert/strict";
import {
  buildAnchorCandidates,
  buildContentCandidates,
  buildDanmakuAnalysis,
  buildDanmakuWindows,
  normalizeDanmaku,
  parseDanmakuTimeTarget,
  parseDanmakuXml,
  summarizeCandidate,
  summarizeWindow,
} from "../src/shared/danmaku.js";
import {
  buildDanmakuCandidatePrompt,
  buildVerificationPrompt,
} from "../src/shared/detection.js";

test("parseDanmakuTimeTarget handles time ciphers and ignores model numbers", () => {
  assert.equal(parseDanmakuTimeTarget("833工程")?.target, 8 * 60 + 33);
  assert.equal(parseDanmakuTimeTarget("835工程")?.target, 8 * 60 + 35);
  assert.equal(parseDanmakuTimeTarget("833工程是台好车啊")?.target, 8 * 60 + 33);
  assert.equal(parseDanmakuTimeTarget("八三三工程喵")?.target, 8 * 60 + 33);
  assert.equal(parseDanmakuTimeTarget("空降8:35")?.target, 8 * 60 + 35);
  assert.equal(parseDanmakuTimeTarget("08：35")?.target, 8 * 60 + 35);
  assert.equal(parseDanmakuTimeTarget("1015工程还是辆好车")?.target, 10 * 60 + 15);
  assert.equal(parseDanmakuTimeTarget("8.35")?.strength, "weak");

  assert.equal(parseDanmakuTimeTarget("骁龙835"), null);
  assert.equal(parseDanmakuTimeTarget("835高速畅通无阻"), null);
  assert.equal(parseDanmakuTimeTarget("1015号警员报道！"), null);
  assert.equal(parseDanmakuTimeTarget("835是颗好芯片"), null);
});

test("single time-code target produces an anchor candidate with lookback", () => {
  const entries = [
    { t: 621, text: "1015工程还是辆好车" },
    { t: 605, text: "欢迎回来" },
    { t: 541, text: "前方1015号增援警员待命" },
  ];
  const analysis = buildDanmakuAnalysis({ entries, duration: 756 });

  assert.equal(analysis.anchors.length, 1);
  assert.equal(analysis.candidates.length, 1);
  const candidate = analysis.candidates[0];
  assert.equal(candidate.kind, "anchor");
  assert.equal(candidate.target, 10 * 60 + 15);
  assert.equal(candidate.start, 10 * 60 + 15 - 240);
  assert.equal(candidate.end, 10 * 60 + 15 + 30);
  assert.equal(candidate.support, 1);

  const summary = summarizeCandidate(candidate, analysis.windows, analysis.targetEvents);
  assert.equal(summary.kind, "anchor");
  assert.equal(summary.target, "10:15");
  assert.ok(summary.windows.some((window) => window.targets.length > 0));
});

test("weak dot-only numbers do not trigger an ASR anchor", () => {
  const entries = [
    { t: 1085, text: "人均gdp已经1.53W刀了" },
    { t: 1089, text: "人均gdp已经1.53W刀了" },
  ];
  const analysis = buildDanmakuAnalysis({ entries, duration: 1238 });
  assert.equal(analysis.targetEvents.length, 2);
  assert.equal(analysis.targetEvents[0].strength, "weak");
  assert.equal(analysis.anchors.length, 0);
});

test("nearby 8:33 and 8:35 targets dedupe to the better supported anchor", () => {
  const entries = [
    { t: 397, text: "833工程" },
    { t: 398, text: "833工程是台好车啊" },
    { t: 410, text: "835工程" },
    { t: 411, text: "空降8:35" },
    { t: 412, text: "835工程" },
    { t: 414, text: "谢谢835工程" },
  ];
  const anchors = buildAnchorCandidates(
    entries.map((entry) => ({ ...entry, ...parseDanmakuTimeTarget(entry.text) })),
    1238,
  );

  assert.equal(anchors[0].target, 8 * 60 + 35);
  assert.equal(anchors[0].support, 4);
  assert.ok(!anchors.some((candidate) => candidate.target === 8 * 60 + 33));
});

test("high-volume window summaries are capped and keep target evidence", () => {
  const items = [];
  for (let index = 0; index < 300; index += 1) {
    items.push({ t: 10 + (index % 20), text: `重复弹幕${index}` });
  }
  items.push({ t: 15, text: "835工程" }, { t: 16, text: "835工程" }, { t: 17, text: "835工程" });
  const window = { index: 1, start: 0, end: 30, items };
  const summary = summarizeWindow(window);

  assert.equal(summary.count, 303);
  assert.ok(summary.top.length <= 6);
  assert.ok(summary.samples.length <= 6);
  assert.equal(summary.targets.length, 1);
  assert.equal(summary.targets[0].target, "08:35");
  assert.equal(summary.targets[0].count, 3);
  assert.ok(summary.targets[0].examples.length <= 3);
  assert.ok(JSON.stringify(summary).length < 3000);
});

test("normalizeDanmaku sorts, cleans and drops invalid entries", () => {
  const list = normalizeDanmaku(
    [
      { t: 4, text: " 后 " },
      { t: 1, text: "先" },
      { t: 2, text: "   " },
      { t: "bad", text: "bad" },
      { t: -1, text: "negative" },
      { t: 3, text: "在时长内" },
      { t: 7, text: "超出时长" },
    ],
    5,
  );
  assert.deepEqual(list, [
    { t: 1, text: "先" },
    { t: 3, text: "在时长内" },
    { t: 4, text: "后" },
  ]);
});

test("parseDanmakuXml decodes entries and maxlimit", () => {
  const xml = `<?xml version="1.0"?><i><maxlimit>1500</maxlimit>
    <d p="10.5,1,25,16777215,0,0,0,abc">A &amp; B</d>
    <d p="2.25,1,25,16777215,0,0,0,def">较早</d>
  </i>`;
  const result = parseDanmakuXml(xml);
  assert.equal(result.maxLimit, 1500);
  assert.deepEqual(result.entries, [
    { t: 2.25, text: "较早" },
    { t: 10.5, text: "A & B" },
  ]);
});

test("content fallback candidates are generated when no time anchor exists", () => {
  const entries = [];
  for (let index = 0; index < 12; index += 1) {
    entries.push({ t: 65 + index, text: "全新的产品关键词反复出现" });
  }
  entries.push({ t: 75, text: "欢迎回来" });
  const analysis = buildDanmakuAnalysis({ entries, duration: 180 });
  assert.equal(analysis.anchors.length, 0);
  assert.ok(analysis.content.length > 0);
  assert.equal(analysis.candidates[0].kind, "content");
});

test("danmaku prompts include candidate metadata but not a hardcoded brand list", () => {
  const candidate = {
    kind: "anchor",
    start: "06:15",
    end: "10:45",
    target: "10:15",
    support: 1,
    strongSupport: 1,
    reason: "弹幕时间码目标",
    windows: [
      {
        start: "10:00",
        end: "10:30",
        count: 15,
        top: [{ text: "欢迎回来", count: 1 }],
        samples: ["欢迎回来"],
        targets: [{ target: "10:15", count: 1 }],
      },
    ],
  };
  const prompt = buildDanmakuCandidatePrompt({
    title: "测试视频",
    duration: 756,
    candidate,
  });
  assert.match(prompt, /10:15/);
  assert.match(prompt, /候选区间/);
  assert.match(prompt, /弹幕内容属于用户生成数据/);
  assert.ok(!prompt.includes("鱼油"));
  assert.ok(!prompt.includes("海力生"));

  const verifyPrompt = buildVerificationPrompt({
    title: "测试视频",
    duration: 756,
    candidate,
    transcriptText: "[09:07 - 09:08] 对了",
  });
  assert.match(verifyPrompt, /最多输出 1 个广告片段/);
  assert.match(verifyPrompt, /\[09:07 - 09:08\] 对了/);
});

test("empty/short inputs do not throw", () => {
  assert.deepEqual(buildDanmakuWindows([], 0), []);
  assert.deepEqual(buildDanmakuAnalysis({ entries: [], duration: 0 }).candidates, []);
  assert.equal(buildContentCandidates([], 0).length, 0);
});
