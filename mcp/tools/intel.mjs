// Tier D intel: symbol_find / symbol_refs — env-gated stub (spec-sanctioned fallback).
//
// Honest note: serena via uvx exposes only activate_project / initial_instructions /
// serena_repl through its default MCP contexts; its find_symbol/find_referencing_symbols
// tools require a serena edition/session config not reachable through the uvx CLI.
// Direct harness integration is deferred until a serena context that exposes the
// language-server tools is available.
import { compress } from "../lib/compress.mjs";

function intelEnabled() {
  return process.env.LUMO_HARNESS_INTEL === "1";
}

function reply() {
  if (!intelEnabled()) {
    return { isError: true, error: "intel disabled; set LUMO_HARNESS_INTEL=1 to enable" };
  }
  return {
    isError: true,
    error:
      "symbol tools unavailable: serena's default MCP context (via uvx) exposes only activate_project/initial_instructions/serena_repl; find_symbol requires a serena edition/config not available via uvx default — direct harness integration deferred (see mcp/docs/HARNESS.md)",
  };
}

export const symbolFindTool = {
  name: "symbol_find",
  description: "Find symbol definitions (stub: serena integration deferred; reports unavailable when enabled).",
  inputSchema: {
    type: "object",
    properties: { pattern: { type: "string" } },
    required: ["pattern"],
  },
  run({ pattern }) {
    void pattern;
    return reply();
  },
};

export const symbolRefsTool = {
  name: "symbol_refs",
  description: "Find references to a symbol (stub: serena integration deferred; reports unavailable when enabled).",
  inputSchema: {
    type: "object",
    properties: { symbol: { type: "string" } },
    required: ["symbol"],
  },
  run({ symbol }) {
    void symbol;
    return reply();
  },
};

export const INTEL_TOOLS = [symbolFindTool, symbolRefsTool];
