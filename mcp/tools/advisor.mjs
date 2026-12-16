// Tier C advisor: advisory lumo-lite calls, opt-in via LUMO_HARNESS_ADVISE_ON=1.
// Never gates; the model calls these itself. Cost flows through chatOnce's recordApi.
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { chatOnce } from "../lib/api.mjs";

function advisorPrompt() {
  const here = dirname(fileURLToPath(import.meta.url));
  try {
    return readFileSync(join(here, "..", "config", "advisor-prompt.md"), "utf8");
  } catch {
    return "You are a senior engineering advisor. Review for wrong tool choice, missing steps, risky ordering. Max 5 bullets, one line each; else answer exactly: no blockers";
  }
}

function disabled() {
  return { isError: true, error: "advisor disabled; set LUMO_HARNESS_ADVISE_ON=1 to enable" };
}

async function advise(kind, body, { apiFn, env = process.env } = {}) {
  if (env.LUMO_HARNESS_ADVISE_ON !== "1") return disabled();
  const { content } = await (apiFn ?? chatOnce)({
    messages: [
      { role: "system", content: advisorPrompt() },
      { role: "user", content: `Review this ${kind}:\n\n${body}` },
    ],
    env,
  });
  return content;
}

export const advisePlanTool = {
  name: "advise_plan",
  description: "Advisory review of a plan (wrong tool choice, missing steps, risky ordering). Requires LUMO_HARNESS_ADVISE_ON=1.",
  inputSchema: {
    type: "object",
    properties: { plan: { type: "string" } },
    required: ["plan"],
  },
  run({ plan }, opts) {
    return advise("plan", plan, opts);
  },
};

export const adviseDiffTool = {
  name: "advise_diff",
  description: "Advisory review of an apply_patch payload before application. Requires LUMO_HARNESS_ADVISE_ON=1.",
  inputSchema: {
    type: "object",
    properties: { diff: { type: "string" } },
    required: ["diff"],
  },
  run({ diff }, opts) {
    return advise("patch", diff, opts);
  },
};

export const ADVISOR_TOOLS = [advisePlanTool, adviseDiffTool];
