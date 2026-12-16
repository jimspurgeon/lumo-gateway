// Tier A state: save_state / load_state — conversation-survivable project JSON
// under <stateDir>/harness-state/. Uses gateway usage.mjs's atomic writeStore helper.
import { join } from "node:path";
import { readStore, writeStore, stateDir } from "../../gateway/usage.mjs";
import { compress } from "../lib/compress.mjs";

function stateFile(name, env = process.env) {
  if (!name || /[\\/:*?"<>|]/.test(name)) throw new Error("invalid state name");
  return join(stateDir(env), "harness-state", name + ".json");
}

export const saveStateTool = {
  name: "save_state",
  description: "Persist plan/progress/findings JSON to disk so a fresh desktop conversation can load_state and resume.",
  mutating: true,
  inputSchema: {
    type: "object",
    properties: {
      name: { type: "string", description: "State name (filename-safe)" },
      note: { type: "string" },
      data: { type: "object" },
    },
    required: ["name", "data"],
  },
  run({ name, note, data }) {
    const file = stateFile(name, process.env);
    writeStore(join(file, ".."), name + ".json", { name, note: note ?? null, saved_at: Date.now(), data });
    return `saved state '${name}' (${Buffer.byteLength(JSON.stringify(data), "utf8")} bytes)`;
  },
};

export const loadStateTool = {
  name: "load_state",
  description: "Load previously saved state by name; error lists available states when missing.",
  inputSchema: {
    type: "object",
    properties: { name: { type: "string" } },
    required: ["name"],
  },
  run({ name }) {
    const env = process.env;
    const file = stateFile(name, env);
    try {
      const stored = readStore(join(file, ".."), name + ".json", null);
      if (stored && stored.name) return compress(JSON.stringify(stored));
      throw new Error("not a saved state");
    } catch {
      let available = [];
      try {
        const dir = join(stateDir(env), "harness-state");
        available = readdirSafe(dir).map((f) => f.replace(/\.json$/, ""));
      } catch {}
      return {
        isError: true,
        error: `no state named '${name}'. available states: ${available.join(", ") || "(none)"}`,
      };
    }
  },
};

// Lazy import avoidance: local helper, no top-level fs import churn.
import { readdirSync } from "node:fs";
function readdirSafe(dir) {
  try { return readdirSync(dir); } catch { return []; }
}

export const STATE_TOOLS = [saveStateTool, loadStateTool];
