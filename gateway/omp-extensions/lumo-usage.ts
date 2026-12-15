// lumo-usage: OMP extension surfacing the lumo gateway's two model planes
// (docs/USAGE-AUDIT.md). Mechanism choice (A0): omp has no built-in provider usage
// for models.yml-configured providers, so this is a runtime extension:
//   - /lumo-usage  → compact side-by-side readout of both planes
//   - optional UsageProvider usage hook → feeds omp's native /usage + status line
// The extension reads the gateway's state stores directly (no subprocess, no repo-path
// coupling; the store shapes are pinned by gateway/usage.test.mjs). Web numbers come
// from usage-web.json + one localhost :8790/quota fetch per command invocation (never
// per keystroke); API numbers from usage-api.json.
//
// API-plane ledger capture: the `after_provider_response` hook carries only
// {status, headers, requestId, metadata} — no token counts. `assistant_message`
// fires once per finalized assistant message whose `message.usage` is the
// OpenAI-shaped {prompt_tokens, completion_tokens, prompt_tokens_details}; we record
// one ledger entry per lumo-api response there. If a future omp version drops usage
// from that event, capture silently stops and the readout prints only stored state.
//
// Cost arithmetic duplicated inline (~6 lines, same constants as gateway/usage.mjs):
// a runtime import of the repo module is deliberately avoided — omp's bundled loader
// makes absolute-path .mjs imports fragile. Rate card (USD per 1M tokens):
//   lumo-lite: input 0.25, cached 0.03, output 1.00
//   lumo-max:  input 1.50, cached 0.30, output 5.00
// completion includes reasoning tokens, billed at the output rate.
import { readFileSync, writeFileSync, renameSync, mkdirSync, existsSync } from "node:fs";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { homedir } from "node:os";
import { join } from "node:path";

type RateCard = { in: number; cached: number; out: number };
const RATE_CARD: Record<string, RateCard> = {
  "lumo-lite": { in: 0.25, cached: 0.03, out: 1.0 },
  "lumo-max": { in: 1.5, cached: 0.3, out: 5.0 },
};

// OpenAI-shaped usage object as it arrives from the provider (unvalidated).
type UsageLike = {
  prompt_tokens?: number;
  completion_tokens?: number;
  prompt_tokens_details?: { cached_tokens?: number };
  cached_tokens?: number;
};

// Stored shapes, pinned by gateway/usage.test.mjs.
type ApiStore = {
  ledgerDays: Record<string, Record<string, { in: number; cached: number; out: number; costUSD: number }>>;
  sessions: Record<string, { started: number; costUSD: number; requests: number }>;
  anchor: { usd: number | null; month: string | null; setAt: string | null; mtdAtSet?: number };
};
type WebObservation = { t: number; model: string; used: number; remaining: number };
type WebStore = { observations: WebObservation[]; wireSeen: Record<string, number> };

const EMPTY_API: ApiStore = { ledgerDays: {}, sessions: {}, anchor: { usd: null, month: null, setAt: null } };
const EMPTY_WEB: WebStore = { observations: [], wireSeen: {} };

function stateDir(): string {
  return process.env.CLAUDE_LUMO_STATE_DIR || join(homedir(), ".claude-lumo");
}

function readJson<T>(dir: string, name: string, fallback: T): T {
  try {
    if (!existsSync(join(dir, name))) return fallback;
    const parsed: unknown = JSON.parse(readFileSync(join(dir, name), "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return { ...fallback, ...parsed };
    return fallback;
  } catch {
    return fallback;
  }
}

function writeJson(dir: string, name: string, data: unknown): void {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, name);
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(data));
  renameSync(tmp, file);
}

