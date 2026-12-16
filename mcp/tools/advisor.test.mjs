// P4: advisor gating by env, metrics middleware logging.
import { test } from "node:test";
import assert from "node:assert";
import { mkdtempSync, rmSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { advisePlanTool, adviseDiffTool } from "./advisor.mjs";
import { wrapMetrics } from "../metrics.mjs";

test("advisor disabled without LUMO_HARNESS_ADVISE_ON=1", async () => {
  const prev = process.env.LUMO_HARNESS_ADVISE_ON;
  delete process.env.LUMO_HARNESS_ADVISE_ON;
  const out = await advisePlanTool.run({ plan: "do things" });
  assert.equal(out.isError, true);
  assert.ok(out.error.includes("LUMO_HARNESS_ADVISE_ON=1"));
  if (prev !== undefined) process.env.LUMO_HARNESS_ADVISE_ON = prev;
});

test("advisor calls chatOnce when enabled (mocked api)", async () => {
  const prev = process.env.LUMO_HARNESS_ADVISE_ON;
  process.env.LUMO_HARNESS_ADVISE_ON = "1";
  let captured;
  const fake = async (req) => {
    captured = req;
    return { content: "no blockers", usage: { prompt_tokens: 10, completion_tokens: 2 } };
  };
  try {
    const out = await advisePlanTool.run({ plan: "step 1 then step 2" }, { apiFn: fake, env: process.env });
    assert.equal(typeof out, "string");
    assert.equal(out, "no blockers");
    assert.ok(captured, "api was called");
    assert.ok(captured.messages.some((m) => m.content.includes("step 1 then step 2")), "plan reached the prompt");
    assert.ok(captured.messages.some((m) => m.role === "system"), "system prompt present");

    const diffOut = await adviseDiffTool.run({ diff: "+ fix bug" }, { apiFn: fake, env: process.env });
    assert.equal(diffOut, "no blockers");
  } finally {
    if (prev === undefined) delete process.env.LUMO_HARNESS_ADVISE_ON;
    else process.env.LUMO_HARNESS_ADVISE_ON = prev;
  }
});

test("advisor disabled state ignores apiFn (no call attempted)", async () => {
  const prev = process.env.LUMO_HARNESS_ADVISE_ON;
  delete process.env.LUMO_HARNESS_ADVISE_ON;
  let called = false;
  const fake = async () => { called = true; return { content: "x" }; };
  try {
    const out = await advisePlanTool.run({ plan: "p" }, { apiFn: fake, env: process.env });
    assert.equal(out.isError, true);
    assert.equal(called, false);
  } finally {
    if (prev === undefined) delete process.env.LUMO_HARNESS_ADVISE_ON;
    else process.env.LUMO_HARNESS_ADVISE_ON = prev;
  }
});

test("metrics logs name/ms/bytes/ok to harness-metrics.jsonl", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lumo-metrics-"));
  process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
  const env = { CLAUDE_LUMO_STATE_DIR: dir };
  const fake = { name: "list_tree", async run() { return "x".repeat(100); } };
  const [wrapped] = wrapMetrics([fake], { env });
  await wrapped.run({});
  const line = JSON.parse(readFileSync(join(dir, "harness-metrics.jsonl"), "utf8"));
  assert.equal(line.tool, "list_tree");
  assert.equal(line.bytes, 100);
  assert.equal(line.ok, true);
  assert.ok(typeof line.ms === "number");
});

test("metrics logs failures too", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lumo-metrics-"));
  process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
  const env = { CLAUDE_LUMO_STATE_DIR: dir };
  const fake = { name: "boom", async run() { throw new Error("kaputt"); } };
  const [wrapped] = wrapMetrics([fake], { env });
  await assert.rejects(() => wrapped.run({}));
  const line = JSON.parse(readFileSync(join(dir, "harness-metrics.jsonl"), "utf8"));
  assert.equal(line.ok, false);
});
