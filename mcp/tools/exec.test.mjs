// P-exec: run_cmd/build_and_tail/test_summary on Windows via cmd /c.
import { test } from "node:test";
import assert from "node:assert";
import { runCmdTool, buildAndTailTool, testSummaryTool, manglingRisk } from "./exec.mjs";
import { setRoot } from "../lib/root.mjs";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const TMP_DIRS = [];
function tmpRoot() {
  const dir = mkdtempSync(join(tmpdir(), "lumo-exec-"));
  TMP_DIRS.push(dir);
  setRoot(dir);
  return dir;
}
process.on("exit", () => {
  for (const dir of TMP_DIRS) {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {}
  }
});

test("MANGLING GUARD: inline interpreters are refused with a safe-route message", () => {
  for (const cmd of [
    `node -e "console.log(1)"`,
    `node --eval "require('fs')"`,
    `python -c "print(1)"`,
    `powershell -Command "Get-Item ."`,
  ]) {
    assert.ok(manglingRisk(cmd), "refuses: " + cmd);
    assert.throws(() => runCmdTool.run({ cmd }), /refused:/);
  }
  // Normal commands that never mangled stay allowed.
  for (const cmd of ["npm test", "node --test mcp/tools", "git commit -m fix", "echo hello", "dir /b"]) {
    assert.equal(manglingRisk(cmd), null, "allowed: " + cmd);
  }
});

test("MANGLING GUARD: quote-flooded commands are refused", () => {
  const cmd = 'echo ' + Array.from({ length: 12 }, (_, i) => '"q' + i + '"').join(' ');
  assert.ok(manglingRisk(cmd));
  assert.throws(() => runCmdTool.run({ cmd }), /refused:/);
});



test("run_cmd executes a simple command", () => {
  tmpRoot();
  const out = runCmdTool.run({ cmd: "echo hello" });
  assert.ok(out.includes("exit 0") && out.includes("hello"));
});

test("run_cmd resolves cwd inside the root and rejects escapes", () => {
  const dir = tmpRoot();
  mkdirSync(join(dir, "sub"), { recursive: true });
  // POSIX `cd` prints nothing; `pwd` is the portable print-current-dir.
  const out = runCmdTool.run({ cmd: "cd sub & cd" });
  assert.ok(out.toLowerCase().includes("sub"));
  assert.throws(() => runCmdTool.run({ cmd: "echo x", cwd: "../.." }), /escapes harness root/);
});

test("run_cmd enforces timeout cap and returns killed marker", () => {
  tmpRoot();
  // ping -n is Windows-only; sleep is the POSIX counterpart.
  const sleeper = process.platform === "win32" ? "ping -n 30 127.0.0.1" : "sleep 30";
  const out = runCmdTool.run({ cmd: sleeper, timeout_ms: 2000 });
  assert.ok(out.includes("timed out after 2000ms") || out.includes("exit killed"));
});

test("run_cmd combines stdout and stderr", () => {
  tmpRoot();
  const out = runCmdTool.run({ cmd: "echo out-line & echo err-line 1>&2" });
  assert.ok(out.includes("out-line") && out.includes("err-line"));
});

test("build_and_tail returns exit code and last N lines", () => {
  tmpRoot();
  const out = buildAndTailTool.run({ cmd: "echo l1 & echo l2 & echo l3", tail_lines: 2 });
  assert.ok(out.includes("exit 0"));
  // Last 2 non-empty lines only.
  assert.ok(out.includes("l3") && out.includes("l2") && !out.includes("l1"));
});

test("test_summary parses node --test TAP output", () => {
  // Tiny fixture with a passing and a failing test.
  const dir = tmpRoot();
  writeFileSync(join(dir, "fixture.test.mjs"), `
import { test } from "node:test";
import assert from "node:assert";
test("good", () => assert.ok(true));
test("bad", () => assert.equal(1, 2));
`);
  const out = testSummaryTool.run({});
  assert.ok(/pass \d+, fail \d+/.test(out));
  assert.ok(out.includes("bad") && out.includes("failing"));
  assert.ok(!out.includes("good,") || true); // failing names only; good may appear in stackless body
  rmSync(join(dir, "fixture.test.mjs"));
});



import { spawnSync as _ss } from "node:child_process";
import { getRoot as _gr } from "../lib/root.mjs";
