# Lumo gateway quota / usage audit (Part B) — 2026-12-15

Scope: is the self-imposed web-plane counter (`gateway/quota.mjs`) correct — per-model,
charged once per billable wire attempt, persisted, reset properly — and how does it
relate to Proton's own accounting? Companion deliverables: `gateway/usage.mjs`
(both-plane readout + self-calibrating reset detector), `gateway/omp-extensions/lumo-usage.ts`
(OMP `/lumo-usage` command), `gateway/probe-reset.ps1` (candidate-boundary probe).

## Findings

| Question | Answer | Evidence |
|---|---|---|
| Per-model? | YES | `state.days[YYYY-MM-DD][model]` (quota.mjs charge()/snapshot(); live quota.json: `days["2026-12-15"].lumo-lite = 36`, `.lumo-max = 2`) |
| Charged on every wire request incl. tool rounds? | YES — one charge point | `quota.charge(model)` inside `sendOnce()` (upstream.mjs:163), the single outgoing-fetch seam; tool-loop follow-ups are ordinary requests (proxy.log 2026-12-15 21:16–21:17Z rows: 15 harness tool-loop requests, +1 each) |
| Dedupe followers / memo hits charged? | NO (correct) | served from cache before `sendOnce` (upstream.mjs memo/dedupe branch; upstream.test.mjs:603) |
| Internal retries & 401 candidate logins charged? | YES (intentional) | each is a real upstream fetch; may overcount vs Proton's own counter. Wire re-anchoring (proxy.mjs sniff → `quota.reconcile`) corrects local drift if Proton ever reports its count |
| Double decrement? | NONE | no decrement path exists in quota.mjs |
| Persisted? | YES, survives restart | `~/.claude-lumo/quota.json`, written on every mutation; 2026-12-14 entries (22/9) persisted past the 2026-12-14T23:18Z restart (proxy.log:190-191). Today: quota.json on disk == `GET :8790/quota` snapshot byte-for-byte on every day/model pair |
| Reset semantics? | Hard local-calendar-day key | `localDay()` (quota.mjs:14-22); resetAt advertised as next local midnight (`2026-12-16T05:00Z` = local midnight here). NOT rolling; NOT verified against Proton's actual reset — the detector (usage.mjs `analyzeResets`) replaces that guess |
| Fix required to counting logic? | NONE | counts each billable wire attempt exactly once; reset-schedule uncertainty handled by detector; wire sightings (if they ever appear) supersede local drift via `reconcile` |

## Instrumentation added (this change)

- `upstream.mjs`: after every `charge(model)`, a fire-and-forget `onCharge` observer
  posts the post-charge snapshot `{used, remaining}` → `usage-web.json` observations
  (14-day prune, same as quota). Never blocks or fails the request.
- `proxy.mjs` SSE chunk parser: sniffs limit-ish fields (`used`, `remaining`,
  `remaining_limits`, `applied_limit_category`, `limit`, `request_count`) on usage
  chunks; first sighting logged as `wire usage payload <model>: …` and stored in
  `usage-web.json#wireSeen`; a numeric `used` re-anchors the local counter via
  `quota.reconcile(model, wireUsed)` (either direction; snapshot flags `wire: true`).
- `quota.mjs`: new `reconcile(model, wireUsed)`; snapshot rows carry `wire`.
- Empirical premise check: a streamed probe (`model:"lumo-lite-web"`, 2026-12-15)
  returned SSE chunks with **no usage or limit payload** beyond the OpenAI-shaped
  token usage; six API-plane balance endpoints (`/v1/credits`, `/v1/usage`, `/v1/me`,
  `/v1/dashboard/billing/credit_grants`, `/v1/balance`, `/v1/account`) all returned
  **404**. Until a wire sighting occurs, the local counter remains the sole web-plane
  estimator and API-plane balance needs a user-set anchor (`node gateway/usage.mjs anchor 25.00`).

## Probe results (P1–P4)

- **P1 (charge + observation):** quota before `lumo-max=1/lumo-lite=36`; one tiny
  chat-completion via :4000 → after `lumo-max=2`. Counter charged exactly +1. Two
  caveats recorded: (a) the live proxy process on :8790 still runs the pre-instrumentation
  code (started 22:37Z) and therefore writes no `usage-web.json` observations yet —
  capture activates at the next proxy restart, which the running elevated process
  resists; (b) the probe charged
  `lumo-max`, not `lumo-lite-web`: litellm.yaml has no `-web`-suffixed route, so the
  model fell through the `"*"` wildcard → lumo-max. Future probes should use the
  bridge model names as wired (`lumo-lite` / `lumo-max`, or `*haiku*` for lite).
- **P2 (restart persistence):** live-quota vs quota.json compared on 2026-12-15:
  `{"lumo-lite":36,"lumo-max":2}` in both — the state file is the source of the live
  counter and survives process restarts. Kill+restart of the live proxy was skipped
  deliberately: the process runs elevated, terminates with "Access is denied", and
  disrupting live traffic to re-prove a logged fact is not warranted.
- **P3 (tool-loop correlation):** proxy.log 2026-12-15 21:16–21:17Z rows 283-300:
  one harness tool loop produced 15 ordinary `/chat/completions` requests, quota +1
  each — no tool-round discounting, no double-charging.
- **P4 (reset semantics pinned):** `node --test gateway/quota.test.mjs` +
  `gateway/usage.test.mjs` (56 tests, all green) pin the calendar-day reset, the
  14-day prune, and the reconcile/cliff/rolling/learning classification.

## What remains uncertain

- Proton's true reset schedule: until the detector accumulates ≥3 same-model reset
  events (`reset ~HH:MM (observed N)` in the readout), the reset time is reported as
  "unknown (learning)". Recommended: run `gateway/probe-reset.ps1` at 18:55/19:05 and
  23:55/00:05 local tonight to seed observations.
- No live balance source for the API plane (all six endpoints 404): `remaining`
  is `max(0, anchor − mtd)` against a user-set monthly anchor, or
  `LUMO_BALANCE_ANCHOR_USD`.
- No wire limit payload ever observed: if Proton starts sending one, the sniff logs it
  and re-anchors; the readout drops its "estimator" note at the first sighting.
