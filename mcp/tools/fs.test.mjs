// P1 read tools: read_batch, list_tree, compression, path confinement.
import { test } from "node:test";
import assert from "node:assert";
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readBatchTool, listTreeTool } from "./fs.mjs";
import { compress, redact } from "../lib/compress.mjs";
import { setRoot } from "../lib/root.mjs";
import { resolveInRoot } from "../lib/confine.mjs";

function tmpProject() {
  const dir = mkdtempSync(join(tmpdir(), "lumo-harness-"));
  process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
  setRoot(dir);
  return dir;
}

test("compress passes through small text", () => {
  tmpProject();
  assert.equal(compress("hello"), "hello");
});

test("compress truncates with hint line", () => {
  tmpProject();
  const big = "x".repeat(30000);
  const out = compress(big, { maxBytes: 1024 });
  assert.ok(out.includes("[truncated 28976 of 30000 bytes"));
});

test("compress truncates without splitting multibyte chars", () => {
  tmpProject();
  const out = compress("é".repeat(9000), { maxBytes: 10 });
  assert.ok(Buffer.from(out.split("\n")[0], "utf8").length <= 10);
});

test("redaction: bearer header", () => {
  assert.ok(redact("Authorization: Bearer sk-abc123.def456").includes("Authorization: [REDACTED]"));
});

test("redaction: JSON api_key pair", () => {
  const out = redact('{"api_key": "secret-value-here", "other": 1}');
  assert.ok(out.includes("[REDACTED]"));
  assert.ok(!out.includes("secret-value-here"));
});

test("redaction: dotenv TOKEN= line", () => {
  const out = redact("TOKEN=ghp_supersecret\nOTHER=plain");
  assert.ok(!out.includes("ghp_supersecret"));
  assert.ok(out.includes("OTHER=plain"));
});

test("redaction false positive: prose word 'token'", () => {
  assert.equal(redact("the token belongs to the jwt spec"), "the token belongs to the jwt spec");
});

test("relativize: absolute root paths become root-relative", () => {
  const dir = tmpProject();
  const out = compress(`see ${join(dir, "src", "a.mjs")} for details`);
  assert.ok(out.includes("src/a.mjs".replaceAll("/", "\\")) || out.includes("src/a.mjs"));
  assert.ok(!out.includes(dir));
});

test("read_batch returns fenced sections and byte trailer", () => {
  const dir = tmpProject();
  writeFileSync(join(dir, "a.txt"), "alpha");
  writeFileSync(join(dir, "b.txt"), "beta");
  const out = readBatchTool.run({ paths: ["a.txt", "b.txt"] });
  assert.ok(out.includes("### a.txt") && out.includes("alpha"));
  assert.ok(out.includes("### b.txt") && out.includes("beta"));
  assert.ok(out.match(/\[read_batch: 2 files, 9 bytes read\]/));
});

test("read_batch respects per-file cap", () => {
  const dir = tmpProject();
  writeFileSync(join(dir, "big.txt"), "y".repeat(5000));
  const out = readBatchTool.run({ paths: ["big.txt"], max_bytes_per_file: 100 });
  assert.ok(out.length < 1000);
});

test("read_batch reports unreadable files without aborting", () => {
  tmpProject();
  const out = readBatchTool.run({ paths: ["missing.txt", "also-missing.txt"] });
  assert.ok(out.includes("[read error:"));
  assert.ok(out.includes("also-missing.txt"));
});

test("read_batch rejects escaping paths", () => {
  tmpProject();
  assert.throws(() => readBatchTool.run({ paths: ["../outside.txt"] }), /escapes harness root/);
  assert.throws(() => readBatchTool.run({ paths: ["C:\\Windows\\win.ini"] }), /escapes harness root/);
});

test("symlink escape refused", () => {
  const dir = tmpProject();
  const outside = mkdtempSync(join(tmpdir(), "lumo-outside-"));
  writeFileSync(join(outside, "secret.txt"), "leak");
  try {
    symlinkSync(join(outside, "secret.txt"), join(dir, "innocent.txt"), "file");
    assert.throws(() => readBatchTool.run({ paths: ["innocent.txt"] }), /escapes harness root via symlink/);
  } finally {
    rmSync(outside, { recursive: true, force: true });
  }
});

test("list_tree shows sorted tree with count line", () => {
  const dir = tmpProject();
  mkdirSync(join(dir, "lib"));
  writeFileSync(join(dir, "top.mjs"), "x");
  writeFileSync(join(dir, "lib", "inner.mjs"), "x");
  const out = listTreeTool.run({});
  assert.ok(out.includes("top.mjs"));
  assert.ok(out.includes("inner.mjs"));
  assert.ok(out.includes("lib/"));
  assert.ok(out.includes("[3 entries shown of 3 total]"));
});

test("list_tree glob filter", () => {
  const dir = tmpProject();
  writeFileSync(join(dir, "a.mjs"), "x");
  writeFileSync(join(dir, "b.txt"), "x");
  const out = listTreeTool.run({ glob: "*.mjs" });
  assert.ok(out.includes("a.mjs"));
  assert.ok(!out.includes("b.txt"));
});

test("list_tree caps depth", () => {
  const dir = tmpProject();
  mkdirSync(join(dir, "a", "b", "c"), { recursive: true });
  writeFileSync(join(dir, "a", "b", "c", "deep.txt"), "x");
  const out = listTreeTool.run({ depth: 1 });
  assert.ok(!out.includes("deep.txt"));
});

test("resolveInRoot normalizes but confines", () => {
  const dir = tmpProject();
  assert.equal(resolveInRoot("./a/b/../c.txt"), join(dir, "a", "c.txt"));
  assert.throws(() => resolveInRoot(".."));
});
