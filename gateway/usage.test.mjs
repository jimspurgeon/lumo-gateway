// Run: node --test gateway/usage.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  RATE_CARD, costOfUsage, analyzeResets, recordWeb, recordApi, setAnchor,
  readWebStore, readApiStore, writeStore, renderReadout,
} from "./usage.mjs";
import { createQuota, localDay } from "./quota.mjs";

const tmp = () => mkdtempSync(join(tmpdir(), "usage-test-"));

// ---- reset detector --------------------------------------------------------

// Cliff: same local HH:MM on 4 consecutive days ⇒ "reset ~HH:MM (observed 4)".
test("analyzeResets: cliff events at the same time of day cluster (epoch gaps ~24h)", () => {
  const obs = [];
  // Dec 9..12 at 19:00 local; used drops at 19:00 each day (well, day N's charge runs
  // up, next day's first observation is post-reset).
  let used = 0;
  for (let d = 9; d <= 12; d++) {
    for (let h = 10; h < 19; h++) {
      used += 3;
      obs.push({ t: new Date(2026, 11, d, h).getTime(), model: "lumo-lite", used, remaining: 500 - used });
    }
    obs.push({ t: new Date(2026, 11, d, 19, 0).getTime(), model: "lumo-lite", used: 1, remaining: 499 });
    used = 1;
  }
  const r = analyzeResets(obs);
  assert.equal(r["lumo-lite"].kind, "cliff");
  assert.match(r["lumo-lite"].text, /^reset ~19:00 \(observed 4\)$/);
});

test("analyzeResets: 2 events ⇒ learning", () => {
  const obs = [
    { t: new Date(2026, 11, 10, 8).getTime(), model: "lumo-max", used: 40, remaining: 460 },
    { t: new Date(2026, 11, 10, 19).getTime(), model: "lumo-max", used: 1, remaining: 499 },
    { t: new Date(2026, 11, 11, 8).getTime(), model: "lumo-max", used: 30, remaining: 470 },
    { t: new Date(2026, 11, 11, 19).getTime(), model: "lumo-max", used: 2, remaining: 498 },
  ];
  assert.equal(analyzeResets(obs)["lumo-max"].text, "reset unknown (learning)");
});

test("analyzeResets: drops at scattered times, no cluster ⇒ rolling window", () => {
  // Three drops at times far apart in the day, all within one day (so epoch gaps
  // also fail to cluster, but so do times-of-day).
  const obs = [];
  let used = 100;
  for (const [h, m] of [[3, 0], [11, 30], [20, 15]]) {
    obs.push({ t: new Date(2026, 11, 10, h, m).getTime(), model: "lumo-lite", used, remaining: 500 - used });
    obs.push({ t: new Date(2026, 11, 10, h, m + 5).getTime(), model: "lumo-lite", used: used - 40, remaining: 500 - used + 40 });
    used = used - 40;
  }
  const r = analyzeResets(obs);
  assert.equal(r["lumo-lite"].kind, "rolling");
  assert.equal(r["lumo-lite"].text, "rolling window (observed 3 recoveries)");
});

// ---- cost arithmetic -------------------------------------------------------

test("costOfUsage: lumo-lite uncached", () => {
  // 64*0.25/1e6 + 1*1.00/1e6
  assert.equal(costOfUsage("lumo-lite", { prompt_tokens: 64, completion_tokens: 1 }), 64 * 0.25 / 1e6 + 1 * 1.0 / 1e6);
});

test("costOfUsage: lumo-max cached + reasoning in completion", () => {
  // 100 uncached in * 1.50 + 900 cached * 0.30 + 200 out * 5.00, per 1M
  const c = costOfUsage("lumo-max", { prompt_tokens: 1000, completion_tokens: 200, prompt_tokens_details: { cached_tokens: 900 } });
  assert.equal(c, (100 * 1.5 + 900 * 0.3 + 200 * 5.0) / 1e6);
});

test("costOfUsage: unknown model ⇒ null (never guess)", () => {
  assert.equal(costOfUsage("lumo-ultra", { prompt_tokens: 1, completion_tokens: 1 }), null);
  assert.equal(costOfUsage("lumo-lite", {}), null);
});

// ---- web store -------------------------------------------------------------

