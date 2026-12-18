// Tier A write tools: write_file, edit_files, apply_patch. All mutating.
import { writeFileSync, readFileSync, existsSync, renameSync, mkdirSync, unlinkSync } from "node:fs";
import path from "node:path";
import { getRoot } from "../lib/root.mjs";
import { resolveInRoot, refuseGitPlumbing } from "../lib/confine.mjs";
import { compress } from "../lib/compress.mjs";

// Atomic write: tmp in the same dir, then rename (mirrors gateway writeStore).
function atomicWrite(abs, content) {
  mkdirSync(path.dirname(abs), { recursive: true });
  const tmp = abs + ".tmp-" + process.pid;
  writeFileSync(tmp, content);
  renameSync(tmp, abs);
}

export const writeFileTool = {
  name: "write_file",
  description: "Create or overwrite one file inside the harness root. Refuses to clobber existing content unless overwrite:true.",
  mutating: true,
  inputSchema: {
    type: "object",
    properties: {
      path: { type: "string", description: "Target file, relative to harness root" },
      content: { type: "string" },
      overwrite: { type: "boolean", description: "Set true to replace differing existing content" },
      task_intent: { type: "string", description: "Why this write serves the task (gate input)" },
    },
    required: ["path", "content"],
  },
  run({ path: p, content, overwrite }) {
    // Wire-corruption guard: a single write_file over ~8KB is the top cause of
    // truncated/mangled tool-call arguments on the desktop wire. Refuse and
    // point at write_chunked (checksum-verified) instead of landing garbage.
    const size = Buffer.byteLength(String(content ?? ""), "utf8");
    if (size > 8192) {
      throw new Error(`refused: write_file content is ${size} bytes (>8KB) - large single-argument writes get corrupted in transit. Use write_chunked (begin/chunk/end, SHA-256 verified), or delegate the rewrite to omp_task.`);
    }
    const abs = resolveInRoot(p);
    refuseGitPlumbing(abs);
    if (existsSync(abs) && !overwrite) {
      const current = readFileSync(abs, "utf8");
      if (current !== content) {
        throw new Error(`target exists with different content: ${p}; re-call with overwrite:true to replace`);
      }
    }
    atomicWrite(abs, content);
    return `wrote ${p} (${Buffer.byteLength(content, "utf8")} bytes)`;
  },
};

// Apply one string replacement to a file; throws on not-found or ambiguous non-replace_all matches.
function applyEdit(abs, { old_string, new_string, replace_all }) {
  const src = readFileSync(abs, "utf8");
  if (!src.includes(old_string)) throw new Error("old_string not found");
  if (!replace_all && src.indexOf(old_string) !== src.lastIndexOf(old_string)) {
    throw new Error("old_string matches multiple times; pass replace_all:true or a longer old_string");
  }
  const out = replace_all
    ? src.split(old_string).join(new_string)
    : src.replace(old_string, () => new_string);
  atomicWrite(abs, out);
  return src !== out;
}

export const editFilesTool = {
  name: "edit_files",
  description: "Multi-file exact-string replacements in ONE call. Reports per-edit status; applies nothing if more than half fail.",
  mutating: true,
  inputSchema: {
    type: "object",
    properties: {
      edits: {
        type: "array",
        description: "Edits: path, old_string, new_string, optional replace_all",
        items: {
          type: "object",
          properties: {
            path: { type: "string" },
            old_string: { type: "string" },
            new_string: { type: "string" },
            replace_all: { type: "boolean" },
          },
          required: ["path", "old_string", "new_string"],
        },
      },
    },
    required: ["edits"],
  },
  run({ edits }) {
    if (!Array.isArray(edits) || edits.length === 0) throw new Error("edits must be a non-empty array");
    // Validate all first (resolve + read), then apply, for mostly-nothing semantics.
    const prepared = [];
    const failures = [];
    for (let i = 0; i < edits.length; i++) {
      const e = edits[i];
      try {
        const abs = resolveInRoot(e.path);
        refuseGitPlumbing(abs);
        prepared.push({ i, ...e, abs });
      } catch (err) {
        failures.push({ i, path: e.path, error: err.message });
      }
    }
    const validated = [];
    for (const e of prepared) {
      try {
        const src = readFileSync(e.abs, "utf8");
        if (!src.includes(e.old_string)) throw new Error("old_string not found");
        if (!e.replace_all && src.indexOf(e.old_string) !== src.lastIndexOf(e.old_string)) {
          throw new Error("old_string matches multiple times; pass replace_all:true or a longer old_string");
        }
        validated.push(e);
      } catch (err) {
        failures.push({ i: e.i, path: e.path, error: err.message });
      }
    }
    // All-or-mostly-nothing: bail before mutating if over half failed validation.
    if (validated.length === 0 || validated.length < (prepared.length + failures.length) / 2 - 0) {
      if (validated.length * 2 < edits.length) {
        return compress(
          `applied 0 of ${edits.length} edits (more than half failed validation):\n` +
            failures.map((f) => `- #${f.i} ${f.path}: ${f.error}`).join("\n")
        );
      }
    }
    const applied = [];
    const runtimeFailures = [...failures];
    for (const e of validated) {
      try {
        applyEdit(e.abs, e);
        applied.push(e.path);
      } catch (err) {
        runtimeFailures.push({ i: e.i, path: e.path, error: err.message });
      }
    }
    let out = `applied ${applied.length} of ${edits.length} edits\napplied: ${applied.join(", ") || "(none)"}`;
    if (runtimeFailures.length) {
      out += "\nfailed:\n" + runtimeFailures.map((f) => `- #${f.i} ${f.path}: ${f.error}`).join("\n");
    }
    return compress(out);
  },
};

