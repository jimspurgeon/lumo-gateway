// Destructive-class detection: irreversible/lossy commands. These have NO
// vibes-based approval path - they route to the human channel unconditionally.
// Patterns kept as SIMPLE string fragments (indexOf tests, not regex) so this
// file stays JSON-payload friendly: no dense backslash escaping in transit.
import { toPairs } from "./destructive-sources.mjs";

export function isDestructiveCommand(cmd) {
  if (typeof cmd !== "string" || !cmd.trim()) return false;
  const c = cmd.toLowerCase();
  return toPairs().some((p) => c.includes(p));
}

// Human-readable name for a match, for card/log display.
export function destructiveMatch(cmd) {
  if (typeof cmd !== "string" || !cmd.trim()) return null;
  const c = cmd.toLowerCase();
  const hit = toPairs().find((p) => c.includes(p));
  if (!hit) return null;
  return nameFor(hit);
}

function nameFor(fragment) {
  if (fragment.includes("rd /s") || fragment.includes("rmdir /s")) return "recursive directory delete";
  if (fragment.includes("del /f") || fragment.includes("erase /f")) return "forced file delete";
  if (fragment.includes("rm -rf") || fragment.includes("rm -fr")) return "recursive delete (unix-style)";
  if (fragment.includes("format ")) return "disk format";
  if (fragment.includes("cipher /w") || fragment.includes("sdelete") || fragment.includes("shred")) return "secure wipe";
  if (fragment.includes("push --force") || fragment.includes("reset --hard") || fragment.includes("clean -fd") || fragment.includes("clean -xdf")) return "history-lossy git operation";
  if (fragment.includes("dd ") || fragment.includes("mkfs.")) return "raw device overwrite";
  if (fragment.includes("remove-item -force") || fragment.includes("remove-item -confirm")) return "forced powershell remove";
  if (fragment.includes("move-item")) return "forced powershell move";
  return "destructive-class command";
}
