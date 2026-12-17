// Tool registry construction. Tools are added per phase.
import { echoTool } from "./tools/echo.mjs";
import { READ_TOOLS } from "./tools/fs.mjs";
import { WRITE_TOOLS } from "./tools/write.mjs";
import { writeChunkedTool } from "./tools/write-chunked.mjs";
import { STATE_TOOLS } from "./tools/state.mjs";
import { CHECKPOINT_TOOLS } from "./tools/checkpoint.mjs";
import { EXEC_TOOLS } from "./tools/exec.mjs";
import { INFO_TOOLS } from "./tools/info.mjs";
import { ADVISOR_TOOLS } from "./tools/advisor.mjs";
import { GATEWAY_TOOLS } from "./tools/gateway.mjs";
import { INTEL_TOOLS } from "./tools/intel.mjs";
import { MICRO_TOOLS } from "./tools/micro-task.mjs";
import { OMP_TASK_TOOLS } from "./tools/delegate.mjs";
import { INTENT_TOOLS } from "./tools/intent-cache.mjs";

// Full registry, phase-ordered. GUARDED_TOOLS (P3) covers every entry with mutating:true.
export const REGISTRY = [
  ...INFO_TOOLS,
  echoTool,
  ...READ_TOOLS,
  ...WRITE_TOOLS,
  writeChunkedTool,
  ...STATE_TOOLS,
  ...CHECKPOINT_TOOLS,
  ...EXEC_TOOLS,
  ...ADVISOR_TOOLS,
  ...GATEWAY_TOOLS,
  ...INTEL_TOOLS,
  ...MICRO_TOOLS,
  ...OMP_TASK_TOOLS,
  ...INTENT_TOOLS,
];

export function buildRegistry() {
  return REGISTRY;
}

export { echoTool };
