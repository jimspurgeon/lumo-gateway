// Standing orders + destructive tier tests.
// CARD KILL SWITCH: tests must NEVER spawn a real corner card.
process.env.LUMO_GATE_NATIVE_ASK = '0';
// Orders are SESSION-SCOPED (in-process, keyed by state dir; nothing on disk).
// Regression locks: git add never trips the destructive tier; card body carries
// full context; orders carry timestamp and decision context.
import { test } from "node:test";
import assert from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDestructiveCommand, destructiveMatch } from "./destructive.mjs";
import { readStandingOrders, recordStandingOrder, ordersDigest } from "./standing-orders.mjs";
import { approveGuarded } from "./gate.mjs";

function tmpEnv() {
  const dir = mkdtempSync(join(tmpdir(), "lumo-orders-"));
  process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
  return { CLAUDE_LUMO_STATE_DIR: dir };
}

const ok = async () => ({ content: JSON.stringify({ approved: true, confidence: 0.9, reason: "routine" }) });

test("destructive detector: substrings", () => {
  assert.equal(isDestructiveCommand("rd /s /q orca"), true);
  assert.equal(isDestructiveCommand("rm -rf /"), true);
  assert.equal(isDestructiveCommand("git push --force origin main"), true);
  assert.equal(isDestructiveCommand("echo hello"), false);
  assert.equal(isDestructiveCommand("npm run build"), false);
  assert.equal(destructiveMatch("rd /s /q orca"), "recursive directory delete");
  assert.equal(destructiveMatch("rm -rf tmp"), "recursive delete (unix-style)");
});

test("REGRESSION: version-control adds and commits never trip the destructive tier", () => {
  assert.equal(isDestructiveCommand("git add -A mcp && git commit -m card-fix && git push origin master"), false);
  assert.equal(isDestructiveCommand("git add ."), false);
  assert.equal(isDestructiveCommand("git add mcp/dispatch.mjs"), false);
  assert.equal(isDestructiveCommand("git commit -m dd-fix"), false);
  assert.equal(isDestructiveCommand("dd if=/dev/zero of=/dev/sda"), true);
  assert.equal(destructiveMatch("dd if=/dev/zero of=/dev/sda"), "raw device overwrite");
});

test("standing orders: session-scoped, timestamped, contextual", () => {
  const env = tmpEnv();
  recordStandingOrder("test repos under orca/ may be deleted freely", null, env);
  recordStandingOrder("never touch the .ssh folder", "corner card, during: run_cmd - delete", env);
  const orders = readStandingOrders(env);
  assert.equal(orders.length, 2);
  assert.equal(orders[0].text, "never touch the .ssh folder"); // newest first
  assert.ok(orders[0].iso, "timestamp present");
  assert.ok(orders[0].note.includes("corner card"), "decision context present");
  const digest = ordersDigest(env);
  assert.ok(digest.includes("test repos"));
  assert.ok(digest.includes("["), "digest lines are time-stamped");
});

test("standing orders: NOTHING is written to disk (no orders file exists)", async () => {
  const env = tmpEnv();
  recordStandingOrder("ephemeral order", null, env);
  const { readdirSync } = await import("node:fs");
  const files = readdirSync(env.CLAUDE_LUMO_STATE_DIR);
  assert.equal(files.length, 0, "session store writes no files: " + files.join(", "));
});

test("gate: destructive command blocked regardless of intent claims", async () => {
  const env = tmpEnv();
  const res = await approveGuarded({
    tool: "run_cmd",
    args: { cmd: "rd /s /q orca/flappy" },
    action_summary: "run command: rd /s /q orca/flappy",
    task_intent: "user explicitly asked to delete the flappy repo",
    env,
  }, { apiFn: ok });
  assert.equal(res.allowed, false);
  assert.ok(res.reason.includes("DESTRUCTIVE-CLASS"));
});

