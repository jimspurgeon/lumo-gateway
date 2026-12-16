// Chunked writer: safely lands large content over a wire that can drop or mangle
// large tool-call arguments. Protocol: begin (allocates staging + returns id) ->
// chunk (append, running SHA-256) -> end (verify total sha vs declared, atomic
// rename into place). A dropped final chunk or a truncated argument can NEVER
// land as a valid file: the declared checksum must match the staged bytes.
import { createHash } from "node:crypto";
import { writeFileSync, appendFileSync, readFileSync, existsSync, unlinkSync, mkdirSync, renameSync, statSync } from "node:fs";
import path from "node:path";
import { resolveInRoot, refuseGitPlumbing } from "../lib/confine.mjs";
import { stateDir } from "../../gateway/usage.mjs";

const SESSIONS = new Map();
const MAX_CHUNK = 16 * 1024;

function sha256(s) {
  return createHash("sha256").update(s, "utf8").digest("hex");
}

export const writeChunkedTool = {
  name: "write_chunked",
  description: "Chunked file write for large content (>8KB): call with mode:'begin' (path, total_bytes, sha256) to start, mode:'chunk' (id, seq, data) repeatedly (<=16KB per chunk), mode:'end' (id) to verify checksum and atomically commit. If end reports a checksum mismatch, the wire dropped data; resend with write_file instead or retry the whole sequence.",
  mutating: true,
  inputSchema: {
    type: "object",
    properties: {
      mode: { type: "string", enum: ["begin", "chunk", "end"], description: "Protocol phase" },
      path: { type: "string", description: "Target file, relative to harness root (begin only)" },
      total_bytes: { type: "number", description: "Exact UTF-8 byte length of the full content (begin only)" },
      sha256: { type: "string", description: "SHA-256 hex of the FULL content (begin only)" },
      overwrite: { type: "boolean", description: "Replace differing existing content (begin only)" },
      id: { type: "string", description: "Session id returned by begin (chunk/end only)" },
      seq: { type: "number", description: "0-based chunk index (chunk only)" },
      data: { type: "string", description: "Chunk text (chunk only)" },
      task_intent: { type: "string", description: "Why this write serves the task (gate input)" },
      force: { type: "boolean" },
      force_reason: { type: "string" },
    },
    required: ["mode"],
  },
  run(args) {
    const { mode } = args;
    if (mode === "begin") return this.begin(args);
    if (mode === "chunk") return this.chunk(args);
    if (mode === "end") return this.end(args);
    throw new Error("mode must be begin, chunk, or end");
  },
  begin({ path: p, total_bytes, sha256, overwrite }) {
    if (!p || typeof total_bytes !== "number" || !/^[0-9a-f]{64}$/.test(sha256 ?? "")) {
      throw new Error("begin requires path, total_bytes, and sha256 (64 hex chars)");
    }
    const abs = resolveInRoot(p);
    refuseGitPlumbing(abs);
    if (existsSync(abs) && !overwrite) {
      try {
        if (readFileSync(abs, "utf8").length !== total_bytes) {
          throw new Error(`target exists; re-call with overwrite:true to replace`);
        }
      } catch (err) {
        if (/overwrite/.test(err.message)) throw err;
      }
    }
    const id = "w" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
    const staging = path.join(stateDir(process.env), "harness-staging", id);
    mkdirSync(path.dirname(staging), { recursive: true });
    writeFileSync(staging, "");
    SESSIONS.set(id, { staging, abs, rel: p, total_bytes, sha256, staged: 0, hash: createHash("sha256"), lastSeq: -1 });
    return `begin ok: id=${id}; send chunks (seq 0..) then end; expect ${total_bytes} bytes matching sha256 ${sha256.slice(0, 12)}…`;
  },
  chunk({ id, seq, data }) {
    const s = SESSIONS.get(id);
    if (!s) throw new Error(`unknown session id: ${id}`);
    if (typeof seq !== "number" || seq !== s.lastSeq + 1) {
      throw new Error(`chunk out of order: expected seq ${s.lastSeq + 1}`);
    }
    if (typeof data !== "string") throw new Error("data must be a string");
    if (Buffer.byteLength(data, "utf8") > MAX_CHUNK) throw new Error(`chunk exceeds ${MAX_CHUNK} bytes; split further`);
    s.hash.update(data, "utf8");
    appendFileSync(s.staging, data, "utf8");
    s.staged += Buffer.byteLength(data, "utf8");
    s.lastSeq = seq;
    return `chunk ${seq} ok (${s.staged}/${s.total_bytes} bytes)`;
  },
  end({ id, overwrite }) {
    const s = SESSIONS.get(id);
    if (!s) throw new Error(`unknown session id: ${id}`);
    if (s.staged !== s.total_bytes || s.hash.digest("hex") !== s.sha256) {
      try { unlinkSync(s.staging); } catch {}
      SESSIONS.delete(id);
      const mismatch = s.staged !== s.total_bytes ? `byte count ${s.staged} != declared ${s.total_bytes}` : "sha256 mismatch";
      throw new Error(`wire corruption detected (${mismatch}); the file was NOT written. Retry the sequence, or fall back to write_file for small content.`);
    }
    const abs = s.abs;
    if (existsSync(abs) && !overwrite) {
      const cur = readFileSync(abs, "utf8");
      // Compare via staged file to avoid loading large strings twice.
      const stagedTxt = readFileSync(s.staging, "utf8");
      if (cur !== stagedTxt) {
        try { unlinkSync(s.staging); } catch {}
        SESSIONS.delete(id);
        throw new Error(`target exists with different content: ${s.rel}; re-call end with overwrite:true`);
      }
    }
    mkdirSync(path.dirname(abs), { recursive: true });
    renameSync(s.staging, abs);
    SESSIONS.delete(id);
    return `wrote ${s.rel} (${s.total_bytes} bytes, checksum verified)`;
  },
};

export const CHUNK_SESSIONS = SESSIONS;

// Total byte counter used by end-time sanity checks; exposed for tests.
export function stagedBytes(id) {
  return SESSIONS.get(id)?.staged;
}
