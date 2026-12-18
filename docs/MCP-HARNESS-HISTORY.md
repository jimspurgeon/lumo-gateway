# The MCP harness: full build and decommission history (Dec 14-18, 2026)

This documents the entire arc of the `mcp/` stdio MCP harness server: why it
was built, what it became, what broke, and why it was ultimately torn down in
favor of a simpler architecture. The directory it describes is gone; this
document and the git history are the record. Commits are all on master,
reachable with `git show <sha>`.

## Why it was built

Lumo Desktop bills per user turn, not per tool call, but its native tools are
one operation per round and easy for a model to fumble on Windows (quoting,
payload sizes, timeouts). The harness was a single stdio MCP server
(`mcp/harness-server.mjs`, zero dependencies, Node >= 22, ESM) that gave the
desktop model macro-tools: batch reads, multi-file edits, chunked verified
writes, command execution with tailed output, test summarization, snapshots,
checkpoint state, and delegation lanes to lumo-lite (`micro_task` for one-shot
transformations, `omp_task` for iterative work via a headless omp agent). The
goal: OMP-grade tooling with essentially zero errors, self-describing via a
zero-arg `harness_info` tool and an instruction block in the initialize
handshake, so agents discovered the conventions without system-prompt changes.

## Phase 1: the toolkit (Dec 14-15)

Landmark commits are buried under the harness overhaul below, but the phase
produced: `read_batch`/`list_tree` (reads), `write_file`/`write_chunked`
(SHA-256 verified chunked writes for >8KB), `edit_files` (multi-file,
majority-fail applies nothing), `apply_patch` (exact then fuzzy diff match),
`run_cmd`/`build_and_tail`/`test_summary` (cmd /c with kill-on-timeout, TAP
parsing), `snapshot`/`restore` (git stash create), `save_state`/`load_state`
(json conversation checkpoints in the state dir), and security invariants:
all paths lexically and realpath-confined to `LUMO_HARNESS_ROOT`, `.git`
plumbing never editable, output redaction before truncation, relativized
absolute paths, and metrics logging (`<stateDir>/harness-metrics.jsonl`).

Validated end to end with a Flappy Bird proof-of-concept and then real work on
this repo itself, per the house rule that new harness/MCP setups get exercised
via real unpublished git projects in `orca/`.

## Phase 2: the gate becomes an intent-consent system (Dec 16-17)

The original gate approved or denied individual commands and deferred
anything uncertain to the user, spawning an approval card per call. That put
technical, verbose decisions on the user for commands they lacked context on.
The user's redesign directive: stop asking about commands, ask about intent.

Overhauls landed across `3634914`, `7fd4de6`:

- **`state_intent` required before any mutating call.** The agent records a
  plain-language summary of what the user wants, refreshed each turn. No
  summary, no gated call.
- **CONFIRM verdicts and intent cards.** When the lite-API approver is unsure
  a call fits the user's intent, it returns `confirm: true` with a plain
  sentence and multiple-choice questions about WHAT THE USER WANTS. The
  desktop corner card (WPF, `mcp/lib/ask-window.ps1`) shows the summary and
  questions only - never command text, paths, or jargon. Buttons: No /
  Not quite / Yes, plus a free-text note box. Timeout is a park, not a denial.
- **Two caches:** the model's claims (UNVERIFIED, labeled as such in the
  evidence pack) and the user's confirmed intent (authoritative, same weight
  as standing orders).
- **Tier-1 hard denies** (purely destructive/malformed/malicious, confidence
  >= 0.85) never reach a card; no force override exists anywhere.
- **Evidence packs** with file contents, screening flags, and labeled intent
  context feed the approver per call.

Incidents fixed along the way: a PowerShell 5.1 BOM ate the card's JSON answer
file (`7fd4de6`), the lite approver occasionally emitted malformed JSON (fixed
with one retry then fail-closed, `d8fbdb3`), and stale HARNESS.md documentation
was rewritten to match reality (`d8fbdb3`).

## Phase 3: mangling guards and delegation-by-default (Dec 17)

