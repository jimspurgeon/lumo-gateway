// Usage visibility for both Lumo model planes (gateway/docs/USAGE-AUDIT.md):
//
//   web plane (litellm/lumo-max, litellm/lumo-lite via the local bridge):
//     request-counted. The bridge's own per-day per-model counter (quota.mjs) is the
//     estimator; if Proton ever sends an authoritative wire count in the SSE stream,
//     proxy.mjs re-anchors quota from it and records the sighting here.
//   api plane (lumo-api/lumo-max, lumo-api/lumo-lite):
//     token-metered. There is no balance endpoint on the API plane (six endpoint
//     probes returned 404 on 2026-12-15), so cost is ESTIMATED locally from the
//     OpenAI-shaped usage object, and "remaining" needs a user-set anchor
//     (`node gateway/usage.mjs anchor 25.00` or LUMO_BALANCE_ANCHOR_USD).
//
// State files in the state dir (CLAUDE_LUMO_STATE_DIR else ~/.claude-lumo):
//   usage-web.json (written ONLY by the proxy):
//     { "observations": [{"t","model","used","remaining"}],
//       "wireSeen": { "<model>": <ms first seen> } }
//   usage-api.json (written by the OMP extension and this CLI):
//     { "ledgerDays": { "<YYYY-MM-DD>": { "<model>": {"in","cached","out","costUSD"} } },
//       "sessions": { "<sessionId>": {"started","costUSD","requests"} },
//       "anchor": { "usd": null, "month": "<YYYY-MM>", "setAt": null } }
//
// All writes are tmp-file + rename; web observations prune to 14 days, matching quota.
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// USD per 1M tokens. Cached input bills at the cache rate; completion includes
// reasoning tokens, billed at the output rate.
export const RATE_CARD = {
  "lumo-lite": { in: 0.25, cached: 0.03, out: 1.0 },
  "lumo-max": { in: 1.5, cached: 0.3, out: 5.0 },
};

export const OBSERVATION_PRUNE_DAYS = 14;

export function stateDir(env = process.env) {
  return env.CLAUDE_LUMO_STATE_DIR || join(homedir(), ".claude-lumo");
}

// Estimated cost in USD for one response's OpenAI-shaped usage object.
// Returns null for models without a rate card (never guess).
export function costOfUsage(model, usage = {}) {
  const card = RATE_CARD[model];
  if (!card || typeof usage.prompt_tokens !== "number" || typeof usage.completion_tokens !== "number") return null;
  const cached = usage.prompt_tokens_details?.cached_tokens ?? usage.cached_tokens ?? 0;
  const inTok = Math.max(0, usage.prompt_tokens - cached);
  return (inTok * card.in + cached * card.cached + usage.completion_tokens * card.out) / 1e6;
}

export function localDay(date) {
  const d = date ?? new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export function readStore(dir, name, fallback) {
  const file = join(dir, name);
  // Clone per call: callers mutate the returned store; sharing the module-level
  // fallback by reference would leak mutations across reads.
  const clone = () => structuredClone(fallback);
  try {
    if (!existsSync(file)) return clone();
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return { ...clone(), ...parsed };
    return clone();
  } catch {
    return clone();
  }
}

// Atomic replace: tmp file in the same dir, then rename (same-volume rename is atomic).
export function writeStore(dir, name, data) {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, name);
  const tmp = file + ".tmp-" + process.pid;
  writeFileSync(tmp, JSON.stringify(data));
  renameSync(tmp, file);
}

const EMPTY_WEB = { observations: [], wireSeen: {} };

export function readWebStore(dir) {
  return readStore(dir, "usage-web.json", EMPTY_WEB);
}

// One observation per post-charge snapshot. Called by the proxy, fire-and-forget;
// a corrupted store must never take a request down (caller wraps in try/catch).
export function recordWeb(dir, model, used, remaining, now = Date.now()) {
  const store = readWebStore(dir);
  store.observations.push({ t: now, model, used, remaining });
  const cutoff = new Date(now);
  cutoff.setDate(cutoff.getDate() - OBSERVATION_PRUNE_DAYS);
  const cut = cutoff.getTime();
  store.observations = store.observations.filter((o) => o.t > cut);
  writeStore(dir, "usage-web.json", store);
}

export function recordWireSeen(dir, model, fields, now = Date.now()) {
  const store = readWebStore(dir);
  store.wireSeen[model] = store.wireSeen[model] ?? now;
  writeStore(dir, "usage-web.json", store);
  return store;
}

const EMPTY_API = { ledgerDays: {}, sessions: {}, anchor: { usd: null, month: null, setAt: null } };

