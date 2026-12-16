// Registry lint: every mutating tool must be in GUARDED_TOOLS, enforced by code.
import { test } from "node:test";
import assert from "node:assert";
import { REGISTRY } from "./registry.mjs";
import { GUARDED_TOOLS } from "./tools/gate.mjs";

test("every mutating tool is in GUARDED_TOOLS", () => {
  const unguarded = REGISTRY.filter((t) => t.mutating && !GUARDED_TOOLS.has(t.name));
  assert.deepEqual(unguarded.map((t) => t.name), []);
});

test("every GUARDED_TOOLS entry exists in the registry (or is an exec-phase tool)", () => {
  const names = new Set(REGISTRY.map((t) => t.name));
  // run_cmd / build_and_tail land in exec.mjs (next phase); everything else must exist now.
  const missing = [...GUARDED_TOOLS].filter((n) => n !== "run_cmd" && n !== "build_and_tail" && !names.has(n));
  assert.deepEqual(missing, []);
});
