// Tier A filesystem read tools: read_batch, list_tree.
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { getRoot } from "../lib/root.mjs";
import { resolveInRoot } from "../lib/confine.mjs";
import { compress } from "../lib/compress.mjs";

export const readBatchTool = {
  name: "read_batch",
  description: "Read many files in one call; returns each file as a fenced section with its path header and a byte-count trailer.",
  inputSchema: {
    type: "object",
    properties: {
      paths: { type: "array", items: { type: "string" }, description: "Files to read, relative to harness root" },
      max_bytes_per_file: { type: "number", description: "Per-file byte cap (default 16384, max 65536)" },
    },
    required: ["paths"],
  },
  run({ paths, max_bytes_per_file = 16384 }) {
    if (!Array.isArray(paths) || paths.length === 0) throw new Error("paths must be a non-empty array");
    const cap = Math.min(Math.max(1, Number(max_bytes_per_file) || 16384), 65536);
    let total = 0;
    const parts = [];
    for (const p of paths) {
      const abs = resolveInRoot(p);
      let text;
      try {
        const buf = readFileSync(abs);
        const slice = buf.subarray(0, cap);
        total += slice.length;
        text = slice.toString("utf8");
      } catch (err) {
        text = `[read error: ${err.message}]`;
      }
      parts.push(`### ${p}\n\`\`\`\n${text}\n\`\`\``);
    }
    parts.push(`[read_batch: ${paths.length} files, ${total} bytes read]`);
    return compress(parts.join("\n\n"));
  },
};

function walk(dir, root, { glob, depth, maxEntries, base }) {
  const out = [];
  if (out.length >= maxEntries || depth < 0) return out;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.isDirectory() === b.isDirectory() ? a.name.localeCompare(b.name) : a.isDirectory() ? -1 : 1
    );
  } catch {
    return out;
  }
  for (const e of entries) {
    if (out.length >= maxEntries) break;
    if (e.name === "node_modules" || e.name === ".git") continue;
    const abs = path.join(dir, e.name);
    const rel = path.relative(root, abs).split(path.sep).join("/");
    if (e.isDirectory()) {
      out.push({ rel, dir: true, depth: base });
      if (depth > 0) out.push(...walk(abs, root, { glob, depth: depth - 1, maxEntries, base: base + 1 }));
    } else {
      out.push({ rel, dir: false, depth: base });
    }
  }
  return out;
}

function globToRegex(glob) {
  const esc = glob.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*\*/g, "\u0000").replace(/\*/g, "[^/]*").replace(/\u0000/g, ".*").replace(/\?/g, ".");
  return new RegExp(`^${esc}$`);
}

export const listTreeTool = {
  name: "list_tree",
  description: "Directory tree relative to harness root; glob-filtered, depth-capped, with a shown/total count line.",
  inputSchema: {
    type: "object",
    properties: {
      path: { type: "string", description: "Subdirectory to list (default '.')" },
      glob: { type: "string", description: "Filename glob filter, e.g. '*.mjs'" },
      depth: { type: "number", description: "Max depth (default 3, max 8)" },
      max_entries: { type: "number", description: "Max entries shown (default 200)" },
    },
  },
  run({ path: p = ".", glob, depth = 3, max_entries = 200 }) {
    const root = getRoot();
    const abs = resolveInRoot(p);
    const baseRel = path.relative(root, abs).split(path.sep).join("/");
    const d = Math.min(Math.max(0, Number(depth) || 3), 8);
    const maxE = Math.max(1, Number(max_entries) || 200);
    const walkDepth = Math.max(-1, d - 1); // depth 1 = the dir itself only
    const nodes = walk(abs, root, { glob, depth: walkDepth, maxEntries: maxE + 1, base: 1 });
    let entries = nodes;
    if (glob) {
      const re = globToRegex(glob);
      entries = nodes.filter((n) => n.dir || re.test(path.basename(n.rel)));
    }
    const total = entries.length;
    const shown = entries.slice(0, maxE);
    if (baseRel) shown.unshift({ rel: baseRel + "/", dir: true, depth: 0 });
    const rendered = shown.map((n) => "  ".repeat(n.depth) + n.rel + (n.dir ? "/" : "")).join("\n");
    return compress(
      `[harness root: ${root} - all paths relative to this; confined to it]\n` +
      rendered +
      `\n[${shown.length} entries shown of ${total} total]`
    );
  },
};

export const READ_TOOLS = [readBatchTool, listTreeTool];
