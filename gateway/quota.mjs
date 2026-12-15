// Persisted per-day per-model request counter for the Lumo web plane.
// Proton meters Lumo web accounts at roughly 1000 requests/day/model (per-request,
// daily reset — Proton support, approximate), fully separate from the token-metered
// lumo-api plane. Every wire attempt to /chat* goes through upstream.mjs, which
// calls charge() before each fetch; headroom surfaces at GET /quota and via
// `lumo-gateway quota`.
//
// State file: <CLAUDE_LUMO_STATE_DIR>/quota.json
//   { "days": { "<YYYY-MM-DD>": { "<model>": n } }, "exhausted": { "<model>": "<date>" } }
// A corrupt file starts fresh (one log line, never a crash).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const QUOTA_PRUNE_DAYS = 14;

// Local calendar day, YYYY-MM-DD. Quota windows are local midnights, matching
// how a human reads "used N today".
export function localDay(date) {
  const d = date ?? new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

// Next local midnight as an ISO instant (when the counters roll over).
export function nextMidnightISO(date) {
  const d = new Date(date);
  d.setHours(24, 0, 0, 0);
  return d.toISOString();
}

export function createQuota({
  dir,
  log = () => {},
  now = () => new Date(),
  // serverLimit (LUMO_DAILY_LIMIT, default 1000): the real upstream cap — documentation
  // surface only (snapshot, `lumo-gateway quota`).
  // reserveLimit (LUMO_RESERVE_LIMIT, default 500): the INTERNAL gate enforced here, so
  // automated bridge traffic can never spend the second half of the server's ~1000/day —
  // the rest is reserved for human web conversations. Both reset at local midnight,
  // matching the upstream daily reset observed on this machine (captured server 429:
  // "Resets at 05:00Z" = midnight US Eastern = local midnight here).
  limit = Number(process.env.LUMO_DAILY_LIMIT || 1000),
  reserveLimit = Number(process.env.LUMO_RESERVE_LIMIT || 500),
  enforce = process.env.LUMO_DAILY_ENFORCE !== "0",
  warnPct = Number(process.env.LUMO_QUOTA_WARN_PCT || 80),
} = {}) {
  const file = join(dir, "quota.json");
  let warned = new Set(); // models that already got today's 80% line
  let wireModels = new Set(); // models re-anchored from an authoritative wire count

  const load = () => {
    try {
      if (!existsSync(file)) return { days: {}, exhausted: {} };
      const d = JSON.parse(readFileSync(file, "utf8"));
      return { days: d.days ?? {}, exhausted: d.exhausted ?? {} };
    } catch (e) {
      log(`quota: unreadable state file ${file} (${e.message}); starting fresh`);
      return { days: {}, exhausted: {} };
    }
  };
  let state = load();

  const persist = () => {
    try {
      mkdirSync(dir, { recursive: true });
      // Keep only the last 14 days; older entries are dead weight.
      const cutoff = new Date(now()); cutoff.setDate(cutoff.getDate() - QUOTA_PRUNE_DAYS);
      const cut = localDay(cutoff);
      for (const day of Object.keys(state.days)) if (day < cut) delete state.days[day];
      writeFileSync(file, JSON.stringify(state));
    } catch (e) { log(`quota: could not persist ${file}: ${e.message}`); }
  };

  const usedToday = (model) => state.days[localDay(now())]?.[model] ?? 0;

  return {
    limit,
    reserveLimit,
    enforce,
    // Counts one outgoing wire attempt. Logs the 80% line once per model per day.
    charge(model) {
      const day = localDay(now());
      const days = (state.days[day] ||= {});
      days[model] = (days[model] ?? 0) + 1;
      if (warned.has(model)) return persist();
      if (days[model] >= (reserveLimit * warnPct) / 100) {
        warned.add(model);
        log(`quota ${model} ${days[model]}/${reserveLimit} (${Math.floor((days[model] / reserveLimit) * 100)}%) — internal reserve limit approaching`);
      }
      persist();
    },
    // Re-anchor from an authoritative wire count (proxy.mjs SSE sniff). Sets today's
    // counter to the wire value whenever they disagree in either direction (a higher
    // wire count corrects undercounting from retries/401 candidates; a lower one means
    // the upstream reset happened). Models re-anchored from the wire get wire:true.
    reconcile(model, wireUsed) {
      const day = localDay(now());
      const days = (state.days[day] ||= {});
      if (wireUsed === (days[model] ?? 0)) return false;
      days[model] = wireUsed;
      wireModels.add(model);
      warned.delete(model);
      persist();
      return true;
    },
    isExhausted(model) {
      return state.exhausted[model] === localDay(now()) || usedToday(model) >= reserveLimit;
    },
    // Sticky set per model per day (cleared by the day rolling over or quota --clear).
    setExhausted(model) {
      state.exhausted[model] = localDay(now());
      persist();
    },
    // Escape hatch for a false 429 (`lumo-gateway quota --clear`).
    clearExhausted() {
      state.exhausted = {};
      persist();
    },
    snapshot() {
      const t = now();
      const models = {};
      for (const [model, n] of Object.entries(state.days[localDay(t)] ?? {})) {
        models[model] = { used: n, remaining: Math.max(0, reserveLimit - n), exhausted: state.exhausted[model] === localDay(t) || n >= reserveLimit, wire: wireModels.has(model) };
      }
      for (const model of Object.keys(state.exhausted)) {
        if (!models[model]) models[model] = { used: 0, remaining: reserveLimit, exhausted: state.exhausted[model] === localDay(t), wire: wireModels.has(model) };
      }
      return { limit, reserveLimit, enforce, day: localDay(t), resetAt: nextMidnightISO(t), models };
    },
  };
}
