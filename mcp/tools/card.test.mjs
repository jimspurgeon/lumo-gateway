// Card wiring tests: approveGuardedWithCard choke point, fail-closed behavior.
// All spawns are dependency-injected - no GUI ever appears during tests.
import { test } from "node:test";
import assert from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { approveGuardedWithCard } from "../dispatch.mjs";

function tmpEnv() {
  const dir = mkdtempSync(join(tmpdir(), "lumo-card-"));
  process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
  return { CLAUDE_LUMO_STATE_DIR: dir };
}

const denyApprover = async () => ({ content: JSON.stringify({ approved: false, confidence: 0.95, reason: "looks risky" }) });
const okApprover = async () => ({ content: JSON.stringify({ approved: true, confidence: 0.95, reason: "fine" }) });

const CALL = (env) => ({
  tool: "write_file",
  args: { path: "a.txt", content: "x", task_intent: "fixture" },
  action_summary: "write a.txt",
  task_intent: "fixture",
  evidence_paths: [],
  env,
});

test("allowed verdict passes through untouched (no card spawn)", async () => {
  const env = tmpEnv();
  const res = await approveGuardedWithCard(CALL(env), { apiFn: okApprover, env });
  assert.equal(res.allowed, true);
  assert.equal(res.forced, undefined);
});

test("blocked verdict without LUMO_GATE_NATIVE_ASK stays chat-escalated", async () => {
  const env = tmpEnv();
  delete env.LUMO_GATE_NATIVE_ASK;
  const res = await approveGuardedWithCard(CALL(env), { apiFn: denyApprover, env });
  assert.equal(res.allowed, false);
  assert.ok(!res.reason.includes("[human consulted via card"));
});

test("blocked verdict with card ALLOW executes with forced stamp", async () => {
  const env = Object.assign(tmpEnv(), { LUMO_GATE_NATIVE_ASK: "1" });
  // DI: inject the card answer through the nativeAsk seam. approveGuardedWithCard
  // accepts opts.askFn overriding nativeAsk (no spawn).
  const res = await approveGuardedWithCard(CALL(env), {
    apiFn: denyApprover,
    askFn: async () => "ALLOW",
    env,
  });
  assert.equal(res.allowed, true);
  assert.equal(res.forced, true);
  assert.ok(res.reason.includes("corner card"));
});

test("blocked verdict with card DENY stays blocked with card context", async () => {
  const env = Object.assign(tmpEnv(), { LUMO_GATE_NATIVE_ASK: "1" });
  const res = await approveGuardedWithCard(CALL(env), {
    apiFn: denyApprover,
    askFn: async () => "DENY",
    env,
  });
  assert.equal(res.allowed, false);
  assert.ok(res.reason.includes("[human consulted via card; explicitly denied]"));
});

test("timeout (AUTO_DENY) and spawn failure (null) both fail closed", async () => {
  const env = Object.assign(tmpEnv(), { LUMO_GATE_NATIVE_ASK: "1" });
  const timeout = await approveGuardedWithCard(CALL(env), { apiFn: denyApprover, askFn: async () => "AUTO_DENY", env });
  assert.equal(timeout.allowed, false);
  const spawnFail = await approveGuardedWithCard(CALL(env), { apiFn: denyApprover, askFn: async () => null, env });
  assert.equal(spawnFail.allowed, false);
  assert.ok(spawnFail.reason.includes("no explicit allow recorded"));
});

test("destructive-class commands reach the card with the tier named in the body", async () => {
  const env = Object.assign(tmpEnv(), { LUMO_GATE_NATIVE_ASK: "1" });
  let capturedBody;
  const res = await approveGuardedWithCard({
    tool: "run_cmd",
    args: { cmd: "rd /s /q orca/flappy", task_intent: "cleanup" },
    action_summary: "run command: rd /s /q orca/flappy",
    task_intent: "cleanup",
    evidence_paths: [],
    env,
  }, {
    apiFn: denyApprover,
    askFn: async (body) => { capturedBody = body; return "DENY"; },
    env,
  });
  assert.equal(res.allowed, false);
  assert.ok(capturedBody.includes("DESTRUCTIVE-CLASS"));
  assert.ok(capturedBody.includes("rd /s /q orca/flappy"));
  assert.ok(capturedBody.includes("STANDING ORDERS"));
});
