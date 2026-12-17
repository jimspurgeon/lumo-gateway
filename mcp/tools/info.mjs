// Self-description: one zero-arg call that tells any model what this harness
// is, where it is rooted, and what is enabled. Removes the discovery cost that
// made a fresh conversation burn calls figuring out its own tooling.
import { fileURLToPath } from "node:url";
import { getRoot } from "../lib/root.mjs";
import { isNetworkQuarantined } from "./gate.mjs";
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


export const harnessInfoTool = {
  name: "harness_info",
  description: "FIRST CALL when starting work: returns harness version, root directory (all paths are relative to it), enabled features, gate state, and tool categories. Zero args, always allowed.",
  inputSchema: { type: "object", properties: {} },
  run() {
    const root = getRoot();
    const env = process.env;
    const features = [];
    features.push("gate: on (independent lite-API approver for mutating tools; no artificial cap - the only ceiling is API credits, which fail closed)");
    features.push("native ask: on by default (escalations pop a corner card for your mouse; opt out with LUMO_GATE_NATIVE_ASK=0)");
    features.push("advisor: " + (env.LUMO_HARNESS_ADVISE_ON === "1" ? "enabled (advise_plan/advise_diff live)" : "disabled (set LUMO_HARNESS_ADVISE_ON=1 in connector env to enable)"));
    features.push("intel: " + (env.LUMO_HARNESS_INTEL_ON === "1" ? "enabled" : "disabled (stub)"));
    if (isNetworkQuarantined()) features.push("QUARANTINE ACTIVE: a prior command touched the network; all guarded actions will escalate until server restart");
    return [
      'BUILD: ' + gitHead(),
      "lumo-harness " + VERSION,
      "ROOT: " + root,
      "All filesystem/exec paths resolve RELATIVE to this root and are confined to it. Paths outside it fail; if you need a different project root, ask the user to change LUMO_HARNESS_ROOT in the connector settings and reconnect.",
      "FEATURES:",
      ...features.map((f) => "- " + f),
      "TOOL CATEGORIES: read_batch/list_tree (reads, batch them), write_file/edit_files/apply_patch/write_chunked (mutations, all gate-screened; >8KB must use write_chunked), run_cmd/build_and_tail/test_summary (exec, cmd /c rules apply), save_state/load_state (cross-conversation memory), snapshot/restore (checkpoints), advise_* (if enabled), gateway_status (usage/quota readout), echo (test).",
      "GATE CONTRACT: pass task_intent on every mutating call (one sentence of why). Blocked calls: relay the gate reason to the user verbatim; only re-call with force:true after the user explicitly confirms, quoting them in force_reason. Destructive-class commands (rd /s, rm -rf, format, force pushes) are NEVER auto-approved and always reach the human.",
      "STANDING ORDERS: the human's recorded intentions govern gate judgment in their own words; the file is outside the harness root and model-writes to it are refused.",
      "STATE DIR: " + stateDir(env),
    ].join("\n");
  },
};

export const INFO_TOOLS = [harnessInfoTool];
