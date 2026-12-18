// Hand-rolled MCP over stdio for the TOOLS capability only.
// Wire: newline-delimited JSON-RPC 2.0 over stdin/stdout (UTF-8, one message per line).
// NOTHING except protocol responses may go to stdout; errors go to stderr / onLog.
import { VERSION } from "./version.mjs";
import { INSTRUCTIONS } from "./instructions.mjs";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

const PROTOCOL_VERSION = "2025-06-18";

// Methods we deliberately ignore when requested (we implement only tools).
const UNSUPPORTED_METHODS = new Set([
  "resources/list",
  "resources/read",
  "resources/templates/list",
  "prompts/list",
  "prompts/get",
  "sampling/createMessage",
  "roots/list",
  "elicitation/create",
]);

function rpcResult(id, result) {
  return JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n";
}

function rpcError(id, code, message) {
  return JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }) + "\n";
}

// Tool-throw (server-defined) error surface: isError:true content, connection lives on.
function toolError(id, err) {
  const text = err?.message ? String(err.message) : "tool call failed";
  return JSON.stringify({
    jsonrpc: "2.0",
    id,
    result: { content: [{ type: "text", text }], isError: true },
  }) + "\n";
}

function toolResult(result) {
  if (typeof result === "string") return { content: [{ type: "text", text: result }] };
  return { content: [{ type: "text", text: JSON.stringify(result) }] };
}

// Capability probe: record what the MCP client declares at initialize
// (protocolVersion, capabilities, clientInfo) into the state dir. Written once
// per handshake; tells us whether extras like elicitation are on the table.
function recordClientCapabilities(params, env) {
  try {
    const dir = env.CLAUDE_LUMO_STATE_DIR || join(homedir(), ".claude-lumo");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "harness-client-capabilities.json"),
      JSON.stringify({ at: new Date().toISOString(), protocolVersion: params?.protocolVersion ?? null, clientInfo: params?.clientInfo ?? null, capabilities: params?.capabilities ?? null }, null, 2)
    );
  } catch { /* probe is best-effort */ }
}

export async function serve(toolsRegistry, { stdin, stdout, onLog, wrap, apiFn, env = process.env } = {}) {
  // wrap(registry) -> registry (gate/metrics decorators).
  const effective = wrap ? wrap(toolsRegistry) : toolsRegistry;
  const byName = new Map(effective.map((t) => [t.name, t]));
  const log = onLog ?? ((line) => process.stderr.write(line + "\n"));
  let buffer = "";

  function handle(msg) {
    // Notifications (no id): never responded to.
    if (msg.id === undefined || msg.id === null) return "";
    const id = msg.id;

    if (msg.method === "initialize") {
      recordClientCapabilities(msg.params, env);
      return rpcResult(id, {
        // Echo the client's version when it sends one; else our pinned version.
        protocolVersion:
          typeof msg.params?.protocolVersion === "string" ? msg.params.protocolVersion : PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: "lumo-harness", version: VERSION },
        instructions: INSTRUCTIONS,
      });
    }
    if (msg.method === "ping") return rpcResult(id, {});
    if (UNSUPPORTED_METHODS.has(msg.method)) {
      // Ignore-without-error per spec: ack with an empty result.
      return rpcResult(id, {});
    }
    if (msg.method === "tools/list") {
      return rpcResult(id, {
        tools: toolsRegistry.map(({ name, description, inputSchema }) => ({
          name,
          description,
          inputSchema,
        })),
      });
    }
    if (msg.method === "tools/call") {
      const name = msg.params?.name;
      const tool = byName.get(name);
      if (!tool) return rpcError(id, -32602, `unknown tool: ${name}`);
      // NOTE: tool.run may be sync OR async (gate/metrics decorators make every
      // tool async in production). Await BEFORE toolResult: running toolResult on
      // a pending Promise stringifies it to "{}" (the empty-result bug).
      return (async () => {
        let result;
        try {
          result = await tool.run(msg.params?.arguments ?? {}, { apiFn, env });
        } catch (err) {
          return toolError(id, err);
        }
        return rpcResult(id, toolResult(result));
      })();
    }
    return rpcError(id, -32601, `method not found: ${msg.method ?? "(none)"}`);
  }

  stdin.setEncoding("utf8");
  for await (const chunk of stdin) {
    buffer += chunk;
    let idx;
    while ((idx = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        log(`[-32700] parse error: ${line.slice(0, 200)}`);
        stdout.write(rpcError(null, -32700, "parse error"));
        continue;
      }
      try {
        const out = handle(msg);
        if (out instanceof Promise) {
          const resolved = await out;
          if (resolved) stdout.write(resolved);
        } else if (out) {
          stdout.write(out);
        }
      } catch (err) {
        log(`dispatcher error: ${err?.stack || err}`);
      }
    }
  }
}
