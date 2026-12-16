// Path confinement for LUMO_HARNESS_ROOT: every tool arg resolves inside the root,
// symlinks checked on the deepest existing ancestor via realpathSync.
import { existsSync, realpathSync } from "node:fs";
import path from "node:path";
import { getRoot } from "./root.mjs";

// .git plumbing that must never be edited (worktree files are fine).
export const GIT_FORBIDDEN = [
  path.join(".git", "objects"),
  path.join(".git", "refs"),
  path.join(".git", "HEAD"),
  path.join(".git", "index"),
];

export function resolveInRoot(p, root = getRoot()) {
  if (typeof p !== "string" || !p.trim()) throw new Error("path argument required");
  const abs = path.resolve(root, p);
  // Lexical containment first.
  const rel = path.relative(root, abs);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`path escapes harness root: ${p}`);
  }
  // Realpath the deepest existing ancestor to catch symlink escapes.
  let probe = abs;
  while (!existsSync(probe)) probe = path.dirname(probe);
  const realProbe = realpathSync(probe);
  const realRoot = realpathSync(root);
  const realRel = path.relative(realRoot, realProbe);
  if (realRel.startsWith("..") || path.isAbsolute(realRel)) {
    throw new Error(`path escapes harness root via symlink: ${p}`);
  }
  return abs;
}

export function refuseGitPlumbing(abs) {
  const rel = path.relative(getRoot(), abs);
  for (const f of GIT_FORBIDDEN) {
    const fRel = path.relative(".", f);
    if (rel === fRel || rel.startsWith(fRel + path.sep)) {
      throw new Error(`refusing to modify git plumbing: ${rel}`);
    }
  }
}
