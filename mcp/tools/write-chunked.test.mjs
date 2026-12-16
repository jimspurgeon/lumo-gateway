// write_chunked tests: protocol, checksum verification, corruption rejection.
import { test } from "node:test";
import assert from "node:assert";
import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeChunkedTool } from "./write-chunked.mjs";
import { setRoot } from "../lib/root.mjs";

function tmpProject() {
  const dir = mkdtempSync(join(tmpdir(), "lumo-chunked-"));
  process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
  setRoot(dir);
  const stateTmp = mkdtempSync(join(tmpdir(), "lumo-chunked-state-"));
  process.on("exit", () => rmSync(stateTmp, { recursive: true, force: true }));
  process.env.CLAUDE_LUMO_STATE_DIR = stateTmp;
  return dir;
}

function sha(s) {
  return createHash("sha256").update(s, "utf8").digest("hex");
}

function beginOut(out) {
  return out.match(/id=([^;]+)/)?.[1];
}

test("full begin/chunk/end round trip writes checksum-verified file", () => {
  const dir = tmpProject();
  const content = "x".repeat(20000); // 20KB -> needs 2 chunks
  const b = writeChunkedTool.run({ mode: "begin", path: "big.txt", total_bytes: 20000, sha256: sha(content) });
  const id = beginOut(b);
  const mid = Math.ceil(20000 / 2);
  writeChunkedTool.run({ mode: "chunk", id, seq: 0, data: content.slice(0, mid) });
  writeChunkedTool.run({ mode: "chunk", id, seq: 1, data: content.slice(mid) });
  const out = writeChunkedTool.run({ mode: "end", id });
  assert.ok(out.includes("checksum verified"));
  assert.equal(readFileSync(join(dir, "big.txt"), "utf8").length, 20000);
});

test("dropped final chunk (wire truncation) is caught and file NOT written", () => {
  const dir = tmpProject();
  const content = "y".repeat(10000);
  const b = writeChunkedTool.run({ mode: "begin", path: "victim.txt", total_bytes: 10000, sha256: sha(content) });
  const id = beginOut(b);
  // Simulate the wire eating the tail: send only half.
  writeChunkedTool.run({ mode: "chunk", id, seq: 0, data: content.slice(0, 5000) });
  assert.throws(() => writeChunkedTool.run({ mode: "end", id }), /wire corruption/);
  assert.ok(!existsSync(join(dir, "victim.txt")), "no file landed");
});

test("corrupted chunk (mangled content) fails sha check and file NOT written", () => {
  const dir = tmpProject();
  const content = "z".repeat(20000);
  const b = writeChunkedTool.run({ mode: "begin", path: "mangled.txt", total_bytes: 20000, sha256: sha(content) });
  const id = beginOut(b);
  writeChunkedTool.run({ mode: "chunk", id, seq: 0, data: content.slice(0, 10000) });
  // The wire flips bytes in flight: send plausible-looking garbage.
  writeChunkedTool.run({ mode: "chunk", id, seq: 1, data: "CORRUPTED".repeat(1250) });
  assert.throws(() => writeChunkedTool.run({ mode: "end", id }), /wire corruption/);
  assert.ok(!existsSync(join(dir, "mangled.txt")), "no file landed");
});

test("out-of-order chunks are rejected", () => {
  const dir = tmpProject();
  const content = "a".repeat(10);
  const b = writeChunkedTool.run({ mode: "begin", path: "ord.txt", total_bytes: 10, sha256: sha(content) });
  const id = beginOut(b);
  assert.throws(() => writeChunkedTool.run({ mode: "chunk", id, seq: 1, data: content }), /out of order/); // skipping seq 0 rejected
  writeChunkedTool.run({ mode: "chunk", id, seq: 0, data: content }); // correct seq accepted
  assert.throws(() => writeChunkedTool.run({ mode: "chunk", id, seq: 2, data: content }), /out of order/); // future skip rejected
});

test("unknown session id is rejected", () => {
  tmpProject();
  assert.throws(() => writeChunkedTool.run({ mode: "chunk", id: "ghost", seq: 0, data: "x" }), /unknown session/);
});

test("begin validates sha and byte count args", () => {
  tmpProject();
  assert.throws(() => writeChunkedTool.run({ mode: "begin", path: "x.txt", total_bytes: 5 }), /sha256/);
  assert.throws(() => writeChunkedTool.run({ mode: "begin", path: "x.txt", sha256: "nothex" }), /total_bytes|sha256/);
});
