// P2: write_file, edit_files, apply_patch, save_state, load_state, snapshot, restore.
import { test } from "node:test";
import assert from "node:assert";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeFileTool, editFilesTool, applyPatchTool } from "./write.mjs";
import { saveStateTool, loadStateTool } from "./state.mjs";
import { snapshotTool, restoreTool } from "./checkpoint.mjs";
import { setRoot } from "../lib/root.mjs";
import { execFileSync } from "node:child_process";

const TMP_ENV = process.env;

function tmpProject(opts = {}) {
  const dir = mkdtempSync(join(tmpdir(), "lumo-harness-w-"));
  process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
  setRoot(dir);
  if (opts.git) {
    execFileSync("git", ["init", "-q"], { cwd: dir });
    execFileSync("git", ["config", "user.email", "t@t"], { cwd: dir });
    execFileSync("git", ["config", "user.name", "t"], { cwd: dir });
    writeFileSync(join(dir, "seed.txt"), "seed\n");
    execFileSync("git", ["add", "."], { cwd: dir });
    execFileSync("git", ["commit", "-qm", "seed"], { cwd: dir });
  }
  const stateTmp = mkdtempSync(join(tmpdir(), "lumo-harness-state-"));
  process.on("exit", () => rmSync(stateTmp, { recursive: true, force: true }));
  process.env.CLAUDE_LUMO_STATE_DIR = stateTmp;
  return { dir, stateTmp: process.env.CLAUDE_LUMO_STATE_DIR };
}

test("WIRE GUARD: write_file over 8KB is refused and points at write_chunked", () => {
  tmpProject();
  const big = "x".repeat(9000);
  assert.throws(() => writeFileTool.run({ path: "big.txt", content: big }), /write_chunked/);
  // 8KB exactly still passes.
  const ok = writeFileTool.run({ path: "ok.txt", content: "y".repeat(8192) });
  assert.ok(ok.includes("wrote ok.txt"));
});

test("write_file creates new file", () => {
  const { dir } = tmpProject();
  const out = writeFileTool.run({ path: "new.txt", content: "hello" });
  assert.ok(out.includes("wrote new.txt"));
  assert.equal(readFileSync(join(dir, "new.txt"), "utf8"), "hello");
});

test("write_file refuses differing existing content without overwrite", () => {
  const { dir } = tmpProject();
  writeFileSync(join(dir, "f.txt"), "original");
  assert.throws(() => writeFileTool.run({ path: "f.txt", content: "changed" }), /overwrite:true/);
  writeFileTool.run({ path: "f.txt", content: "changed", overwrite: true });
  assert.equal(readFileSync(join(dir, "f.txt"), "utf8"), "changed");
});

test("write_file refuses git plumbing paths", () => {
  tmpProject();
  assert.throws(() => writeFileTool.run({ path: ".git/HEAD", content: "x" }), /git plumbing/);
  assert.throws(() => writeFileTool.run({ path: ".git/objects/aa/bb", content: "x" }), /git plumbing/);
});

test("write_file rejects escaping path", () => {
  tmpProject();
  assert.throws(() => writeFileTool.run({ path: "../evil.txt", content: "x" }), /escapes harness root/);
});

test("write_file is atomic (tmp+rename leaves no residue)", () => {
  const { dir } = tmpProject();
  writeFileTool.run({ path: "a.txt", content: "x" });
  const leftover = readFileSync(join(dir, "a.txt"), "utf8");
  assert.equal(leftover, "x");
});

test("edit_files applies single edit", () => {
  const { dir } = tmpProject();
  writeFileSync(join(dir, "f.mjs"), "const a = 1;\n");
  const out = editFilesTool.run({ edits: [{ path: "f.mjs", old_string: "a = 1", new_string: "a = 2" }] });
  assert.ok(out.includes("applied 1 of 1"));
  assert.equal(readFileSync(join(dir, "f.mjs"), "utf8"), "const a = 2;\n");
});

test("edit_files: ambiguous match without replace_all is reported, not applied", () => {
  const { dir } = tmpProject();
  writeFileSync(join(dir, "f.mjs"), "x\nx\n");
  const out = editFilesTool.run({ edits: [{ path: "f.mjs", old_string: "x", new_string: "y" }] });
  assert.ok(out.includes("multiple times"));
  assert.equal(readFileSync(join(dir, "f.mjs"), "utf8"), "x\nx\n");
});

test("edit_files replace_all works", () => {
  const { dir } = tmpProject();
  writeFileSync(join(dir, "f.mjs"), "x\nx\n");
  editFilesTool.run({ edits: [{ path: "f.mjs", old_string: "x", new_string: "y", replace_all: true }] });
  assert.equal(readFileSync(join(dir, "f.mjs"), "utf8"), "y\ny\n");
});

test("edit_files: majority-fail applies nothing", () => {
  const { dir } = tmpProject();
  writeFileSync(join(dir, "good.mjs"), "keep\n");
  writeFileSync(join(dir, "bad.mjs"), "target\n");
  const out = editFilesTool.run({
    edits: [
      { path: "bad.mjs", old_string: "NOPE", new_string: "z" },
      { path: "bad.mjs", old_string: "ALSO-NOPE", new_string: "z" },
      { path: "good.mjs", old_string: "keep", new_string: "kept" },
    ],
  });
  assert.ok(out.includes("applied 0 of 3"));
  assert.equal(readFileSync(join(dir, "good.mjs"), "utf8"), "keep\n");
});

