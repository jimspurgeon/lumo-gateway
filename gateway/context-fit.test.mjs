// Run: node --test gateway/context-fit.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { CONTEXT_TOKENS, createContextFit, DEFAULT_BYTES_PER_TOKEN, MIN_OUTPUT_TOKENS } from "./context-fit.mjs";

const body = (bytes, extra = {}) => {
  const base = { model: "lumo-max", max_tokens: 32000, ...extra, pad: "" };
  const len = Buffer.byteLength(JSON.stringify(base));
  return JSON.stringify({ ...base, pad: "x".repeat(Math.max(0, bytes - len)) });
};
const ctxErr = (requested, input) => JSON.stringify({ error: { message: `This model's maximum context length is 262144 tokens. However, you requested ${requested} output tokens and your prompt contains at least ${input} input tokens, for a total of at least ${requested + input} tokens.`, type: "BadRequestError", code: 400 } });

test("a small prompt is left alone", () => {
  const f = createContextFit(), b = body(40000);
  assert.deepEqual(f.fit(b), { body: b, clamp: null });
});

test("a big prompt from an unknown session gets max_tokens cut with the conservative ratio", () => {
  const f = createContextFit();
  const r = f.fit(body(Math.round(245000 * DEFAULT_BYTES_PER_TOKEN)));
  assert.ok(r.clamp, "clamped");
  assert.equal(r.clamp.from, 32000);
  assert.equal(JSON.parse(r.body).max_tokens, r.clamp.to);
  assert.ok(r.clamp.est >= 245000, "the estimate errs high");
  assert.ok(r.clamp.to + r.clamp.est <= CONTEXT_TOKENS);
});

test("a learned session ratio gives an accurate estimate", () => {
  const f = createContextFit();
  // This session runs at 4.2 bytes/token: 997000 bytes was 237381 prompt tokens.
  f.learn(body(997000, { prompt_cache_key: "s1" }), 237381);
  assert.ok(Math.abs(f.ratioFor("s1") - 4.2) < 0.01);
  const r = f.fit(body(1020000, { prompt_cache_key: "s1" })); // about 242857 tokens
  assert.ok(r.clamp);
  assert.ok(r.clamp.est >= 242000 && r.clamp.est < 252000, String(r.clamp.est));
  assert.ok(r.clamp.to >= 10000, "keeps a useful reply budget, " + r.clamp.to);
  // The same bytes from an unknown session are estimated higher (conservative): here too high
  // to leave a useful reply, so the request goes out unchanged. A session's ratio is learned
  // from its earlier, smaller requests, so this only happens for the first request after a
  // proxy restart.
  assert.equal(f.fit(body(1020000)).clamp, null);
});

test("max_completion_tokens is cut together with max_tokens", () => {
  const r = createContextFit().fit(body(Math.round(245000 * DEFAULT_BYTES_PER_TOKEN), { max_completion_tokens: 32000 }));
  const d = JSON.parse(r.body);
  assert.equal(d.max_completion_tokens, d.max_tokens);
});

test("hopeless prompts, requests without max_tokens and non-JSON bodies pass through", () => {
  const f = createContextFit();
  for (const b of [body(Math.round(520000 * DEFAULT_BYTES_PER_TOKEN)), JSON.stringify({ model: "m" }), "not json", "[1]"]) {
    assert.deepEqual(f.fit(b), { body: b, clamp: null });
  }
});

test("learn ignores missing usage and bodies without a session key, and keeps at most 200 sessions", () => {
  const f = createContextFit();
  f.learn(body(1000), 500);
  f.learn(body(1000, { prompt_cache_key: "a" }), null);
  assert.equal(f.ratioFor("a"), DEFAULT_BYTES_PER_TOKEN);
  for (let i = 0; i < 201; i++) f.learn(body(1000, { prompt_cache_key: `k${i}` }), 250);
  assert.equal(f.ratioFor("k0"), DEFAULT_BYTES_PER_TOKEN, "oldest evicted");
  assert.ok(Math.abs(f.ratioFor("k200") - 4) < 0.1);
});