Two failure classes kept interrupting responses: wire-corrupted tool-call
arguments on big payloads, and cmd.exe mangling of inline interpreter one-liners
(`node -e`, `python -c`, `powershell -Command`). `afe79e6` made the harness
refuse them mechanically - inline interpreters, >8 double quotes per command,
single `write_file`s over 8KB - each refusal naming the safe route (scratch
script, `write_chunked`, or `omp_task`). Instructions were rewritten dense to
fit the ~4KB connector cap, establishing DELEGATE BY DEFAULT: omp_task for
iterative work, micro_task for transformations, direct tools only for trivial
jobs.

## Phase 4: per-conversation intent memory (Dec 17-18)

Bug: the intent cache was one process-global slot, and Lumo Desktop multiplexes
conversations onto one server process. Another agent session's card inherited
this session's stale summary, and this session's gate quoted that
conversation's card answers as confirmed intent.

Fixes across `8782f1f`, `c3c55fb`:

- Every conversation gets its own record (summary + confirmations), several
  coexist in server memory, nothing expires until the process exits.
- Card answers are pinned to the conversation that asked, so a concurrent
  `state_intent` from another chat cannot misfile them.
- `state_intent` gained a `conversation` label (a short stable string, same
  every turn) after a probe proved summary rewording alone forked the record:
  matching is exact-label first, then word-overlap.
- The approver prompts (live `~/.omp/agent/agents/approver.md`, fallback
  `mcp/config/approver-prompt.md`, backup in jimspurgeon/dotfiles) were taught
  that confirmed intent is authoritative and REMEMBERED: once the user confirms
  a high-level intention, follow-on actions serving it are approved without
  re-asking; only significant deviations earn a card. A reported duplicate
  "the agent wants to: The agent wants to..." card text was fixed in
  `37a775f`.

Parallel work landed out-of-band from another agent session (verified before
relying on it): the CI mcp leg on ubuntu+windows (`c724114`),
server-gathered git facts in the evidence pack (`0c49d06`), and a
client-capability probe on initialize (`f9c854b`).

## Why it was torn down (Dec 18, `e6cc842`)

The CI failures from the mcp leg were the final honest signal: the harness had
real cross-platform gaps (cmd /c-only execution, Windows-centric path
containment, PowerShell-dependent features), each one another hour of work in a
middle layer whose value kept shrinking. Three things drove the decision:

1. **Redundancy.** omp's own auto-approver already judged every tool call with
   the same approver config. The desktop gate was a second opinion that mostly
   generated popup cards - the very interruption class it existed to prevent.
2. **Operational tax.** Every harness bug shipped twice: as a code bug and as
   an incident (blank cards from version-skewed spawning, BOM-eaten answers,
   cross-conversation intent leaks, payload mangling). Native connectors have
   none of that surface.
3. **Metering reality.** Desktop connector turns count per user turn, not per
   tool round, so the macro-tool batching had no quota value. Plan in Lumo
   Desktop, execute in omp, gets the same economics with far less machinery.

`e6cc842` deleted the `mcp/` tree, restored `package.json` to the gateway
suite, removed the CI mcp leg, and added `MCP-DECOMMISSION.md` at the repo
root.

## What survived

- **The approver config** (`~/.omp/agent/agents/approver.md`, backup in the
  dotfiles repo): intent-card verdict format, tiered hard-deny rules, the
  confirmed-intent-is-authoritative calibration, delegated/headless mandate
  rules, and `LUMO_OMP_HEADLESS_DELEGATED=1` never-escalate behavior in the omp
  extension. It drives omp's own auto-approver directly - no middle layer
  needed.
- **Lessons baked into convention:** keep payloads small; never inline
  interpreters in one-liner shell commands on Windows; scratch-script the
  delicate stuff; delegate fiddly work to omp on narrow mandates; verify with
  reads and tests after each run.
- **This history.** The harness is one `git revert e6cc842` away if any piece
  is ever needed again; per-piece, `git show <sha> -- mcp/` recovers files.

## Final architecture (current)

Lumo Desktop (planning, verification, conversation) -> omp agent driven
manually by the user (execution, via lumo-lite API) -> native fs/shell
connectors for the rare direct command from the desktop. The gateway (LiteLLM
proxy, install scripts, omp wiring) is untouched and remains the supported
product of this repo.
