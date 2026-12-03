// Run: node --test gateway/proxy-midstream.test.mjs
//
// Regression test for issue #213: a stream cut by Lumo mid-body (undici
// DOMException "terminated") used to surface to clients as a 500
// InternalServerError, because the catch block appended a 502/500 JSON tail to
// an already-open 200 SSE response. The fix closes the response cleanly when
// bytes have already flowed, so callers see a truncated stream and retry as a
// transient drop instead of choking on JSON-after-SSE.
//
// Same in-process pattern as proxy-integration.test.mjs (#50): env is in place
// before import, creds come from LUMO_TOKEN/LUMO_UID (no browser store), the
// stub upstream stays on loopback, and the server binds an OS-assigned
// ephemeral port. Ports 8790/4000 are never bound.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const JSON_HEADERS = { "content-type": "application/json" };
const CHAT_BODY = JSON.stringify({
  model: "lumo-max",
  stream: true,
  max_tokens: 100,
  messages: [{ role: "user", content: "hi" }],
});

// A stub Lumo that answers an SSE request with headers + one full data chunk,
// then destroys the socket mid-stream (the undici "terminated" shape): the
// response never reaches [DONE].
const cutter = await new Promise((resolve) => {
  const s = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(`data: ${JSON.stringify({ id: "cut", object: "chat.completion.chunk", model: "lumo-max", choices: [{ index: 0, delta: { role: "assistant", content: "par" } }] })}\n\n`);
    setTimeout(() => res.destroy(), 30);
  });
  s.listen(0, "127.0.0.1", () => resolve({ port: s.address().port, close: () => s.close() }));
});

process.env.CLAUDE_LUMO_STATE_DIR = mkdtempSync(join(tmpdir(), "lumo-midstream-state-"));
const LOG = join(process.env.CLAUDE_LUMO_STATE_DIR, "logs", "proxy.log");
process.env.LUMO_PROXY_LOG = LOG;
process.env.LUMO_TOKEN = "midstream-test-token";
process.env.LUMO_UID = "midstream-test-uid";

// Env-switchable upstream, so both stubs share one proxy module instance.
process.env.LUMO_UPSTREAM_BASE = `http://127.0.0.1:${cutter.port}`;
const { startServer } = await import("./proxy.mjs");
const server = await startServer(0);
const port = server.address().port;

async function chat(body = CHAT_BODY, path = "/chat/completions") {
  return fetch(`http://127.0.0.1:${port}${path}`, { method: "POST", headers: JSON_HEADERS, body });
}

async function readNewLog(timeoutMs = 1000) {
  for (let i = 0; ; i++) {
    let text = "";
    try { text = readFileSync(LOG, "utf8"); } catch { text = ""; }
    if (text.length > 0 || i === 49) return text;
    await new Promise((r) => setTimeout(r, timeoutMs / 50));
  }
}

test("mid-stream cut ends the response cleanly, not with a JSON error tail (#213)", async () => {
  const res = await chat();
  assert.equal(res.status, 200, "headers must have been forwarded as 200");
  const raw = await res.text();
  assert.ok(raw.includes('"par"'), "the partial chunk must have been delivered, got: " + JSON.stringify(raw));
  assert.ok(!/"lumo-proxy"/.test(raw), "no JSON error tail may follow the SSE data, got: " + JSON.stringify(raw));
  assert.ok(!raw.includes("[DONE]"), "stream must read as truncated, not completed");
  const log = await readNewLog();
  assert.match(log, /proxy error .*mid-stream.*closing cleanly/, "log line must record the clean close, got: " + log);
});

test.after(() => {
  cutter.close();
  server.close();
});
