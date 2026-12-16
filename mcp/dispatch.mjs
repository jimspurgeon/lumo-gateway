// Guarded dispatcher: wraps tool.run with gate approval for GUARDED_TOOLS members.
// Async-aware: the protocol layer already awaits run results.
import { approveGuarded, GUARDED_TOOLS, commandTouchesNetwork, setNetworkQuarantine } from "./tools/gate.mjs";

export function wrapGate(toolsRegistry, { apiFn, env = process.env } = {}) {
  return toolsRegistry.map((tool) => {
    if (!GUARDED_TOOLS.has(tool.name)) return tool;
    return {
      ...tool,
      async run(args) {
        const verdict = await approveGuarded({
          tool: tool.name,
          args,
          action_summary: summarize(tool.name, args),
          task_intent: args.task_intent ?? "(not stated)",
          evidence_paths: args.evidence_paths ?? [],
          force: args.force === true,
          reason: args.force_reason,
          env,
        }, { apiFn, env });
        if (verdict.allowed) return tool.run(args);
        const err = new Error(verdict.reason);
        err.gateBlocked = true;
        throw err;
      },
    };
  });
}

// Quarantine hook: called by exec.mjs (once it lands) after building its command
// line, so any network-touching command taints the session before the gate sees
// the NEXT guarded call.
export function noteCommandForQuarantine(tool, args) {
  if (tool === "run_cmd" && typeof args?.cmd === "string" && commandTouchesNetwork(args.cmd)) {
    setNetworkQuarantine();
  }
}

export { approveGuarded, GUARDED_TOOLS, commandTouchesNetwork, setNetworkQuarantine, isNetworkQuarantined } from "./tools/gate.mjs";

function summarize(tool, args = {}) {
  switch (tool) {
    case "run_cmd":
    case "build_and_tail":
      return `run command: ${args.cmd}`;
    case "write_file":
      return `write ${args.path}`;
    case "edit_files":
      return `edit ${(args.edits ?? []).map((e) => e.path).join(", ")}`;
    case "apply_patch":
      return "apply patch";
    case "save_state":
      return `save state '${args.name}'`;
    case "snapshot":
      return `snapshot '${args.label}'`;
    case "restore":
      return `restore '${args.label}'`;
    default:
      return JSON.stringify(args).slice(0, 200);
  }
}