function localDay(date = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())}`;
}

function isUsageLike(v: unknown): v is UsageLike {
  return typeof v === "object" && v !== null && ("prompt_tokens" in v || "completion_tokens" in v);
}

function costOfUsage(model: string, usage: UsageLike): number | null {
  const card = RATE_CARD[model];
  if (!card || typeof usage.prompt_tokens !== "number" || typeof usage.completion_tokens !== "number") return null;
  const cached = usage.prompt_tokens_details?.cached_tokens ?? usage.cached_tokens ?? 0;
  const inTok = Math.max(0, usage.prompt_tokens - cached);
  return (inTok * card.in + cached * card.cached + usage.completion_tokens * card.out) / 1e6;
}

// Record one API-plane ledger entry. Pure store logic mirrors recordApi in usage.mjs.
function recordApi(model: string, usage: UsageLike, sessionId: string | undefined, now = Date.now()): number | null {
  const cost = costOfUsage(model, usage);
  if (cost === null) return null;
  const dir = stateDir();
  const store = readJson<ApiStore>(dir, "usage-api.json", EMPTY_API);
  const day = localDay(new Date(now));
  const p = usage.prompt_tokens_details?.cached_tokens ?? usage.cached_tokens ?? 0;
  const dayEntry = store.ledgerDays[day] ?? {};
  const m = dayEntry[model] ?? { in: 0, cached: 0, out: 0, costUSD: 0 };
  m.in += Math.max(0, usage.prompt_tokens - p);
  m.cached += p;
  m.out += usage.completion_tokens;
  m.costUSD += cost;
  dayEntry[model] = m;
  store.ledgerDays[day] = dayEntry;
  if (sessionId) {
    const s = store.sessions[sessionId] ?? { started: now, costUSD: 0, requests: 0 };
    s.costUSD += cost;
    s.requests += 1;
    store.sessions[sessionId] = s;
  }
  writeJson(dir, "usage-api.json", store);
  return cost;
}

const fmtMoney = (x: number): string => `$${x.toFixed(x > 0 && x < 0.001 ? 5 : 2)}`;

// Is this response an API-plane (token-metered, ledger) model response? Web-plane
// models never reach the lumo-api provider; their ids are -web suffixed. Prefer the
// provider field when the event exposes it; fall back to model-id matching.
function isApiPlaneModel(message: { provider?: unknown; model?: unknown }): boolean {
  if (typeof message.provider === "string") return message.provider === "lumo-api";
  return typeof message.model === "string" && /^(lumo-lite|lumo-max)(?!-)/.test(message.model);
}

// Time-of-day reset detector, same classification as gateway/usage.mjs analyzeResets
// (kept in sync; pinned by the same tests).
function classifyResets(observations: WebObservation[]): Record<string, string> {
  const byModel: Record<string, WebObservation[]> = {};
  for (const o of observations ?? []) (byModel[o.model] ??= []).push(o);
  const out: Record<string, string> = {};
  for (const [model, list] of Object.entries(byModel)) {
    list.sort((a, b) => a.t - b.t);
    const events: number[] = [];
    for (let i = 1; i < list.length; i++) if (list[i].used < list[i - 1].used) events.push(list[i].t);
    if (events.length < 3) {
      out[model] = "reset unknown (learning)";
      continue;
    }
    const mins = events.map((t) => { const d = new Date(t); return d.getHours() * 60 + d.getMinutes(); });
    let best: number[] = [];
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
      out[model] = `reset ~${String(Math.floor(med / 60)).padStart(2, "0")}:${String(med % 60).padStart(2, "0")} (observed ${best.length})`;
    } else {
      out[model] = `rolling window (observed ${events.length} recoveries)`;
    }
  }
  return out;
}

function lastUsed(observations: WebObservation[], model: string): { used: number; remaining: number } {
  const obs = observations.filter((o) => o.model === model);
  if (obs.length === 0) return { used: 0, remaining: 500 };
  const last = obs[obs.length - 1];
  return { used: last.used, remaining: last.remaining };
}

function monthToDateSpend(api: ApiStore, model: string, month: string): number {
  let mtd = 0;
  for (const [day, models] of Object.entries(api.ledgerDays)) if (day.startsWith(month)) mtd += models[model]?.costUSD ?? 0;
  return mtd;
}

async function fetchLiveQuota(): Promise<Record<string, { used: number; remaining: number }> | null> {
  try {
    const r = await fetch("http://127.0.0.1:8790/quota", { signal: AbortSignal.timeout(2000) });
    if (!r.ok) return null;
    const body: unknown = await r.json();
    if (typeof body === "object" && body !== null && "models" in body) {
      return (body as { models: Record<string, { used: number; remaining: number }> }).models;
    }
    return null;
  } catch {
    return null; // proxy down: fall back to observations
  }
}

async function renderReadout(): Promise<string> {
  const dir = stateDir();
  const web = readJson<WebStore>(dir, "usage-web.json", EMPTY_WEB);
  const api = readJson<ApiStore>(dir, "usage-api.json", EMPTY_API);
  // Live web numbers: single localhost fetch, on command only. Falls back to the last
  // recorded observation when the proxy is down.
  const webLive = await fetchLiveQuota();
  const lines: string[] = [];
  const resets = classifyResets(web.observations);
  lines.push("lumo usage");
  lines.push("web (requests/day, self-limit 500)");
  for (const model of ["lumo-lite", "lumo-max"]) {
    const { used, remaining } = webLive?.[model] ?? lastUsed(web.observations, model);
    lines.push(`  ${model.padEnd(10)}${String(used).padStart(4)} used  ${String(remaining).padStart(4)} left   ${resets[model] ?? "reset unknown (learning)"}`);
  }
  lines.push("api (usd, estimated)");
  const today = localDay();
  const month = today.slice(0, 7);
  for (const model of ["lumo-lite", "lumo-max"]) {
    const todayCost = api.ledgerDays[today]?.[model]?.costUSD ?? 0;
    const mtd = monthToDateSpend(api, model, month);
    const sess = Object.values(api.sessions).at(-1);
    lines.push(`  ${model.padEnd(10)}today ${fmtMoney(todayCost)}  mtd ${fmtMoney(mtd)}${sess ? `  session ${fmtMoney(sess.costUSD)}` : ""}`);
  }
  const mtdTotal = ["lumo-lite", "lumo-max"].reduce((sum, m) => sum + monthToDateSpend(api, m, month), 0);
  const envAnchor = process.env.LUMO_BALANCE_ANCHOR_USD != null ? Number(process.env.LUMO_BALANCE_ANCHOR_USD) : null;
  if (envAnchor != null) lines.push(`  balance ~${fmtMoney(Math.max(0, envAnchor - mtdTotal))} remaining (env anchor ${fmtMoney(envAnchor)}, no live source)`);
  else if (api.anchor.usd != null && api.anchor.month === month) {
    const mtdSince = Math.max(0, mtdTotal - (api.anchor.mtdAtSet ?? 0)); // anchors re-baseline at set time
    lines.push(`  balance ~${fmtMoney(Math.max(0, api.anchor.usd - mtdSince))} remaining (anchor ${fmtMoney(api.anchor.usd)} current, no live source)`);
  }
  else if (api.anchor.usd != null) lines.push(`  anchor not set for ${month} (last set ${api.anchor.month})`);
  else lines.push("  balance: anchor not set (node gateway/usage.mjs anchor <usd>)");
  if (Object.keys(web.wireSeen).length === 0) {
    lines.push("note: no authoritative wire limit payload seen — web counts are the bridge's own estimator");
  }
  return lines.join("\n");
}

interface MessageLike {
  provider?: unknown;
  model?: unknown;
  usage?: unknown;
}

export default function (pi: ExtensionAPI) {
  pi.setLabel?.("lumo usage");

  pi.registerCommand("lumo-usage", {
    description: "Lumo usage: web requests/day + api estimated spend (both planes)",
    handler: async (_args: string, ctx: ExtensionContext) => {
      let text: string;
      try {
        text = await renderReadout();
      } catch (e) {
        text = `lumo usage: readout failed: ${e instanceof Error ? e.message : String(e)}`;
      }
      ctx.ui.notify(text, "info");
    },
  });

  // API-plane ledger capture: one entry per finalized lumo-api assistant message.
  // Wrapped so a broken store write never surfaces as an extension error per turn.
  pi.on("assistant_message", async (event: { message?: MessageLike }, ctx: ExtensionContext) => {
    try {
      const message = event.message;
      if (!message || !isApiPlaneModel(message) || !isUsageLike(message.usage)) return;
      recordApi(String(message.model), message.usage, ctx?.sessionManager?.getSessionId?.());
    } catch {
      // ledger is best-effort; never disturb the turn
    }
  });

  // Optional native /usage + status-line integration. registerProvider normally
  // requires model metadata; try the usage-only registration and drop it on failure —
  // /lumo-usage remains the guaranteed surface either way.
  try {
    // omp polls native /usage per provider id it knows from models.yml — "litellm"
    // (log evidence: Usage fetch requested providers:["litellm"]). Registering under
    // "litellm" plugs both planes into that panel; the command below stays as fallback.
    pi.registerProvider("litellm", {
      usage: {
        id: "lumo-gateway-usage",
        cacheVersion: "lumo-gateway-1",
        async fetchUsage() {
          const dir = stateDir();
          const web = readJson<WebStore>(dir, "usage-web.json", EMPTY_WEB);
          const api = readJson<ApiStore>(dir, "usage-api.json", EMPTY_API);
          const webLive = await fetchLiveQuota();
          const scope = { provider: "litellm" };
          const limits: Array<{ id: string; label: string; scope: { provider: string }; amount: { used: number; limit: number; unit: string } }> = [];
          for (const model of ["lumo-lite", "lumo-max"]) {
            const { used } = webLive?.[model] ?? lastUsed(web.observations, model);
            limits.push({ id: `web-${model}`, label: `lumo-${model} web req/day`, scope, amount: { used, limit: 500, unit: "requests" } });
          }
          const month = localDay().slice(0, 7);
          for (const model of ["lumo-lite", "lumo-max"]) {
            limits.push({ id: `api-${model}-usd`, label: `lumo-${model} api mtd usd`, scope, amount: { used: monthToDateSpend(api, model, month), limit: api.anchor.usd ?? 0, unit: "usd" } });
          }
          return { provider: "litellm", fetchedAt: Date.now(), limits };
        },
      },
    });
  } catch (e) {
    // omp rejected the usage-only registration; the command surface still stands.
    console.error(`lumo-usage: registerProvider skipped (${e instanceof Error ? e.message : String(e)})`);
  }
}
