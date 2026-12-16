// Standing orders + destructive tier tests.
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

test("standing orders: record and read back", () => {
  const env = tmpEnv();
  recordStandingOrder("test repos under orca/ may be deleted freely", null, env);
  recordStandingOrder("never touch the .ssh folder", null, env);
  const orders = readStandingOrders(env);
  assert.equal(orders.length, 2);
  assert.equal(orders[0].text, "never touch the .ssh folder"); // newest first
  assert.ok(ordersDigest(env).includes("test repos"));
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

test("gate: destructive command force path requires and logs the override", async () => {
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
  assert.equal(res.allowed, true);
  assert.equal(res.forced, true);
});

test("gate: orders-file tampering command refused before approver runs", async () => {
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
