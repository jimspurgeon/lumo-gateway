// Tier A checkpoints: git-stash-create snapshots (working tree untouched) with a
// zip fallback for non-git dirs. Stored under <stateDir>/harness-checkpoints.json.
import { execFileSync } from "node:child_process";
import { existsSync, statSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { readStore, writeStore, stateDir } from "../../gateway/usage.mjs";
import { getRoot } from "../lib/root.mjs";
import { resolveInRoot } from "../lib/confine.mjs";

const CHECKPOINT_STORE = "harness-checkpoints.json";

function runGit(args, cwd = getRoot()) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function isGitRepo(cwd = getRoot()) {
  try { runGit(["rev-parse", "--is-inside-work-tree"], cwd); return true; } catch { return false; }
}

function checkpoints(env = process.env) {
  return readStore(stateDir(env), CHECKPOINT_STORE, { checkpoints: [] });
}

function recordCheckpoint(entry, env = process.env) {
  const store = checkpoints(env);
  store.checkpoints.push(entry);
  writeStore(stateDir(env), CHECKPOINT_STORE, store);
}

export const snapshotTool = {
  name: "snapshot",
  description: "Create a restorable checkpoint (git stash-create SHA, or zip for non-git dirs) without touching the working tree.",
  mutating: true,
  inputSchema: {
    type: "object",
    properties: { label: { type: "string", description: "Human-readable checkpoint label" } },
    required: ["label"],
  },
  run({ label }) {
    const env = process.env;
    if (isGitRepo()) {
      const sha = runGit(["stash", "create"]);
      if (!sha) throw new Error("git stash create produced nothing (nothing to snapshot?)");
      const head = runGit(["rev-parse", "HEAD"]);
      recordCheckpoint({ label, type: "git", sha, head, at: Date.now() }, env);
      return `snapshot '${label}' recorded: ${sha} (HEAD ${head.slice(0, 8)}); working tree untouched`;
    }
    // Zip fallback, capped at 50MB of source tree.
    let total = 0;
    const walk = (dir) => {
      for (const e of readdirSafe(dir)) {
        const p = join(dir, e);
        const st = statSync(p);
        total += st.isFile() ? st.size : 0;
        if (st.isDirectory() && e !== ".git" && e !== "node_modules") walk(p);
        if (total > 50 * 1024 * 1024) throw new Error("tree exceeds 50MB zip fallback cap; use git");
      }
    };
    walk(getRoot());
    const dest = join(stateDir(env), "harness-backups");
    mkdirSync(dest, { recursive: true });
    const zipBase = join(dest, `${label.replace(/[\\/:*?"<>|]/g, "_")}-${Date.now()}`);
    execFileSync("powershell", ["-NoProfile", "-Command",
      `Compress-Archive -Path '${getRoot()}\\*' -DestinationPath '${zipBase}.zip' -Force`]);
    recordCheckpoint({ label, type: "zip", path: zipBase + ".zip", at: Date.now() }, env);
    return `snapshot '${label}' zipped to ${zipBase}.zip`;
  },
};

export const restoreTool = {
  name: "restore",
  description: "Restore a labeled checkpoint (git stash apply, or zip extract; refuses differing-file overwrite without overwrite:true).",
  mutating: true,
  inputSchema: {
    type: "object",
    properties: {
      label: { type: "string" },
      overwrite: { type: "boolean", description: "Overwrite differing local files without asking (conflict-resolution flag, not a gate override)" },
    },
    required: ["label"],
  },
  run({ label, overwrite }, env = process.env) {
    const entry = checkpoints(env).checkpoints.find((c) => c.label === label);
    if (!entry) {
      const available = checkpoints(env).checkpoints.map((c) => c.label).join(", ");
      return { isError: true, error: `no checkpoint '${label}'. available: ${available || "(none)"}` };
    }
    if (entry.type === "git") {
      try {
        runGit(["stash", "apply", entry.sha]);
        return `restored '${label}' via git stash apply ${entry.sha}`;
      } catch (err) {
        if (!/would be overwritten by merge|conflict/i.test(err.stderr || err.message)) throw err;
        if (!overwrite) {
          return `restore refused: working tree conflicts with snapshot '${label}' (local changes would be overwritten); re-call with overwrite:true`;
        }
        // Hard overwrite of tracked files from the snapshot commit; untracked stay.
        runGit(["checkout", entry.sha, "--", "."]);
        return `restored '${label}' via git checkout (forced)`;
      }
    }
    // Zip path: extract to temp, compare, refuse differing files without force.
    const staging = entry.path + ".extract-tmp";
    rmSync(staging, { recursive: true, force: true });
    execFileSync("powershell", ["-NoProfile", "-Command",
      `Expand-Archive -Path '${entry.path}' -DestinationPath '${staging}' -Force`]);
    const differing = [];
    walkTree(staging, getRoot(), (src) => {
      const rel = src.slice(staging.length + 1);
      const dst = join(getRoot(), rel);
      if (existsSync(dst)) {
        const a = statSync(src), b = statSync(dst);
        if (a.size !== b.size) differing.push(rel);
      }
    });
    if (differing.length && !overwrite) {
      rmSync(staging, { recursive: true, force: true });
      return `restore refused: ${differing.length} file(s) differ locally (e.g. ${differing[0]}); re-call with overwrite:true`;
    }
    copyTree(staging, getRoot());
    rmSync(staging, { recursive: true, force: true });
    return `restored '${label}' from zip${overwrite ? " (overwritten)" : ""}`;
  },
};

import { readdirSync, copyFileSync } from "node:fs";
function readdirSafe(dir) { try { return readdirSync(dir); } catch { return []; } }
function walkTree(src, base, fn) {
  for (const e of readdirSync(src)) {
    const p = join(src, e);
    if (statSync(p).isDirectory()) walkTree(p, base, fn);
    else fn(p);
  }
}
function copyTree(src, dst) {
  mkdirSync(dst, { recursive: true });
  for (const e of readdirSync(src)) {
    const s = join(src, e), d = join(dst, e);
    if (statSync(s).isDirectory()) copyTree(s, d);
    else copyFileSync(s, d);
  }
}

export const CHECKPOINT_TOOLS = [snapshotTool, restoreTool];