test("refit uses the larger of Lumo's lower bound and a discounted estimate", () => {
  const f = createContextFit();
  const b = body(Math.round(200000 * DEFAULT_BYTES_PER_TOKEN));
  const r = f.refit(ctxErr(32000, 240000), b);
  assert.ok(r.clamp.est >= 240000 + 512);
  assert.ok(r.clamp.to >= MIN_OUTPUT_TOKENS && r.clamp.to < 32000);
  assert.equal(JSON.parse(r.body).max_tokens, r.clamp.to);
});

test("refit declines other errors, garbage and cases with no useful room", () => {
  const f = createContextFit();
  assert.equal(f.refit(JSON.stringify({ error: { message: "other" } }), body(1000)), null);
  assert.equal(f.refit("not json", body(1000)), null);
  assert.equal(f.refit(ctxErr(32000, 240000), "not json"), null);
  assert.equal(f.refit(ctxErr(32000, 260700), body(1000)), null);
});

// ---------------------------------------------------------------------------
// Local history trim (LUMO_TRIM, default on): over-window bodies lose their
// oldest whole turns locally; no model request is ever spent on this.
// ---------------------------------------------------------------------------
const msgBody = (msgs, extra = {}) => JSON.stringify({ model: "lumo-max", max_tokens: 32000, ...extra, messages: msgs });
const turn = (n, chars) => [
  { role: "user", content: "q" + n + " " + "u".repeat(chars) },
  { role: "assistant", content: "a" + n + " " + "x".repeat(chars) },
];

test("an over-window body is trimmed locally: oldest turns dropped, system + last user kept", () => {
  const logs = [];
  const f = createContextFit({ log: (m) => logs.push(m) });
  const msgs = [{ role: "system", content: "sys " + "s".repeat(1000) }];
  for (let i = 1; i <= 120; i++) msgs.push(...turn(i, 3500));
  const big = msgBody(msgs);
  const r = f.fit(big);
  const d = JSON.parse(r.body);
  assert.ok(Array.isArray(d.messages));
  assert.equal(d.messages[0].role, "system", "system message kept");
  assert.deepEqual(d.messages[d.messages.length - 1], msgs[msgs.length - 1], "last user message kept");
  assert.ok(d.messages.length < msgs.length, "old turns dropped");
  assert.ok(logs.some((l) => /^trim model=lumo-max dropped=\d+ msgs saved=\d+c$/.test(l)));
  // Every kept user turn drags its assistant reply: no dangling halves.
  for (let i = 1; i < d.messages.length; i++) {
    if (d.messages[i].role === "assistant" && d.messages[i - 1].role !== "user")
      assert.fail(`dangling assistant at ${i}`);
    if (d.messages[i].role === "user" && d.messages[i + 1] && d.messages[i + 1].role !== "assistant")
      assert.fail(`dangling user at ${i}`);
  }
});

test("an under-window body is untouched by the trimmer", () => {
  const f = createContextFit({ log: () => {} });
  const b = msgBody([...turn(1, 50), { role: "user", content: "latest" }]);
  assert.deepEqual(f.fit(b), { body: b, clamp: null });
});

test("LUMO_TRIM=0 disables the trim (falls back to max_tokens clamp only)", () => {
  process.env.LUMO_TRIM = "0";
  try {
    const f = createContextFit({ log: () => {} });
    const msgs = [{ role: "system", content: "s".repeat(1000) }];
    for (let i = 1; i <= 120; i++) msgs.push(...turn(i, 3500));
    const big = msgBody(msgs);
    const r = f.fit(big);
    assert.equal(JSON.parse(r.body).messages.length, msgs.length, "no messages dropped");
  } finally { delete process.env.LUMO_TRIM; }
});
