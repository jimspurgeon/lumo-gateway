# MCP harness decommissioned (2026-18)

The `mcp/` stdio MCP harness server is REMOVED from this repo by design, not
lost. Simple architecture won: Lumo Desktop handles interface and planning, a
manually-driven omp agent (lumlo-lite API) does the execution, and Lumo
Desktop's native filesystem and shell connectors are re-enabled for the rare
direct command. No middle layer.

## Why

- The harness duplicated what omp already does better: omp's own
  auto-approver already judged every tool call with the same approver config,
  making the desktop-side gate a redundant second opinion that mostly
  generated popup cards.
- Every harness bug shipped twice: once as a code bug, once as an operational
  incident (blank cards, BOM-eaten answers, cross-conversation intent leaks,
  mangled tool-call JSON from oversized payloads). Native connectors have none
  of that surface.
- Metering: desktop connector turns are counted per user turn, not per tool
  round, so the macro-tool batching the harness existed to provide had no
  quota value. Planning in Lumo Desktop + execution in omp gets the same
  economics with far less machinery.

## Where things went

- `git log` in this repo retains the full history of the harness if any of it
  is ever needed again (revert this commit or cherry-pick). Landmarks:
  intent-consent gate overhaul (`3634914`), per-conversation intent memory
  (`8782f1f`), stable conversation labels (`c3c55fb`), mangling guards
  (`afe79e6`), evidence-pack git facts (`0c49d06`).
- The approver config lives on where it belongs: `~/.omp/agent/agents/approver.md`
  drives omp's auto-approver directly, and the dotfiles repo
  (`jimspurgeon/dotfiles`, `omp/agents/approver.md`) stays the backup. It still
  carries the intent-card hard-deny tiers and the headless no-escalate rules;
  nothing about the teardown requires touching it.
- The CI mcp leg is removed along with the suite it tested (see
  `.github/workflows/tests.yml`). The gateway/proxy/interop suites are
  untouched.
- package.json "test" runs only `node --test gateway/*.test.mjs` now, matching
  the pre-harness state. If the mcp tests are ever revived, the test list lived
  in package.json and the suites in `mcp/`.

## What survives outside the repo

Nothing harness-specific runs on the desktop anymore; the connector entry was
removed from Lumo Desktop settings and the native fs/shell connectors
re-enabled. The agent-facing concepts worth keeping for the new workflow:

- Plan in Lumo Desktop, execute via omp on narrow mandates, verify with reads
  and tests from the desktop. Keep payloads small; never inline interpreters
  in one-liner shell commands on Windows (`node -e`, `python -c`,
  `powershell -Command`) because cmd.exe mangles their quotes.
- omp headless runs driven by another agent set `LUMO_OMP_HEADLESS_DELEGATED=1`
  so the auto-approver never escalates to a human mid-run.
