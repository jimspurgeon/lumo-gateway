// Run: node --test gateway/quota.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createQuota, localDay, nextMidnightISO } from "./quota.mjs";

const tmp = () => mkdtempSync(join(tmpdir(), "quota-test-"));
const NOW = new Date(2026, 11, 13, 12, 0, 0); // 2026-12-13 noon, local

test("charge increments, persists, and prunes entries older than 14 days", () => {
  const dir = tmp();
  try {
    const q = createQuota({ dir, now: () => NOW, log: () => {} });
    q.charge("lumo-max"); q.charge("lumo-max"); q.charge("lumo-lite");
    const raw = JSON.parse(readFileSync(join(dir, "quota.json"), "utf8"));
    assert.equal(raw.days["2026-12-13"]["lumo-max"], 2);
    assert.equal(raw.days["2026-12-13"]["lumo-lite"], 1);
    // Seed an ancient day; it disappears on the next persist.
    raw.days["2026-11-20"] = { "lumo-max": 5 };
    writeFileSync(join(dir, "quota.json"), JSON.stringify(raw));
    const q2 = createQuota({ dir, now: () => NOW, log: () => {} });
    q2.charge("lumo-max");
    const after = JSON.parse(readFileSync(join(dir, "quota.json"), "utf8"));
    assert.equal(after.days["2026-11-20"], undefined);
    assert.equal(after.days["2026-12-13"]["lumo-max"], 3);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the 80% warning fires exactly once per model per day", () => {
  const dir = tmp();
  try {
    const logs = [];
    const q = createQuota({ dir, now: () => NOW, log: (m) => logs.push(m), limit: 100, reserveLimit: 50 });
    for (let i = 0; i < 45; i++) q.charge("lumo-max");
    const warns = logs.filter((l) => l.includes("reserve limit approaching"));
    assert.equal(warns.length, 1);
    assert.match(warns[0], /quota lumo-max 40\/50 \(80%\)/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("exhaustion gate: setExhausted sticks until the day rolls over", () => {
  const dir = tmp();
  try {
    let t = NOW;
    const q = createQuota({ dir, now: () => t, log: () => {} });
    assert.equal(q.isExhausted("lumo-max"), false);
    q.setExhausted("lumo-max");
    assert.equal(q.isExhausted("lumo-max"), true);
    t = new Date(2026, 11, 14, 0, 0, 1); // next day
    assert.equal(q.isExhausted("lumo-max"), false, "day rollover clears exhaustion");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("corrupt state file starts fresh with one log line, never crashes", () => {
  const dir = tmp();
  try {
    writeFileSync(join(dir, "quota.json"), "{not json!!");
    const logs = [];
    const q = createQuota({ dir, now: () => NOW, log: (m) => logs.push(m) });
    assert.equal(q.snapshot().day, "2026-12-13");
    assert.deepEqual(Object.keys(q.snapshot().models), []);
    assert.equal(logs.filter((l) => l.includes("unreadable")).length, 1);
    q.charge("lumo-max"); // and the fresh state persists over the corrupt file
    assert.equal(JSON.parse(readFileSync(join(dir, "quota.json"), "utf8")).days["2026-12-13"]["lumo-max"], 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("clearExhausted drops only the exhausted flags (used counts stay)", () => {
  const dir = tmp();
  try {
    const q = createQuota({ dir, now: () => NOW, log: () => {} });
    q.charge("lumo-max");
    q.setExhausted("lumo-max");
    q.clearExhausted();
    assert.equal(q.isExhausted("lumo-max"), false);
    assert.equal(q.snapshot().models["lumo-max"].used, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("snapshot reports used/remaining/exhausted and the next local midnight", () => {
  const dir = tmp();
  try {
    const q = createQuota({ dir, now: () => NOW, log: () => {}, limit: 1000, reserveLimit: 500 });
    q.charge("lumo-lite");
    q.setExhausted("lumo-max");
    const s = q.snapshot();
    assert.equal(s.limit, 1000);
    assert.equal(s.reserveLimit, 500);
    assert.equal(s.day, "2026-12-13");
    assert.equal(s.resetAt, nextMidnightISO(NOW));
    assert.deepEqual(s.models["lumo-lite"], { used: 1, remaining: 499, exhausted: false, wire: false });
    assert.deepEqual(s.models["lumo-max"], { used: 0, remaining: 500, exhausted: true, wire: false });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("default reserve is 500: the gate trips at the 500th charge, warn at 400", () => {
  const dir = tmp();
  try {
    const logs = [];
    const q = createQuota({ dir, now: () => NOW, log: (m) => logs.push(m) });
    for (let i = 0; i < 499; i++) q.charge("lumo-lite");
    assert.equal(q.isExhausted("lumo-lite"), false, "499 is under the reserve");
    q.charge("lumo-lite");
    assert.equal(q.isExhausted("lumo-lite"), true, "the 500th charge trips the gate");
    assert.ok(!logs.some((l) => l.includes("800/500")), "warn fired at 400, not 800");
    assert.ok(logs.some((l) => l.includes("quota lumo-lite 400/500 (80%)")), "80% of reserve 500");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("LUMO_RESERVE_LIMIT overrides the gate independently of LUMO_DAILY_LIMIT", () => {
  const dir = tmp();
  try {
    const q = createQuota({ dir, now: () => NOW, log: () => {}, limit: 2000, reserveLimit: 250 });
    for (let i = 0; i < 249; i++) q.charge("lumo-lite");
    assert.equal(q.isExhausted("lumo-lite"), false);
    q.charge("lumo-lite");
    assert.equal(q.isExhausted("lumo-lite"), true);
    const s = q.snapshot();
    assert.equal(s.limit, 2000, "server limit unchanged");
    assert.equal(s.reserveLimit, 250);
    assert.equal(s.models["lumo-lite"].remaining, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("localDay pads and nextMidnightISO is midnight", () => {
  assert.equal(localDay(new Date(2026, 0, 2)), "2026-01-02");
  const d = new Date(nextMidnightISO(new Date(2026, 11, 13, 23, 59)));
  assert.equal(d.getHours(), 0);
  assert.equal(localDay(d), "2026-12-14");
});
