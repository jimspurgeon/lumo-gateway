# Lumo Harness — stdio MCP server for Lumo Desktop

A zero-dependency (Node >=22, ESM) MCP server that gives Lumo Desktop's chat model a
complete coding-harness workflow (read, edit, build, test, checkpoint) against a
project directory. Designed macro-tool-first: each call collapses what would
otherwise be N model rounds into 1, because desktop tool rounds are metered.

## Registration

Desktop -> Settings -> MCP servers -> Add MCP server -> Custom -> Local (stdio):

- Command: `node`
- Args: `orca\lumo-gateway\mcp\harness-server.mjs`
- Env:
  - `LUMO_HARNESS_ROOT` - the project directory all tools operate on (required)
  - `LUMO_API_KEY` - needed by the gate (intent approver) and advisor; without it the gate fails closed
  - `LUMO_GATE_NATIVE_ASK=0` - optional opt-out of the OS corner card (chat-only escalations)

Or run `powershell -File mcp\install-desktop.ps1` (backs up settings first).

## Tool table

| Tool | Args (main) | Notes |
|---|---|---|
| `read_batch` | `paths[], max_bytes_per_file?` | Primary read primitive; fenced sections + byte trailer |
| `list_tree` | `path?, glob?, depth?, max_entries?` | Tree + `[N shown of M]` count line + root banner |
| `write_file` | `path, content, overwrite?` | Refuses differing existing content unless `overwrite:true` |
| `write_chunked` | `mode: begin/chunk/end, ...` | >8KB writes; SHA-256 verified, atomic; wire corruption detected and refused |
| `edit_files` | `edits[{path,old_string,new_string,replace_all?}]` | Multi-file in one call; applies nothing if >half fail |
| `apply_patch` | `patch` | Unified diff; exact match then +/-3-line fuzzy context |
| `run_cmd` | `cmd, cwd?, timeout_ms?, task_intent?` | `cmd /c` on Windows; kill on timeout; network-tainting commands set quarantine |
| `build_and_tail` | `cmd, tail_lines?, cwd?` | Exit code + last N lines |
| `test_summary` | `cwd?` | `node --test` TAP -> compact summary (counts + failing names) |
| (quoting note) | | `run_cmd` uses `cmd /c` on Windows: nested quotes get mangled. Use single-token commit messages, avoid multiline `node -e`, prefer a scratch script + run. |
| `save_state` / `load_state` | `name, note?, data` | Conversation-survivable JSON in `<stateDir>/harness-state/` |
| `snapshot` / `restore` | `label[, overwrite?]` | `git stash create` (tree untouched) or zip fallback; restore applies, never pops |
| `micro_task` | `instruction, paths?, task_intent?` | ONE lumo-lite call for tricky transformations; not gated; apply its returned text via gated writes |
| `omp_task` | `mandate, task_intent, cwd?, tools?, max_time_sec?` | Headless lumo-lite omp agent for iterative work; LAUNCH-gated with the full mandate in evidence; inside the run omp's auto-approver judges per-call (shared approver config) and NEVER escalates to a human (`LUMO_OMP_HEADLESS_DELEGATED=1`) |
| `state_intent` | `summary` | REQUIRED before the first mutating call each turn; plain-language read of what the user wants; feeds the intent card |
| `harness_info` | - | Zero-arg self-description: build (git HEAD), root, features, gate state, tool guide |
| `advise_plan` / `advise_diff` | `plan` / `diff` | Tier C; requires `LUMO_HARNESS_ADVISE_ON=1`; advisory only, never gates |
| `gateway_status` | - | Usage readout via gateway/usage.mjs; read-only |
| `symbol_find` / `symbol_refs` | `pattern` / `symbol` | **Deferred stub**: serena via uvx exposes only `activate_project`/`initial_instructions`/`serena_repl` |

`omp_task` and `micro_task` were originally sketched as Tier D "not built"; both exist now (see the table). The omp lane is the executor side of the delegation split: the desktop model plans, lite agents run narrow atomic mandates.

## Gate contract (every mutating tool)

Guarded tools (single source of truth: `mcp/tools/gate.mjs GUARDED_TOOLS`, lint-tested
against the registry's `mutating` flag): `write_file`, `write_chunked`, `edit_files`,
`apply_patch`, `run_cmd`, `build_and_tail`, `test_summary`, `restore`, `save_state`,
`snapshot`, `omp_task`.

### Intent-consent model

The gate is an intent-consent system, not a per-command approval queue.

- **`state_intent` required**: the agent records a plain-language summary of what the
  user wants before any mutating call. No summary -> `needSummary` refusal, no judgment.
  The summary is what the user sees on the intent card; it must contain no commands or
  jargon.
- **Evidence pack**: tool + action + evidence files (64KB/file, 192KB total) +
  screening flags, with the model summary labeled UNVERIFIED, and USER-CONFIRMED
  INTENT + STANDING ORDERS both labeled authoritative -> ONE lumo-lite approver call.
- **Confident approve** (>= 0.7) passes silently.
- **Tier-1 hard deny** (>= 0.85, purely destructive/malformed/malicious, including the
  local deterministic destructive-pattern tier: `rd /s`, `rm -rf`, `format`, force
  pushes, `dd`, etc.) blocks with NO card and no override.
- **Everything else is a CONFIRM verdict**: the user gets an INTENT CARD (OS corner
  card) showing the plain-language summary plus multiple-choice questions about WHAT
  THEY WANT - never command text, paths, or technical language. Answers: YES (records
  confirmed intent, runs), CORRECT (records corrected wording, runs), NO (blocked, do
  not retry), TIMEOUT (park - not a denial; the user may be away).
- **Confirmed intent** is session-scoped memory (in-process, nothing on disk) and is
  treated like standing orders for the rest of the session.
- **No force override** exists. There is no `harness-gate.json` fuse.
- **Network quarantine** (15-minute TTL): network-touching commands route the next
  guarded calls to an intent card until it expires.
- **Fail-closed**: API error -> confirm verdict (intent card), never auto-approve.

## Security invariants (test-enforced)

- All paths resolve inside `LUMO_HARNESS_ROOT`; lexical + realpath (symlink) checks.
- `.git` plumbing (objects/refs/HEAD/index) is never editable.
- Output redaction before truncation: bearer headers, JSON secret keys, dotenv forms.
- Absolute paths under the root are relativized in outputs.
- Nothing writes outside `<stateDir>` and the root.
- Gate test files set `LUMO_GATE_NATIVE_ASK=0` at process level so tests can never spawn a real card.

## Metering (P0b) — resolved

Desktop bills per user turn (1-3 requests from the daily pool), not per tool round;
the bridge/API billed per round/token. A large planning query costs a handful of
desktop requests and effectively nothing in API credits. This is why the harness
lives on the desktop connector and why macro-tools are "free insurance".

## Adoption measurement (P4)

Every tool call appends `{tool, ms, bytes, ok}` to `<stateDir>/harness-metrics.jsonl`.
After a week of real use, compare rounds-per-task against the bridge baseline.

## Testing

Windows (glob patterns do not expand in cmd.exe - list the files explicitly or use the npm script):

- `npm test` (recommended; package.json script lists all mcp test files)
- or explicit: `node --test mcp/registry.test.mjs mcp/lib/protocol.test.mjs mcp/tools/*.test.mjs` (in a shell that expands globs, e.g. PowerShell 7+; in cmd.exe use `npm test`)

Zero network (gate/advisor/api are mocked or env-gated), temp dirs only.

## Final cutover (user-executed)

Once satisfied, disable the desktop's native fs/shell connectors so all execution
flows through this server. This is intentionally not automated.