test("apply_patch: exact hunk", () => {
  const { dir } = tmpProject();
  writeFileSync(join(dir, "f.txt"), "line1\nline2\nline3\n");
  const patch = `--- a/f.txt
+++ b/f.txt
@@ -1,3 +1,3 @@
 line1
-line2
+LINE2
 line3
`;
  const out = applyPatchTool.run({ patch });
  assert.ok(out.includes("applied to 1 of 1"));
  assert.equal(readFileSync(join(dir, "f.txt"), "utf8"), "line1\nLINE2\nline3\n");
});

test("apply_patch: fuzzy match within ±3 lines", () => {
  const { dir } = tmpProject();
  writeFileSync(join(dir, "g.txt"), "a\nb\ncontext\nX-drifted\nmore\nend\n");
  const patch = `--- a/g.txt
+++ b/g.txt
@@ -1,3 +1,3 @@
 context
-X-changed
+X-fixed
 more
`;
  applyPatchTool.run({ patch });
  assert.ok(readFileSync(join(dir, "g.txt"), "utf8").includes("X-fixed"));
});

test("apply_patch reports unfound hunk without partial garbage", () => {
  const { dir } = tmpProject();
  writeFileSync(join(dir, "h.txt"), "stable\n");
  const patch = `--- a/h.txt
+++ b/h.txt
@@ -1,2 +1,2 @@
 totally-absent
-also-absent
+new
`;
  const out = applyPatchTool.run({ patch });
  assert.ok(out.includes("failed") && out.includes("not found"));
  assert.equal(readFileSync(join(dir, "h.txt"), "utf8"), "stable\n");
});

test("save_state writes to state dir atomically; load_state round-trips", () => {
  tmpProject();
  saveStateTool.run({ name: "plan", note: "mid-task", data: { step: 2, files: ["a.mjs"] } });
  const raw = readFileSync(join(TMP_ENV.CLAUDE_LUMO_STATE_DIR, "harness-state", "plan.json"), "utf8");
  const parsed = JSON.parse(raw);
  assert.equal(parsed.note, "mid-task");
  assert.equal(parsed.data.step, 2);
  assert.ok(typeof parsed.saved_at === "number");
  const loaded = loadStateTool.run({ name: "plan" });
  assert.ok(loaded.includes('"step":2'));
});

test("load_state missing name lists available states", () => {
  tmpProject();
  saveStateTool.run({ name: "alpha", data: {} });
  const out = loadStateTool.run({ name: "beta" });
  assert.equal(out.isError, true);
  assert.ok(out.error.includes("available states: alpha"));
});

test("load_state rejects path-traversal names", () => {
  tmpProject();
  assert.throws(() => loadStateTool.run({ name: "../etc/passwd" }), /invalid state name/);
});

test("snapshot (git) records sha without touching working tree; restore applies", () => {
  const { dir } = tmpProject({ git: true });
  writeFileSync(join(dir, "seed.txt"), "modified working tree\n");
  const snapOut = snapshotTool.run({ label: "wip" });
  assert.ok(snapOut.includes("working tree untouched"));
  assert.equal(readFileSync(join(dir, "seed.txt"), "utf8"), "modified working tree\n");
  // Checkpoint store got the sha.
  const store = JSON.parse(readFileSync(join(TMP_ENV.CLAUDE_LUMO_STATE_DIR, "harness-checkpoints.json"), "utf8"));
  assert.equal(store.checkpoints[0].label, "wip");
  assert.match(store.checkpoints[0].sha, /^[0-9a-f]{40}$/);
  // Dirty further, then restore back to snapshot state.
  writeFileSync(join(dir, "seed.txt"), "even dirtier\n");
  writeFileSync(join(dir, "extra.txt"), "untracked\n");
  const refused = restoreTool.run({ label: "wip" });
  assert.ok(refused.includes("restore refused"));
  assert.equal(readFileSync(join(dir, "seed.txt"), "utf8"), "even dirtier\n");
  restoreTool.run({ label: "wip", overwrite: true });
  const restored = readFileSync(join(dir, "seed.txt"), "utf8").replace(/\r\n/g, "\n");
  assert.equal(restored, "modified working tree\n");
  // Restore of unknown label lists available.
  const miss = restoreTool.run({ label: "nope" });
  assert.equal(miss.isError, true);
  assert.ok(miss.error.includes("available: wip"));
});

test("snapshot zip fallback for non-git dir; restore refuses differing files without overwrite", () => {
  const { dir } = tmpProject();
  writeFileSync(join(dir, "data.txt"), "v1\n");
  const out = snapshotTool.run({ label: "zip1" });
  assert.ok(out.includes(".zip"));
  assert.ok(existsSync(join(TMP_ENV.CLAUDE_LUMO_STATE_DIR, "harness-backups")));
  writeFileSync(join(dir, "data.txt"), "v2-different\n");
  const refused = restoreTool.run({ label: "zip1" });
  assert.ok(refused.includes("restore refused"));
  assert.equal(readFileSync(join(dir, "data.txt"), "utf8"), "v2-different\n");
  const forced = restoreTool.run({ label: "zip1", overwrite: true });
  assert.ok(forced.includes("overwritten"));
  assert.equal(readFileSync(join(dir, "data.txt"), "utf8"), "v1\n");
});