test("recordWeb appends and prunes >14 days", () => {
  const dir = tmp();
  try {
    const now = new Date(2026, 11, 15, 12).getTime();
    for (let d = 0; d < 20; d++) recordWeb(dir, "lumo-lite", d + 1, 500 - d - 1, now - d * 24 * 3600 * 1000);
    // Pruning is per-call relative to that call's timestamp: a fresh write prunes
    // everything older than 14 days from now.
    recordWeb(dir, "lumo-lite", 99, 401, now);
    const store = readWebStore(dir);
    assert.equal(store.observations.length, 15);
    assert.deepEqual(store.wireSeen, {});
    // Insertion order: d=0 (newest of the loop) first, the fresh write last. Exactly
    // the 14 days d=0..13 survive the prune relative to `now`.
    assert.equal(store.observations[0].used, 1);
    assert.equal(store.observations.at(-1).used, 99);
    assert.equal(store.observations.filter((o) => o.used <= 14).length, 14);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("writeStore replaces atomically, no tmp residue", () => {
  const dir = tmp();
  try {
    writeStore(dir, "x.json", { a: 1 });
    writeStore(dir, "x.json", { a: 2 });
    assert.deepEqual(JSON.parse(readFileSync(join(dir, "x.json"), "utf8")), { a: 2 });
    assert.equal(existsSync(join(dir, "x.json.tmp-" + process.pid)), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("corrupt store reads as fallback", () => {
  const dir = tmp();
  try {
    writeFileSync(join(dir, "usage-web.json"), "{broken");
    assert.deepEqual(readWebStore(dir), { observations: [], wireSeen: {} });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---- quota.reconcile (wire re-anchor) --------------------------------------

test("quota.reconcile re-anchors from wire count in both directions and flags wire:true", () => {
  const dir = tmp();
  const NOW = new Date(2026, 11, 13, 12);
  try {
    const q = createQuota({ dir, now: () => NOW, log: () => {} });
    q.charge("lumo-lite");
    assert.equal(q.snapshot().models["lumo-lite"].used, 1);
    // Wire says 40 (undercount correction).
    assert.equal(q.reconcile("lumo-lite", 40), true);
    assert.equal(q.snapshot().models["lumo-lite"].used, 40);
    assert.equal(q.snapshot().models["lumo-lite"].remaining, 460);
    assert.equal(q.snapshot().models["lumo-lite"].wire, true);
    // Wire says 3 (upstream reset happened).
    assert.equal(q.reconcile("lumo-lite", 3), true);
    assert.equal(q.snapshot().models["lumo-lite"].used, 3);
    // Same value: no-op.
    assert.equal(q.reconcile("lumo-lite", 3), false);
    // Persisted across reload; wire flag resets (process-local).
    const q2 = createQuota({ dir, now: () => NOW, log: () => {} });
    assert.equal(q2.snapshot().models["lumo-lite"].used, 3);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---- api ledger ------------------------------------------------------------

test("recordApi aggregates per day and session; setAnchor scopes to month", () => {
  const dir = tmp();
  const t1 = new Date(2026, 11, 14, 10).getTime();
  const t2 = new Date(2026, 11, 15, 10).getTime();
  try {
    const c1 = recordApi(dir, { model: "lumo-lite", usage: { prompt_tokens: 1000, completion_tokens: 100 }, sessionId: "s1", now: t1 });
    const c2 = recordApi(dir, { model: "lumo-lite", usage: { prompt_tokens: 1000, completion_tokens: 100 }, sessionId: "s1", now: t2 });
    assert.equal(c1, (1000 * 0.25 + 100 * 1.0) / 1e6);
    const store = readApiStore(dir);
    const day14 = localDay(new Date(t1)), day15 = localDay(new Date(t2));
    assert.equal(store.ledgerDays[day14]["lumo-lite"].in, 1000);
    assert.equal(store.ledgerDays[day15]["lumo-lite"].costUSD, c2);
    assert.equal(store.sessions["s1"].requests, 2);
    assert.equal(Math.abs(store.sessions["s1"].costUSD - (c1 + c2)) < 1e-15, true);
    setAnchor(dir, 25, new Date(t2));
    const anchored = readApiStore(dir);
    assert.equal(anchored.anchor.usd, 25);
    assert.equal(anchored.anchor.month, "2026-12");
    // Render: balance = 25 - (c1+c2)
    const text = renderReadout({ web: { observations: [], wireSeen: {} }, api: anchored, now: new Date(t2) });
    assert.match(text, new RegExp(`balance ~\\$${(25 - c1 - c2).toFixed(2)} remaining \\(anchor \\$25\\.00`));
    assert.match(text, /no authoritative wire limit payload seen/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("anchor month mismatch renders 'anchor not set for <month>'", () => {
  const dir = tmp();
  try {
    setAnchor(dir, 25, new Date(2026, 10, 5)); // November
    const store = readApiStore(dir);
    const text = renderReadout({ web: { observations: [], wireSeen: {} }, api: store, now: new Date(2026, 11, 15) });
    assert.match(text, /anchor not set for 2026-12/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("LUMO_BALANCE_ANCHOR_USD env overrides the stored anchor", () => {
  const text = renderReadout({
    web: { observations: [], wireSeen: {} },
    api: { ledgerDays: {}, sessions: {}, anchor: { usd: 5, month: localDay(), setAt: null } },
    env: { LUMO_BALANCE_ANCHOR_USD: "25.00" },
  });
  assert.match(text, /env anchor \$25\.00/);
});

test("rate card sanity", () => {
  assert.equal(RATE_CARD["lumo-lite"].in, 0.25);
  assert.equal(RATE_CARD["lumo-max"].out, 5.0);
});
