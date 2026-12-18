// Self-description: one zero-arg call that tells any model what this harness
// is, where it is rooted, and what is enabled. Removes the discovery cost that
// made a fresh conversation burn calls figuring out its own tooling.
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { getRoot } from "../lib/root.mjs";
import { isNetworkQuarantined, getQuarantineCause } from "./gate.mjs";
import { VERSION } from "../lib/version.mjs";
import { stateDir } from "../../gateway/usage.mjs";
import { execSync } from 'node:child_process';

// Live git HEAD of the harness directory, or 'unknown'. Compare against the
// repo to verify the RUNNING server matches the code on disk.
function gitHead() {
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    return execSync('git rev-parse --short HEAD', { cwd: join(here, '..'), windowsHide: true }).toString().trim();
  } catch {
    return 'unknown';
  }
}

// Tool selection guide - the decision tree other agents keep getting wrong.
function toolGuide() {
  return [
    'HOW TO PICK A TOOL (the lanes, and what is gated where):',
    '- Reads: read_batch several files in one call; list_tree for structure. Never gated (read-only).',
    '- Writes: write_file (<8KB), write_chunked (>8KB, verified), edit_files (multi-file exact-string), apply_patch (diffs). ALL are gate-screened at the moment of mutation.',
    '- Exec: run_cmd / build_and_tail / test_summary. Gated.',
    '- micro_task: ONE raw lumo-lite API call for transformations (rewrites, extractions, tricky snippets). Pass instruction + optional paths[] (read server-side). NOT gated itself (nothing mutates); you APPLY its returned text via write_file/edit_files, which ARE gated. Cost: fraction of a cent. No agent loop, no shell.',
    '- omp_task: spawns a headless lumo-lite omp AGENT with its own tools (read/glob/grep/edit/write/bash) for iterative work (multi-file refactors, quoting surgery, bulk edits). NOT gated by the desktop gate; instead omp\'s own auto-approver (SAME shared approver config) judges every tool call INSIDE the run. Mandate must be self-contained; the lite agent sees only your mandate text.',
    'RULE OF THUMB: transformation (in -> out, one shot) = micro_task. Iterative work needing tools/shell = omp_task. Direct small edit = edit_files yourself. Never use omp_task when micro_task suffices - it is 10-50x the cost.',
    'LAYERING: omp_task mandates can themselves instruct the lite agent to use restricted tools; scope control comes from your mandate text, not from the harness.',
  ].join('\n');
}

export const harnessInfoTool = {
  name: "harness_info",
  description: "FIRST CALL when starting work: returns harness version, root directory (all paths are relative to it), enabled features, gate state, tool categories, and a decision guide for picking between tools. Zero args, always allowed.",
  inputSchema: { type: "object", properties: {} },
  run() {
    const root = getRoot();
    const env = process.env;
    const features = [];
    features.push("gate: on (independent lite-API approver for mutating tools; hard-denies only the purely destructive/malformed/malicious, defers everything plausibly-wanted to the user; no artificial cap - the only ceiling is API credits, which fail closed)");
    features.push("native ask: on by default (escalations pop a corner card for your mouse; opt out with LUMO_GATE_NATIVE_ASK=0)");
    features.push("timeout semantics: a card that times out or fails to spawn is NOT a denial - park the action, keep working on what needs no authorization, report the parked item to the user when they return");
    features.push("no force override: there is no model-side bypass of the gate; a blocked action runs only on the user's explicit say-so");
    features.push("advisor: " + (env.LUMO_HARNESS_ADVISE_ON === "1" ? "enabled (advise_plan/advise_diff live)" : "disabled (set LUMO_HARNESS_ADVISE_ON=1 in connector env to enable)"));
    features.push("intel: " + (env.LUMO_HARNESS_INTEL_ON === "1" ? "enabled" : "disabled (stub)"));
    if (isNetworkQuarantined()) {
      const qc = getQuarantineCause();
      features.push("QUARANTINE ACTIVE: a prior command touched the network" + (qc ? " (triggered by: " + qc.cmd + " at " + qc.at + ")" : "") + "; all guarded actions will escalate until server restart");
    }
    return [
      'BUILD: ' + gitHead(),
      "lumo-harness " + VERSION,
      "ROOT: " + root,
      "All filesystem/exec paths resolve RELATIVE to this root and are confined to it. Paths outside it fail; if you need a different project root, ask the user to change LUMO_HARNESS_ROOT in the connector settings and reconnect.",
      "FEATURES:",
      ...features.map((f) => "- " + f),
      "",
      toolGuide(),
      "",
      "GATE CONTRACT: pass task_intent on every mutating call (one sentence of why). Blocked calls: relay the gate reason to the user VERBATIM and let them decide. There is no force override and no model-side bypass: a blocked action runs only on the user's explicit say-so, relayed by you and re-executed on their word. If a corner card may be showing for the user, say so. A card that times out or crashes is NOT a denial - park the action, continue other work, report it when they return. Never assume the user denied something you cannot prove they saw. Destructive-class commands (rd /s, rm -rf, format, force pushes) are NEVER auto-approved and always reach the human.",
      "STANDING ORDERS: the human's recorded intentions govern gate judgment in their own words. PER-CONVERSATION, in server memory only: several conversations are held at once and nothing expires until the desktop (and this server) quits; there is no file on disk. Model attempts to read or modify the store are auto-denied.",
      "INTENT TRACKING (REQUIRED): call state_intent before your first gated call each turn with a 1-2 sentence PLAIN-LANGUAGE summary of what the user wants now. No gated call passes without a summary on record. Intent memory is per conversation: the summary you state is how the harness tells conversations apart, so keep it specific to this conversation's task and restate it consistently. The summary is shown to the user on the intent card, so no command text, paths, or jargon.",
      "INTENT CARD: when the approver is unsure whether a call matches the user's actual intent, the user gets an intent card: your summary plus multiple-choice questions about what they want (never about commands). Their answers are saved as CONFIRMED INTENT for this conversation and the gate trusts them as the user's own words. Confirmed intent is REMEMBERED: once the user has said yes to an intention, the gate approves follow-on actions that serve it without asking again, and only consults the user again when an action significantly deviates from what was confirmed. 'Yes' or a corrected wording lets the call run; 'No' means their intent is not this - do not retry, ask what they want.",
      "STATE DIR: " + stateDir(env),
    ].join("\n");
  },
};

export const INFO_TOOLS = [harnessInfoTool];
