// Protocol tests driven over in-memory streams — no process spawn, no network.
import { test } from "node:test";
import assert from "node:assert";
import { PassThrough } from "node:stream";
import { serve } from "../lib/protocol.mjs";
import { echoTool } from "../tools/echo.mjs";

async function drive(lines) {
  const client = new PassThrough(); // feeds the server
  const serverOut = new PassThrough();
  const chunks = [];
  const done = serve([echoTool], { stdin: client, stdout: serverOut, onLog: () => {} }).then(() =>
    Buffer.concat(chunks).toString("utf8")
  );
  serverOut.on("data", (c) => chunks.push(c));
  client.write(lines.join("\n") + "\n");
  client.end();
  return { out: await done, serverOut };
}

test("handshake echoes client protocolVersion and advertises tools", async () => {
  const { out } = await drive(['{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"desktop"}}}']);
  const res = JSON.parse(out.trim());
  assert.equal(res.id, 1);
  assert.equal(res.result.protocolVersion, "2025-06-18");
  assert.deepEqual(res.result.capabilities, { tools: {} });
  assert.equal(res.result.serverInfo.name, "lumo-harness");
  assert.ok(typeof res.result.instructions === "string" && res.result.instructions.length > 100, "model-facing instructions present");
  assert.ok(res.result.instructions.includes("write_chunked"), "instructions teach the chunked-write convention");
});

test("tools/list returns the registry", async () => {
  const { out } = await drive(['{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}']);
  const res = JSON.parse(out.trim());
  assert.equal(res.result.tools.length, 1);
  assert.equal(res.result.tools[0].name, "echo");
  assert.ok(res.result.tools[0].inputSchema.type);
});

test("tools/call dispatches and returns text content", async () => {
  const { out } = await drive(['{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"echo","arguments":{"text":"hi"}}}']);
  const res = JSON.parse(out.trim());
  assert.equal(res.result.content[0].text, "hi");
  assert.notEqual(res.result.isError, true);
});

test("notifications get no response", async () => {
  const { out } = await drive([
    '{"jsonrpc":"2.0","method":"notifications/initialized","params":{}}',
    '{"jsonrpc":"2.0","id":4,"method":"ping"}',
  ]);
  const lines = out.trim().split("\n");
  assert.equal(lines.length, 1);
  assert.equal(JSON.parse(lines[0]).id, 4);
});

test("malformed JSON yields -32700 and server continues", async () => {
  const { out } = await drive(["{not json", '{"jsonrpc":"2.0","id":5,"method":"ping"}']);
  const lines = out.trim().split("\n");
  assert.equal(JSON.parse(lines[0]).error.code, -32700);
  assert.equal(JSON.parse(lines[1]).id, 5);
});

test("unknown method yields -32601", async () => {
  const { out } = await drive(['{"jsonrpc":"2.0","id":6,"method":"wat/now"}']);
  assert.equal(JSON.parse(out.trim()).error.code, -32601);
});

test("unsupported capability requests ack empty without error", async () => {
  const { out } = await drive(['{"jsonrpc":"2.0","id":7,"method":"resources/list","params":{}}']);
  const res = JSON.parse(out.trim());
  assert.deepEqual(res.result, {});
});

test("tool throw -> isError true, server survives", async () => {
  const throwing = { ...echoTool, name: "boom", run() { throw new Error("kaputt"); } };
  const client = new PassThrough();
  const serverOut = new PassThrough();
  const chunks = [];
  serverOut.on("data", (c) => chunks.push(c));
  const done = serve([throwing], { stdin: client, stdout: serverOut, onLog: () => {} });
  client.write('{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"boom","arguments":{}}}\n');
  client.write('{"jsonrpc":"2.0","id":2,"method":"ping"}\n');
  client.end();
  await done;
  const lines = Buffer.concat(chunks).toString("utf8").trim().split("\n");
  const first = JSON.parse(lines[0]);
  assert.equal(first.result.isError, true);
  assert.equal(first.result.content[0].text, "kaputt");
  assert.equal(JSON.parse(lines[1]).id, 2);
});

test("async tool result (decorated registry) returns text, not {}", async () => {
  // Regression: the production wiring (harness-server.mjs) wraps every tool with
  // async decorators before serve(). toolResult() used to stringify the pending
  // Promise, so EVERY call returned the literal text "{}". Sync-path tests missed
  // it because they passed unwrapped tools.
  const asyncEcho = {
    ...echoTool,
    name: "async_echo",
    async run({ text }) { return text; },
  };
  const client = new PassThrough();
  const serverOut = new PassThrough();
  const chunks = [];
  serverOut.on("data", (c) => chunks.push(c));
  const done = serve([asyncEcho], { stdin: client, stdout: serverOut, onLog: () => {} });
  client.write('{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"async_echo","arguments":{"text":"real result"}}}\n');
  client.end();
  await done;
  const res = JSON.parse(Buffer.concat(chunks).toString("utf8").trim());
  assert.equal(res.id, 1);
  assert.equal(res.result.content[0].text, "real result");
  assert.notEqual(res.result.isError, true);
});

test("async throwing tool surfaces isError through the same path", async () => {
  const asyncBoom = {
    ...echoTool,
    name: "async_boom",
    async run() { throw new Error("async kaputt"); },
  };
  const client = new PassThrough();
  const serverOut = new PassThrough();
  const chunks = [];
  serverOut.on("data", (c) => chunks.push(c));
  const done = serve([asyncBoom], { stdin: client, stdout: serverOut, onLog: () => {} });
  client.write('{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"async_boom","arguments":{}}}\n');
  client.write('{"jsonrpc":"2.0","id":2,"method":"ping"}\n');
  client.end();
  await done;
  const lines = Buffer.concat(chunks).toString("utf8").trim().split("\n");
  assert.equal(JSON.parse(lines[0]).result.content[0].text, "async kaputt");
  assert.equal(JSON.parse(lines[0]).result.isError, true);
  assert.equal(JSON.parse(lines[1]).id, 2); // server survived
});
