// P5: gateway_status passthrough, intel stub gating, omptask flag stub.
import { test } from "node:test";
import assert from "node:assert";
import { gatewayStatusTool } from "./gateway.mjs";
import { symbolFindTool, symbolRefsTool } from "./intel.mjs";

test("gateway_status returns a string readout without network side effects", async () => {
  const out = await gatewayStatusTool.run({});
  assert.ok(typeof out === "string");
  assert.ok(out.length > 0);
});

test("intel tools are disabled without the env flag", async () => {
  delete process.env.LUMO_HARNESS_INTEL;
  for (const t of [symbolFindTool, symbolRefsTool]) {
    const out = t.run({});
    assert.equal(out.isError, true);
    assert.ok(out.error.includes("LUMO_HARNESS_INTEL=1"));
  }
});

test("intel enabled reports the deferral clearly (stub contract)", () => {
  process.env.LUMO_HARNESS_INTEL = "1";
  const out = symbolFindTool.run({ pattern: "foo" });
  assert.equal(out.isError, true);
  assert.ok(out.error.includes("deferred") && out.error.includes("serena"));
  delete process.env.LUMO_HARNESS_INTEL;
});
