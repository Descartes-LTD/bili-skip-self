import test from "node:test";
import assert from "node:assert/strict";
import { formatClock, parseClock } from "../src/shared/time.js";

test("parseClock parses common clock formats", () => {
  assert.equal(parseClock("01:53"), 113);
  assert.equal(parseClock("1:02:03"), 3723);
  assert.equal(parseClock("90"), 90);
  assert.equal(parseClock("90.5"), 90.5);
  assert.equal(parseClock("1分30秒"), 90);
  assert.equal(parseClock(42), 42);
});

test("parseClock rejects invalid values", () => {
  assert.equal(parseClock("01:60"), null);
  assert.equal(parseClock("abc"), null);
  assert.equal(parseClock(""), null);
  assert.equal(parseClock(-1), null);
  assert.equal(parseClock(null), null);
});

test("formatClock formats short and long durations", () => {
  assert.equal(formatClock(0), "00:00");
  assert.equal(formatClock(113), "01:53");
  assert.equal(formatClock(3723), "1:02:03");
  assert.equal(formatClock(-5), "00:00");
});
