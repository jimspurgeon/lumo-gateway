// Per-conversation intent memory: several conversations coexist, each with its
// own summary and confirmed intentions; records never expire while the process
// runs; an answer is filed with the conversation that asked.
process.env.LUMO_GATE_NATIVE_ASK = '0';

import { test } from "node:test";
import assert from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  recordIntentSummary, readIntentSummary, recordIntentConfirmation,
  readIntentConfirmations, confirmedIntentDigest, conversationCount,
} from "./intent-cache.mjs";

function tmpEnv() {
  const dir = mkdtempSync(join(tmpdir(), "lumo-intent-conv-"));
  process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
  return { CLAUDE_LUMO_STATE_DIR: dir };
}

test("two conversations do not share summaries", () => {
  const env = tmpEnv();
  recordIntentSummary("fix the gate card flow", null, env);
  recordIntentSummary("organize my music library folders", null, env);
  assert.equal(conversationCount(env), 2, "each intent text starts its own conversation");
  assert.equal(readIntentSummary(env).summary, "organize my music library folders");
  // Returning to the first conversation resumes its record, not a new one.
  recordIntentSummary("fix the gate card flow", null, env);
  assert.equal(conversationCount(env), 2);
  assert.equal(readIntentSummary(env).summary, "fix the gate card flow");
});

test("confirmations stay with the conversation that asked, even if another chat speaks meanwhile", () => {
  const env = tmpEnv();
  recordIntentSummary("fix the gate card flow", null, env);
  const convA = readIntentSummary(env).id;
  // While a card for A is open, conversation B states its own intent.
  recordIntentSummary("organize my music library folders", null, env);
  recordIntentConfirmation({ summary: "fix the gate card flow", plain_action: "run the tests", answers: [], verdict: "YES" }, env, convA);
  // B's digest must not see A's confirmation.
  recordIntentSummary("organize my music library folders", null, env);
  assert.equal(readIntentConfirmations(env).length, 0, "B did not inherit A's confirmation");
  // A sees it after switching back.
  recordIntentSummary("fix the gate card flow", null, env);
  assert.equal(readIntentConfirmations(env).length, 1);
  assert.ok(confirmedIntentDigest(env).includes("run the tests"));
});

test("a stable conversation label keeps rephrased summaries in one record", () => {
  const env = tmpEnv();
  recordIntentSummary("investigate the gate popup and fix memory", null, env, "gate memory fix");
  recordIntentSummary("run the suite and push the label change", null, env, "gate memory fix");
  assert.equal(conversationCount(env), 1, "reworded summary with the same label stays one conversation");
  // A different label with unrelated wording is a separate conversation.
  recordIntentSummary("organize my music library folders", null, env, "music library");
  assert.equal(conversationCount(env), 2);
  recordIntentSummary("run the suite and push the label change", null, env, "gate memory fix");
  assert.equal(conversationCount(env), 2, "label match resumes the right record even with overlap elsewhere");
  assert.equal(readIntentSummary(env).label, "gate memory fix");
});

test("summaries drift within one conversation and keep matching it", () => {
  const env = tmpEnv();
  recordIntentSummary("fix the gate card flow", null, env);
  recordIntentSummary("fix the gate card flow", null, env);
  recordIntentSummary("fix the gate card flow and run the test suite now", null, env);
  assert.equal(conversationCount(env), 1, "refinements stay in the same conversation");
});