export function readApiStore(dir) {
  return readStore(dir, "usage-api.json", EMPTY_API);
}

export function recordApi(dir, { model, usage, sessionId, now = Date.now() }) {
  const cost = costOfUsage(model, usage);
  if (cost === null) return null;
  const store = readApiStore(dir);
  const day = localDay(new Date(now));
  const p = usage.prompt_tokens_details?.cached_tokens ?? usage.cached_tokens ?? 0;
  const entry = store.ledgerDays[day] ||= {};
  const m = entry[model] ||= { in: 0, cached: 0, out: 0, costUSD: 0 };
  m.in += Math.max(0, usage.prompt_tokens - p);
  m.cached += p;
  m.out += usage.completion_tokens;
  m.costUSD += cost;
  if (sessionId) {
    const s = store.sessions[sessionId] ||= { started: now, costUSD: 0, requests: 0 };
    s.costUSD += cost;
    s.requests += 1;
  }
  writeStore(dir, "usage-api.json", store);
  return cost;
}

export function setAnchor(dir, usd, now = new Date()) {
  const store = readApiStore(dir);
  // `usd` is the CURRENT remaining balance (user reads it off the dashboard).
  // Snapshot mtd at set time so later readouts subtract only spend accrued since:
  // remaining = usd - (mtdNow - mtdAtSet). Re-setting the anchor re-baselines.
  let mtd = 0;
  const month = localDay(now).slice(0, 7);
  for (const [day, models] of Object.entries(store.ledgerDays ?? {})) if (day.startsWith(month)) for (const m of Object.values(models)) mtd += m.costUSD ?? 0;
  store.anchor = { usd, month, setAt: now.toISOString(), mtdAtSet: mtd };
  writeStore(dir, "usage-api.json", store);
}

// Self-calibrating reset detector. Walks same-model consecutive observation pairs;
// any `used` drop is a reset event. Classification (nothing hardcoded — only what
// was observed):
//   cliff:   >=3 events whose LOCAL wall-clock times cluster within 45 min
//   rolling: >=3 unclustered drops, or `remaining` rising in quiet stretches
//   learning: <3 events
export function analyzeResets(obs, now = Date.now()) {
  const byModel = {};
  for (const o of obs) (byModel[o.model] ||= []).push(o);
  const out = {};
  for (const [model, list] of Object.entries(byModel)) {
    list.sort((a, b) => a.t - b.t);
    const events = [];
    for (let i = 1; i < list.length; i++) {
      if (list[i].used < list[i - 1].used) {
        events.push({ t: list[i].t, from: list[i - 1].used, to: list[i].used });
      }
    }
    // Rolling-window signature: remaining rises during quiet stretches without a
    // full collapse. Any remaining increase is a recovery signal.
    const recoveries = events.length;
    const eventsOut = events.map((e) => ({ ...e, local: new Date(e.t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false }) }));
    if (events.length < 3) {
      out[model] = { kind: "learning", events: eventsOut, text: "reset unknown (learning)" };
      continue;
    }
    // Cluster event TIMES-OF-DAY (minutes since local midnight, compared circularly —
    // cliff events recur ~24h apart on different days, so epoch gaps never cluster).
    // Events within 45 min of some member count toward the same bucket; the biggest
    // bucket wins.
    const mins = events.map((e) => { const d = new Date(e.t); return d.getHours() * 60 + d.getMinutes(); });
    let best = [];
    for (let i = 0; i < mins.length; i++) {
      const bucket = [mins[i]];
      for (let j = 0; j < mins.length; j++) {
        if (j === i) continue;
        const diff = Math.abs(mins[j] - mins[i]);
        if (Math.min(diff, 1440 - diff) <= 45) bucket.push(mins[j]);
      }
      if (bucket.length > best.length) best = bucket;
    }
    if (best.length >= 3) {
      best.sort((a, b) => a - b);
      const med = best[Math.floor(best.length / 2)];
      const hhmm = `${String(Math.floor(med / 60)).padStart(2, "0")}:${String(med % 60).padStart(2, "0")}`;
      out[model] = { kind: "cliff", events: eventsOut, text: `reset ~${hhmm} (observed ${best.length})` };
    } else {
      out[model] = { kind: "rolling", events: eventsOut, text: `rolling window (observed ${recoveries} recoveries)` };
    }
  }
  return out;
}

const fmtMoney = (x) => `$${x.toFixed(x < 0.001 && x > 0 ? 5 : 2)}`;

