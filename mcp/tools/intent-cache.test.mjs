// Intent cache tests: set-semantics, session scoping, claims labeling.
// CARD KILL SWITCH: tests must NEVER spawn a real corner card.
process.env.LUMO_GATE_NATIVE_ASK = '0';

import { test } from "node:test";
import assert from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recordIntentSummary, readIntentSummary, intentDigest } from "./intent-cache.mjs";

function tmpEnv() {
  const dir = mkdtempSync(join(tmpdir(), "lumo-intent-"));
  process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
  return { CLAUDE_LUMO_STATE_DIR: dir };
}

test("set semantics: refreshing replaces the stale summary, bumps the turn seq", () => {
  const env = tmpEnv();
  recordIntentSummary("user wants the repo cleaned up", null, env);
  recordIntentSummary("user now wants tests passing", null, env);
  const c = readIntentSummary(env);
  assert.equal(c.summary, "user now wants tests passing");
  assert.equal(c.seq, 2, "turn counter increments");
  assert.ok(c.iso, "timestamp stamped");
});

test("no summary recorded reads as empty claims", () => {
  const env = tmpEnv();
  assert.equal(readIntentSummary(env), null);
  assert.ok(intentDigest(env).includes("not summarized"));
});

test("stores are isolated per state dir", () => {
  const a = tmpEnv();
  const b = tmpEnv();
  recordIntentSummary("in store a", null, a);
  assert.equal(readIntentSummary(b), null, "store b must not see store a");
});

test("digest labels the model summary with turn and time", () => {
  const env = tmpEnv();
  recordIntentSummary("keep the harness green", null, env);
  const d = intentDigest(env);
  assert.ok(d.includes("keep the harness green"));
  assert.ok(d.includes("turn 1"), "turn labeled");
});

test("stores are separate from standing orders: different keyspaces, no bleed", async () => {
  const { recordStandingOrder, readStandingOrders } = await import("./standing-orders.mjs");
  const env = tmpEnv();
  recordStandingOrder("verbatim rule", null, env);
  recordIntentSummary("model claims the user wants cleanup", null, env);
  const orders = readStandingOrders(env);
  const intent = readIntentSummary(env);
  assert.equal(orders.length, 1);
  assert.equal(orders[0].text, "verbatim rule", "standing orders untouched by intent writes");
  assert.equal(intent.summary.includes("verbatim rule"), false, "intent cache untouched by order writes");
});