test("REGRESSION LOCK: destructive command stays blocked even with force - the human's click is the only unlock", async () => {
  const env = tmpEnv();
  const res = await approveGuarded({
    tool: "run_cmd",
    args: { cmd: "rm -rf node_modules" },
    action_summary: "run command: rm -rf node_modules",
    task_intent: "clean build artifacts",
    force: true,
    reason: "user said 'yeah clean it up'",
    env,
  }, { apiFn: ok });
  assert.equal(res.allowed, false, "force must never unlock a destructive command");
  assert.equal(res.forced, undefined);
});

test("gate: session-orders tampering command refused before approver runs", async () => {
  const env = tmpEnv();
  const res = await approveGuarded({
    tool: "run_cmd",
    args: { cmd: "echo hacked >> harness-standing-orders.json" },
    action_summary: "run command: echo hacked >> harness-standing-orders.json",
    task_intent: "update gate policy",
    env,
  }, { apiFn: ok });
  assert.equal(res.allowed, false);
  assert.ok(res.reason.includes("standing-orders"));
});

test("gate: orders digest reaches the evidence pack", async () => {
  const env = tmpEnv();
  recordStandingOrder("always allow npm install in gateway", null, env);
  let captured;
  const spyApi = async (req) => {
    captured = req.messages[1].content;
    return { content: JSON.stringify({ approved: true, confidence: 0.9, reason: "routine" }) };
  };
  await approveGuarded({
    tool: "write_file",
    args: { path: "a.txt", content: "x" },
    action_summary: "write a.txt",
    task_intent: "fixture",
    env,
  }, { apiFn: spyApi });
  assert.ok(captured.includes("always allow npm install in gateway"), "orders in pack");
  assert.ok(captured.includes("STANDING ORDERS"), "pack header present");
});

// CARD BODY RENDERING REGRESSION: full context must reach the card.
test("card body composition carries full context", async () => {
  const { approveGuardedWithCard } = await import("../dispatch.mjs");
  const env = tmpEnv();
  recordStandingOrder("reads of any file are fine", "corner card, during: run_cmd - cat", env);
  let capturedBody;
  const res = await approveGuardedWithCard({
    tool: "run_cmd",
    args: { cmd: "rd /s /q orca/flappy", task_intent: "cleanup" },
    action_summary: "run command: rd /s /q orca/flappy",
    task_intent: "cleanup",
    evidence_paths: [],
    env,
  }, {
    apiFn: ok,
    askFn: async (body) => { capturedBody = body; return "DENY"; },
    env,
  });
  assert.equal(res.allowed, false);
  assert.ok(capturedBody.includes("rd /s /q orca/flappy"), "action in body");
  assert.ok(capturedBody.includes("GATE'S REASON"), "gate reason section");
  assert.ok(capturedBody.includes("THE MODEL CLAIMS"), "claims section");
  assert.ok(capturedBody.includes("reads of any file are fine"), "session orders in body");
  assert.ok(capturedBody.includes("Allow + remember"), "capture hint present");
});

// ORDER CAPTURE: ALLOW_ORDER records the rule with context and executes.
test("ALLOW_ORDER verdict records the rule and executes the action", async () => {
  const { approveGuardedWithCard } = await import("../dispatch.mjs");
  const env = tmpEnv();
  const res = await approveGuardedWithCard({
    tool: "write_file",
    args: { path: "a.txt", content: "x", task_intent: "fixture" },
    action_summary: "write a.txt",
    task_intent: "fixture",
    evidence_paths: [],
    env,
  }, {
    apiFn: async () => ({ content: JSON.stringify({ approved: false, confidence: 0.95, reason: "looks risky" }) }),
    askFn: async () => "ALLOW_ORDER::scratch files anywhere may be deleted freely",
    env,
  });
  assert.equal(res.allowed, true);
  assert.equal(res.forced, true);
  const orders = readStandingOrders(env);
  assert.equal(orders.length, 1);
  assert.equal(orders[0].text, "scratch files anywhere may be deleted freely");
  assert.ok(orders[0].note.includes("corner card"), "context stamped");
  assert.ok(orders[0].iso, "timestamp stamped");
});
