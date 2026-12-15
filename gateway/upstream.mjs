// Upstream request seam for the Lumo proxy (audit §3, task 5a).
// Extracted verbatim from proxy.mjs so it can be tested without listening on
// a port, hitting the network, or touching the Firefox credential database:
// every dependency (fetch, credentials, logging, sleep, timeouts) is injected
// through createUpstream().
import { createHash } from "node:crypto";
import { credLabel, isUsableLogin, readAllLumoCredentials, readLumoCredentials } from "./creds.mjs";
import { localDay } from "./quota.mjs";

// Waits for the first byte of the upstream response before anything is
// streamed to the client (default 240s, overridable via LUMO_FIRST_BYTE_MS).
export const DEFAULT_FIRST_BYTE_MS = 240000;

const jsonError = (status, message) =>
  new Response(JSON.stringify({ error: { message } }), { status, headers: { "content-type": "application/json" } });

// Creates the upstream(path, method, body, headers) function the proxy uses:
// - injects the Lumo login (Bearer token + x-pm-uid) from credsRef.current,
//   lazily (re-)reading credentials via readCreds() when absent;
// - retries connection errors, 429 (honouring Retry-After, max 30s), 5xx and
//   no-first-byte timeouts (2 retries, backoff);
// - on a 401, walks every candidate login from readAllCreds() (all browsers and
//   profiles, most recent first), skipping tokens already known bad in this
//   process, retrying the request with each until one is not rejected; only when
//   all are rejected does it poll the cookie stores for a rotated login (#210);
// - never logs or errors token values (only sources and counts).
export function createUpstream({
  fetchFn = fetch,
  // Optional post-charge observer (usage visibility, gateway/usage.mjs): called with
  // the post-charge quota snapshot values after every wire attempt. Must never throw
  // or block; wired fire-and-forget at proxy.mjs.
  onCharge = null,
  credsRef = { current: null },
  readCreds,
  readAllCreds,
  log = () => {},
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  firstByteMs = Number(process.env.LUMO_FIRST_BYTE_MS || DEFAULT_FIRST_BYTE_MS),
  upstreamBase = "https://lumo.proton.me/api/ai/v1",
  quota = null, // gateway/quota.mjs instance: per-day per-model wire counter + budget gate
  sha256 = (s) => createHash("sha256").update(s).digest("hex"),
} = {}) {
  // In-flight dedupe (LUMO_DEDUPE, default on): concurrent identical chat requests
  // share one fetch promise. Sequential requests are never coalesced.
  const dedupe = process.env.LUMO_DEDUPE !== "0";
  const inflight = new Map();
  // Completed-response memo (LUMO_MEMO, default on, LUMO_MEMO_TTL_MS default 60s):
  // a client retry storm (e.g. omp retrying ECONNRESET after the response already
  // arrived) resends a byte-identical body; each resend is a fresh paid wire request.
  // Memoizing completed responses collapses the storm to one request. Safe because
  // chat history grows monotonically: a byte-identical request body is necessarily
  // a retry of the same turn, never a genuinely new one. The TTL bounds staleness.
  // Only COMPLETED responses are stored (collected after the body ends, never
  // mid-stream); joining an in-flight request stays dedupe's job.
  const memoOn = process.env.LUMO_MEMO !== "0";
  const memoTtl = Number(process.env.LUMO_MEMO_TTL_MS || 60000);
  const memoMaxBytes = Number(process.env.LUMO_DEDUPE_MAX_BYTES || 2097152);
  const memo = new Map(); // sha256 key -> { status, headers, chunks, at }
  const MEMO_MAX_ENTRIES = 64;
  const streamChunks = (chunks) => new ReadableStream({
    start(ctrl) { for (const c of chunks) ctrl.enqueue(c.slice()); ctrl.close(); },
  });
  const injectedAll = !!readAllCreds;
  // Callers that inject only readCreds (single login) get a one-element candidate list.
  if (!readAllCreds) readAllCreds = readCreds
    ? () => { const c = readCreds(); return c ? [c] : []; }
    : (() => {
      // Skip notices (e.g. app-bound Chrome cookies) repeat on every poll read: log each once.
      const said = new Set();
      const once = (m) => { if (!said.has(m)) { said.add(m); log(m); } };
      return () => readAllLumoCredentials({ log: once });
    })();
  // Startup/lazy pick: env or login.json short-circuit; browsers are scanned only without them.
  if (!readCreds) readCreds = injectedAll ? () => readAllCreds()[0] ?? null : () => readLumoCredentials();
  const bad = new Set(); // tokens Lumo has rejected with 401 in this process
  const exhaust429Logged = new Set(); // models already told about a blocked budget today
  let lastChecked = []; // browser labels scanned by the latest candidate read
  let lastTried = 0; // candidates tried by the latest full recovery

  // Untried, not-known-bad candidates, best first (de-duplicated by token).
  const freshCandidates = () => {
    const list = readAllCreds() ?? [];
    if (list.checked) lastChecked = list.checked;
    const seen = new Set();
    return list.filter((c) => c && c.token && !bad.has(c.token) && !seen.has(c.token) && seen.add(c.token));
  };

  const SESSION_DIED = "Log in to lumo.proton.me in any supported browser (keep the tab open), or set LUMO_TOKEN/LUMO_UID in ~/.claude-lumo/.env — see README 'Session died' section.";
  const rotationError = () => {
    const where = lastChecked.length ? lastChecked.join(", ") : "your browsers";
    return jsonError(401, `lumo-proxy: Lumo rejected every saved login (tried ${lastTried} candidate login(s); checked: ${where}). ` +
      "Lumo probably rotated its login and the browser hasn't flushed the new cookie yet. " +
      "Reload the lumo.proton.me tab in your browser and retry. " + SESSION_DIED);
  };

  // Polls the cookie stores for a login not yet rejected (cookie rotation: the
  // browser's cookie DB can lag minutes behind its in-memory cookie).
  async function pollForRotation() {
    const deadline = Date.now() + Number(process.env.LUMO_AUTH_REFRESH_WAIT_MS || 180000);
    let cands = [];
    for (let i = 1; !cands.length && Date.now() < deadline; i++) {
      await sleep(Math.min(5000 * i, 15000));
      cands = freshCandidates();
    }
    log(`401 from Lumo; rotated-cookie poll ${cands.length ? `found new token (${credLabel(cands[0])})` : "timed out"}`);
    return cands;
  }

  return async function upstream(path, method, body, headers) {
    // Daily-budget bookkeeping, keyed by the request's model ("-": unparsable body).
    // Every outgoing fetch attempt for POST /chat* is charged here (the wire truth),
    // before any retry logic decides what else happens.
    let model = null;
    if (quota && method === "POST" && path.startsWith("/chat")) {
      try { model = JSON.parse(body)?.model || "-"; } catch { model = "-"; }
      if (quota.enforce !== false && quota.isExhausted(model)) {
        // One log line per model per day, even if every request gets blocked.
        const onceKey = `${localDay()}:${model}`;
        const firstToday = !exhaust429Logged.has(onceKey);
        if (firstToday) exhaust429Logged.add(onceKey);
        const snap = quota.snapshot();
        const used = snap.models[model]?.used ?? 0;
        if (firstToday) log(`quota ${model} blocked: internal reserve exhausted (${used}/${snap.reserveLimit} of server limit ${snap.limit}); no request sent (one line per model per day)`);
        const reset = new Date(); reset.setHours(24, 0, 0, 0);
        return new Response(JSON.stringify({
          error: {
            message: `Lumo daily request budget for '${model}' is exhausted (${used}/${snap.reserveLimit} internal reserve of ${snap.limit}). Resets at ${reset.toISOString()}. Bridge requests for this model are blocked until then — use lumo-api/lumo-* models, or run \`lumo-gateway quota --clear\` if this 429 was transient.`,
            type: "daily_limit",
          },
        }), { status: 429, headers: { "content-type": "application/json", "retry-after": String(Math.max(1, Math.ceil((reset - Date.now()) / 1000))) } });
      }
    }
    // walk: set while THIS request owns the 401 recovery (credsRef.authPoll is its
    // promise; concurrent 401s await it instead of reading the cookie stores again).
    let walk = null, joined = false, followedCurrent = false, rejoins = 0;
    const finishWalk = (winner) => {
      if (!walk) return;
      walk.resolve(winner);
      if (credsRef.authPoll === walk.promise) delete credsRef.authPoll;
      walk = null;
    };
    try {
      for (let attempt = 0; ;) {
        if (!walk && !credsRef.current) credsRef.current = readCreds();
        const creds = walk ? walk.current : credsRef.current;
        if (!creds) return jsonError(401, "lumo-proxy: no Lumo login found in any browser. " + SESSION_DIED);
        let res;
        // A login already rejected, or one that cannot go in a header (a mis-decrypted
        // cookie), is never sent: it is handled exactly like a 401 from Lumo.
        const unusable = !isUsableLogin(creds);
        if (unusable || bad.has(creds.token)) {
          if (unusable) log(`login from ${credLabel(creds)} is not a valid header value; skipped`);
          res = new Response(null, { status: 401 });
        } else try {
          // One wire attempt: inject the login, send it, wait for the first body chunk
          // under the first-byte deadline. Shared promise when an identical request is
          // already in flight (dedupe); both callers get the same Response.
          const sendOnce = async () => {
            const ac = new AbortController();
            const timer = setTimeout(() => ac.abort(new Error(`no response from Lumo within ${firstByteMs / 1000}s`)), firstByteMs);
            try {
              if (model !== null) {
                quota.charge(model); // every outgoing chat attempt counts
                if (onCharge) {
                  // Fire-and-forget usage observation; a failed store write must never
                  // fail (or delay) the request.
                  try { const snap = quota.snapshot().models[model]; if (snap) onCharge(model, snap.used, snap.remaining); } catch {}
                }
              }
              const r = await fetchFn(upstreamBase + path, { method, body, signal: ac.signal, headers: { ...headers, authorization: `Bearer ${creds.token}`, "x-pm-uid": creds.uid } });
              if (r.ok && r.body) {
                // Wait for the first body chunk under the same deadline, so a request that Lumo
                // accepted but never starts answering is retried before anything reaches the client.
                const reader = r.body.getReader();
                const first = await reader.read();
                const rest = new ReadableStream({
                  start(ctrl) { if (!first.done) ctrl.enqueue(first.value); else ctrl.close(); },
                  async pull(ctrl) { const { done, value } = await reader.read(); if (done) ctrl.close(); else ctrl.enqueue(value); },
                  cancel(rr) { reader.cancel(rr); },
                });
                return new Response(first.done ? null : rest, { status: r.status, headers: r.headers });
              }
              return r;
            } finally { clearTimeout(timer); }
          };
          if (model !== null && dedupe) {
            // Memo/dedupe key includes path and method: only /chat* bodies flow here,
            // but a distinct path must never share an entry.
            const key = sha256(`${method}\n${path}\n${model}\n${body}`);
            // Completed-response memo: serve a retry storm from cache without a wire request.
            if (memoOn) {
              const hit = memo.get(key);
              if (hit) {
                if (Date.now() - hit.at < memoTtl) {
                  log(`memo: serving cached ${model} response (age ${Math.round((Date.now() - hit.at) / 1000)}s)`);
                  return new Response(streamChunks(hit.chunks), { status: hit.status, headers: new Headers(hit.headers) });
                }
                memo.delete(key);
              }
            }
            const pending = inflight.get(key);
            if (pending) {
              log(`dedupe: coalescing duplicate ${model} chat request`);
              // Followers get their OWN fresh tee() branch of the entry's still-unread
              // remainder: a Response can only be consumed once, and two followers reading
              // the same branch would double-read it (500 "Body is unusable"). The read
              // and replenish happen synchronously in the event loop, so no interleaving.
              // Await the entry's PROMISE, not the entry object (not thenable).
              const { status, headers } = await pending.promise;
              // A bodyless response (some error replies) has no branch to tee; every
              // follower gets an empty body with the shared status/headers.
              if (pending.rest) {
                const [mine2, rest2] = pending.rest.tee();
                pending.rest = rest2;
                res = new Response(mine2, { status, headers: new Headers(headers) });
              } else res = new Response(null, { status, headers: new Headers(headers) });
            } else {
              const entry = { promise: null, rest: null };
              entry.promise = (async () => {
                const r = await sendOnce();
                const hs = {};
                r.headers.forEach((v, k) => { hs[k] = v; });
                let mine = null; // the leader's own branch (null when the body is empty)
                if (r.body) {
                  // Keep ONE unread branch on the entry; every follower tees its own
                  // pair off it, so any number of callers each get their own body.
                  // The leader keeps the first branch; the memo collector reads its own
                  // dedicated tee of the follower branch (a tee branch buffers, so a
                  // slow collector never blocks the followers; only fully completed
                  // bodies are ever stored — collection drains after the body ends).
                  const [leaderBranch, rest] = r.body.tee();
                  mine = leaderBranch;
                  let collector = null;
                  if (memoOn && r.ok) {
                    // Only successful responses are memoized: a failed first attempt
                    // (429/5xx/401) must fall through to the internal retry ladder
                    // below, never poison the cache for the TTL.
                    [collector, entry.rest] = rest.tee();
                  } else entry.rest = rest;
                  if (collector) {
                    void (async () => {
                      try {
                        const chunks = [];
                        let bytes = 0;
                        const rdr = collector.getReader();
                        for (;;) {
                          const { done, value } = await rdr.read();
                          if (done) break;
                          bytes += value.byteLength;
                          chunks.push(value);
                        }
                        if (bytes <= memoMaxBytes) {
                          memo.set(key, { status: r.status, headers: hs, chunks, at: Date.now() });
                          if (memo.size > MEMO_MAX_ENTRIES) {
                            let oldest = null;
                            for (const e of memo.values()) if (!oldest || e.at < oldest.at) oldest = e;
                            if (oldest) { for (const [k, v] of memo) if (v === oldest) { memo.delete(k); break; } }
                          }
                        }
                      } catch { /* abandoned body: nothing to memo */ }
                    })();
                  }
                }
                // Resolves to the shared descriptor; the leader and each follower build
                // their own Response from their own tee branch.
                return { status: r.status, headers: hs, leader: mine };
              })();
              inflight.set(key, entry);
              try {
                const d = await entry.promise;
                res = new Response(d.leader, { status: d.status, headers: new Headers(d.headers) });
              } finally { inflight.delete(key); }
            }
          } else res = await sendOnce();
        } catch (e) {
          if (e instanceof TypeError && /ByteString|header/i.test(String(e.message))) {
            // Not a network failure: fetch refused the login itself. Reject it like a 401.
            // (e.message is not logged: undici can quote the offending header value.)
            log(`login from ${credLabel(creds)} could not be sent as a header; skipped`);
            res = new Response(null, { status: 401 });
          } else if (attempt < 2) { attempt++; log(`${e.name === 'AbortError' || /no response/.test(String(e.message)) ? 'no first byte' : 'connection error'}, retry ${attempt}: ${e.message}`); await sleep(1500 * attempt); continue; }
          else return jsonError(502, `lumo-proxy: connection error: ${e.message}`);
        }

        if (res.status === 403) {
          // Lumo answers some stale or restricted logins with a 403 policy_rejection instead of a
          // 401. Treat that like a rejected login so the other candidate logins get tried.
          const body = await res.clone().text().catch(() => "");
          if (/blocked_by_policy|policy_rejection/.test(body)) { await res.text().catch(() => {}); res = new Response(null, { status: 401 }); }
        }
        if (res.status === 401) {
          bad.add(creds.token);
          if (!walk) {
            if (joined) { await res.text().catch(() => {}); return rotationError(); }
            const cur = credsRef.current;
            if (!followedCurrent && cur && cur.token !== creds.token && !bad.has(cur.token)) {
              // This request went out with an older login while another request's walk
              // already adopted a new one: retry with that instead of rescanning.
              followedCurrent = true; await res.text().catch(() => {}); continue;
            }
            if (credsRef.authPoll) {
              // Another request is already walking the candidates: share its result.
              joined = true; await res.text().catch(() => {});
              const winner = await credsRef.authPoll;
              if (winner === undefined && rejoins++ < 1) {
                // The owner stopped on a connection error without settling on a login:
                // nothing was adopted, so recover on our own (once).
                joined = false; continue;
              }
              if (!winner || bad.has(winner.token)) return rotationError();
              credsRef.current = winner; continue;
            }
            // Become the owner of the recovery (set synchronously, before any await).
            let resolve;
            const promise = new Promise((r) => { resolve = r; });
            credsRef.authPoll = promise;
            walk = { promise, resolve, queue: null, tried: 0, polled: false, current: creds, prevUid: creds.uid };
            await res.text().catch(() => {});
            walk.queue = freshCandidates();
            log(`401 from Lumo (${credLabel(creds)}); ${walk.queue.length} other candidate login(s) to try`);
          } else {
            await res.text().catch(() => {});
            log(`401 from Lumo (${credLabel(creds)}); candidate rejected`);
          }
          let next = walk.queue.shift();
          if (!next && !walk.polled) {
            walk.polled = true;
            walk.queue = await pollForRotation();
            next = walk.queue.shift();
          }
          if (!next) {
            lastTried = walk.tried + 1;
            finishWalk(null);
            return rotationError();
          }
          walk.tried++; walk.current = next; continue;
        }

        if (walk) {
          // The candidate was accepted (or failed for a non-auth reason, which says
          // nothing against the login): adopt it and release any waiters.
          const winner = walk.current;
          if (winner !== credsRef.current) log(`401 recovered: using new token from ${credLabel(winner)} after ${walk.tried} candidate(s)`);
          // Every browser's login is tried (user decision, #210), so the adopted one may
          // belong to a different Lumo account; say so (label only, never uid or token).
          if (winner.uid !== walk.prevUid) log(`401 recovered: the login from ${credLabel(winner)} is a different Lumo account than the previous one`);
          credsRef.current = winner;
          finishWalk(winner);
        }
        if (res.status === 429 && model !== null) {
          // Upstream 429 is read as daily-limit proximity: mark the model exhausted so
          // this and later requests stop spending retries on it today.
          quota.setExhausted(model);
          log(`quota ${model} upstream 429 — treating as daily-limit proximity; blocking for today`);
          await res.text().catch(() => {});
          return jsonError(429, `lumo-proxy: Lumo returned 429 for '${model}' — daily request budget likely near its limit; no further bridge requests for this model today. Use lumo-api/lumo-* models.`);
        }
        if (res.status === 429 && attempt < 2) {
          attempt++;
          await res.text().catch(() => {});
          const wait = Math.min(Number(res.headers.get("retry-after")) * 1000 || 5000 * attempt, 30000);
          log(`upstream 429, retry ${attempt} in ${wait / 1000}s`); await sleep(wait); continue;
        }
        if (res.status >= 500 && attempt < 2) { attempt++; await res.text().catch(() => {}); log(`upstream ${res.status}, retry ${attempt}`); await sleep(1500 * attempt); continue; }
        return res;
      }
    } finally {
      // Any exit while still owning the walk (connection errors): release waiters with
      // "no result" so they never hang. An untested candidate is never handed out and
      // never written to credsRef.current.
      finishWalk(undefined);
    }
  };
}
