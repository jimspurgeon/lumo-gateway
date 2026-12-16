// Metrics middleware (P4): counts every tool call (name, ms, result bytes) to
// <stateDir>/harness-metrics.jsonl for the rounds-per-task adoption measurement.
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { stateDir } from "../gateway/usage.mjs";

export function wrapMetrics(toolsRegistry, { env = process.env, now = Date.now } = {}) {
  return toolsRegistry.map((tool) => ({
    ...tool,
    async run(args) {
      const started = now();
      let ok = true;
      let result;
      try {
        result = await tool.run(args);
        return result;
      } catch (err) {
        ok = false;
        throw err;
      } finally {
        try {
          const text = typeof result === "string" ? result : result === undefined ? "" : JSON.stringify(result);
          appendFileSync(
            join(stateDir(env), "harness-metrics.jsonl"),
            JSON.stringify({ tool: tool.name, ms: now() - started, bytes: Buffer.byteLength(text, "utf8"), ok }) + "\n"
          );
        } catch {} // metrics are best-effort
      }
    },
  }));
}