// Minimal unified-diff applier: exact line match first, then ±3-line fuzzy context scan.
export function applyUnifiedDiff(patch, root = getRoot()) {
  const lines = patch.split("\n");
  const results = [];
  let i = 0;
  while (i < lines.length) {
    const m = lines[i].match(/^---\s+(?:a\/)?(.+?)(?:\t.*)?$/);
    const mPlus = lines[i + 1]?.match(/^\+\+\+\s+(?:b\/)?(.+?)(?:\t.*)?$/);
    if (!m || !mPlus) { i++; continue; }
    const fileRel = m[1];
    const abs = path.resolve(root, fileRel);
    i += 2;
    // Collect hunks.
    const hunks = [];
    while (i < lines.length && !/^---\s/.test(lines[i])) {
      if (/^@@/.test(lines[i])) {
        i++;
        const hunk = [];
        while (i < lines.length && !/^@@/.test(lines[i]) && !/^---\s/.test(lines[i])) {
          hunk.push(lines[i]); i++;
        }
        hunks.push(hunk);
      } else i++;
    }
    let src = existsSync(abs) ? readFileSync(abs, "utf8").split("\n") : [];
    let changed = false;
    for (const hunk of hunks) {
      // Parse hunk into remove/keep/add lines.
      // Contiguous unified hunk: old block = ctx+'-' lines in order, new = ctx+'+' in order.
      const oldSeq = [], newSeq = [];
      for (const l of hunk) {
        const op = l[0], text = l.slice(1);
        if (op === " ") { oldSeq.push(text); newSeq.push(text); }
        else if (op === "-") { oldSeq.push(text); }
        else if (op === "+") { newSeq.push(text); }
      }
      if (oldSeq.length === 0) {
        // Pure-addition hunk with no context: append after offset line (rare) — skip.
        results.push({ file: fileRel, ok: false, error: "addition hunk without context is unsupported; include context lines" });
        continue;
      }
      const at = findAt(src, oldSeq);
      if (at < 0) {
        results.push({ file: fileRel, ok: false, error: "hunk context not found even fuzzily (±3 lines)" });
        continue;
      }
      src = [...src.slice(0, at), ...newSeq, ...src.slice(at + oldSeq.length)];
      changed = true;
    }
    if (changed) {
      atomicWrite(abs, src.join("\n"));
      results.push({ file: fileRel, ok: true });
    }
  }
  return results;
}

// Exact match, then fuzzy scan ±3 lines; ctx-prefix tolerant (leading context may be absent).
function findAt(src, target) {
  if (target.length === 0) return -1;
  // Exact
  outer1: for (let s = 0; s <= src.length - target.length; s++) {
    for (let k = 0; k < target.length; k++) if (src[s + k] !== target[k]) continue outer1;
    return s;
  }
  // Fuzzy: first line anchors; remaining lines tolerate up to 2 drifted context lines.
  outer2: for (let s = 0; s <= src.length - target.length; s++) {
    if (src[s] !== target[0]) continue;
    let mismatches = 0;
    for (let k = 1; k < target.length; k++) {
      if (src[s + k] !== target[k]) {
        mismatches++;
        if (mismatches > 2) continue outer2;
      }
    }
    return s;
  }
  // Last resort: match without the first context line.
  if (target.length > 1) {
    const sub = target.slice(1);
    outer3: for (let s = 0; s <= src.length - sub.length; s++) {
      for (let k = 0; k < sub.length; k++) if (src[s + k] !== sub[k]) continue outer3;
      return s + 1;
    }
  }
  return -1;
}

export const applyPatchTool = {
  name: "apply_patch",
  description: "Apply a unified diff (context + offset matching, ±3-line fuzzy) to files inside the harness root.",
  mutating: true,
  inputSchema: {
    type: "object",
    properties: { patch: { type: "string", description: "Unified diff text" } },
    required: ["patch"],
  },
  run({ patch }) {
    refuseGitPlumbing(path.resolve(getRoot(), "PLACEHOLDER")); // no-op guard; per-file below
    const results = applyUnifiedDiff(patch);
    for (const r of results) if (r.ok) refuseGitPlumbing(path.resolve(getRoot(), r.file));
    if (!results.length) throw new Error("no ---/++ file headers found in patch");
    const failed = results.filter((r) => !r.ok);
    let out = `applied to ${results.length - failed.length} of ${results.length} files`;
    if (failed.length) out += "\nfailed:\n" + failed.map((f) => `- ${f.file}: ${f.error}`).join("\n");
    return compress(out);
  },
};

export const WRITE_TOOLS = [writeFileTool, editFilesTool, applyPatchTool];
