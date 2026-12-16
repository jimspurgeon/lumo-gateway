// Tier D omp delegation — intentionally NOT built. Stub reports disabled until a
// separate decision; delegation relocates rounds rather than reducing them.
export const omptaskStub = {
  name: "omp_task",
  description: "Delegation stub — disabled by design; set LUMO_HARNESS_DELEGATE=1 to see the policy note.",
  inputSchema: { type: "object", properties: {} },
  run() {
    if (process.env.LUMO_HARNESS_DELEGATE === "1") {
      return { isError: true, error: "delegation not built: it relocates rounds rather than reducing them; deferred to a separate decision (see mcp/docs/HARNESS.md)" };
    }
    return { isError: true, error: "delegation disabled" };
  },
};
