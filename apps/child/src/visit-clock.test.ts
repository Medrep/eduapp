import { test } from "node:test";
import assert from "node:assert/strict";
import { visitClock } from "./visit-clock.ts";

test("visible reading without input counts, background and suspension do not", () => {
  const tick = visitClock(50, true);
  assert.equal(tick(15050, true), 15000);
  assert.equal(tick(17050, false), 17000);
  assert.equal(tick(217050, true), 17000);
  assert.equal(tick(221050, true), 21000);
  assert.equal(tick(500000, true), 21000);
  assert.equal(tick(502000, false), 23000);
  assert.equal(visitClock(700000, false)(900000, true), 0);
});

test("checkpoint rounding never adds fractions twice and caps one visit at 24 hours", () => {
  const tick = visitClock(0, true);
  assert.equal(tick(1.7, true), 1);
  assert.equal(tick(2.2, true), 2);
  for (let t = 15000; t <= 90000000; t += 15000) tick(t, true);
  assert.equal(tick(90000001, true), 86400000);
});