// Compact both-plane readout. Narrow-terminal safe; shared by the CLI and the OMP
// extension's /lumo-usage command.
export function renderReadout({ web, api, webLive, env = process.env, now = new Date() }) {
  const lines = [];
  const resets = analyzeResets(web.observations ?? []);
  lines.push("lumo usage");
  lines.push("web (requests/day, self-limit 500)");
  for (const model of ["lumo-lite", "lumo-max"]) {
    const m = webLive?.models?.[model];
    let used = 0, remaining = 500;
    if (m) { used = m.used; remaining = m.remaining; }
    else {
      const obs = (web.observations ?? []).filter((o) => o.model === model);
      if (obs.length) { const last = obs[obs.length - 1]; used = last.used; remaining = last.remaining; }
    }
    lines.push(`  ${model.padEnd(10)}${String(used).padStart(4)} used  ${String(remaining).padStart(4)} left   ${resets[model]?.text ?? "reset unknown (learning)"}`);
  }
  lines.push("api (usd, estimated)");
  const store = api ?? { ledgerDays: {}, sessions: {} };
  const today = localDay(now);
  const month = today.slice(0, 7);
  for (const model of ["lumo-lite", "lumo-max"]) {
    const dayEntry = store.ledgerDays?.[today]?.[model];
    const todayCost = dayEntry?.costUSD ?? 0;
    let mtd = 0;
    for (const [day, models] of Object.entries(store.ledgerDays ?? {})) if (day.startsWith(month)) mtd += models[model]?.costUSD ?? 0;
    let sess = "";
    if (store.sessions) {
      const s = Object.values(store.sessions).at(-1);
      if (s) sess = `  session ${fmtMoney(s.costUSD)}`;
    }
    lines.push(`  ${model.padEnd(10)}today ${fmtMoney(todayCost)}  mtd ${fmtMoney(mtd)}${sess}`);
  }
  const anchor = store.anchor ?? { usd: null, month: null };
  let mtdTotal = 0;
  for (const [day, models] of Object.entries(store.ledgerDays ?? {})) if (day.startsWith(month)) for (const m of Object.values(models)) mtdTotal += m.costUSD ?? 0;
  const envAnchor = env.LUMO_BALANCE_ANCHOR_USD != null ? Number(env.LUMO_BALANCE_ANCHOR_USD) : null;
  if (envAnchor != null) {
    lines.push(`  balance ~${fmtMoney(Math.max(0, envAnchor - mtdTotal))} remaining (env anchor ${fmtMoney(envAnchor)}, no live source)`);
  } else if (anchor.usd != null && anchor.month === month) {
    const mtdSince = Math.max(0, mtdTotal - (anchor.mtdAtSet ?? 0)); // anchors re-baseline at set time
    lines.push(`  balance ~${fmtMoney(Math.max(0, anchor.usd - mtdSince))} remaining (anchor ${fmtMoney(anchor.usd)} current, no live source)`);
  } else if (anchor.usd != null) {
    lines.push(`  anchor not set for ${month} (last set ${anchor.month})`);
  } else {
    lines.push("  balance: anchor not set (node gateway/usage.mjs anchor <usd>)");
  }
  if (!(web.wireSeen && Object.keys(web.wireSeen).length)) {
    lines.push("note: no authoritative wire limit payload seen — web counts are the bridge's own estimator");
  }
  return lines.join("\n");
}

async function fetchLiveQuota() {
  try {
    const r = await fetch("http://127.0.0.1:8790/quota", { signal: AbortSignal.timeout(2000) });
    if (r.ok) return await r.json();
  } catch { /* proxy down: fall back to observations */ }
  return null;
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  const dir = stateDir(env);
  if (argv[0] === "anchor") {
    const usd = Number(argv[1]);
    if (!Number.isFinite(usd)) { console.error("usage: node gateway/usage.mjs anchor <usd>"); process.exitCode = 1; return; }
    setAnchor(dir, usd);
    console.log(`anchor set: ${fmtMoney(usd)} for ${localDay().slice(0, 7)}`);
    return;
  }
  const web = readWebStore(dir);
  const hasObservations = web.observations.length > 0;
  const readout = renderReadout({ web, api: readApiStore(dir), env, webLive: await fetchLiveQuota() });
  if (hasObservations) console.log(readout);
  else console.log(readout + "\n(no observations — live numbers above come from :8790/quota; the proxy has not recorded usage-web.json observations yet)");
}

// CLI entry point. Skipped under node --test / when imported as a module.
const invoked = process.argv[1];
if (invoked && (invoked.endsWith("usage.mjs") || invoked.endsWith("usage"))) {
  main().catch((e) => { console.error(`lumo usage: ${e.message}`); process.exitCode = 1; });
}
