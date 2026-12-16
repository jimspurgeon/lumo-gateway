// Entry point for the Lumo Desktop stdio MCP harness server.
// Requires LUMO_HARNESS_ROOT (the project directory the harness operates on).
import { serve } from "./lib/protocol.mjs";
import { buildRegistry, REGISTRY } from "./registry.mjs";
import { setRoot } from "./lib/root.mjs";
import { wrapGate } from "./dispatch.mjs";
import { wrapMetrics } from "./metrics.mjs";

const root = process.env.LUMO_HARNESS_ROOT;
if (!root) {
  process.stderr.write("LUMO_HARNESS_ROOT is required: set it to the project directory the harness serves.\n");
  process.exit(1);
}
setRoot(root);

await serve(buildRegistry(), {
  stdin: process.stdin,
  stdout: process.stdout,
  // Gate first (blocks), then metrics (observes outcomes).
  wrap: (r) => wrapMetrics(wrapGate(r)),
});
