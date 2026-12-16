# Lumo Harness — stdio MCP server for Lumo Desktop

A zero-dependency (Node ≥22, ESM) MCP server that gives Lumo Desktop's chat model a
complete coding-harness workflow (read, edit, build, test, checkpoint) against a
project directory. Designed macro-tool-first: each call collapses what would
otherwise be N model rounds into 1, because desktop tool rounds are metered.

## Registration

Desktop → Settings → MCP servers → Add MCP server → Custom → Local (stdio):

- Command: `node`
- Args: `C:\Users\Jim\orca\lumo-gateway\mcp\harness-server.mjs`
- Env:
  - `LUMO_HARNESS_ROOT` — the project directory all tools operate on (required)
  - `LUMO_API_KEY` — needed only for the gate (P3+) and advisor; without it the gate fails closed to ask_user

Or run `powershell -File mcp\install-desktop.ps1` (backs up settings first).

## Tool table

| Tool | Args (main) | Notes |
|---|---|---|
| `read_batch` | `paths[], max_bytes_per_file?` | Primary read primitive; fenced sections + byte trailer |
| `list_tree` | `path?, glob?, depth?, max_entries?` | Tree + `[N shown of M]` count line |
| `write_file` | `path, content, overwrite?` | Refuses differing existing content unless `overwrite:true` |
| `edit_files` | `edits[{path,old_string,new_string,replace_all?}]` | Multi-file in one call; applies nothing if >half fail validation |
| `apply_patch` | `patch` | Unified diff; exact match then ±3-line fuzzy context. (Documented winner: unified diff works; search/replace fallback not needed) |
| `run_cmd` | `cmd, cwd?, timeout_ms?, task_intent?` | `cmd /c` on Windows; kill on timeout; network-tainting commands set the sticky quarantine |
| `build_and_tail` | `cmd, tail_lines?, cwd?` | Exit code + last N lines |
| `test_summary` | `cwd?` | `node --test` TAP → compact summary (counts + failing names) |
| (quoting note) | | `run_cmd` uses `cmd /c` on Windows: nested quotes get mangled. Use single-token commit messages, avoid multiline `node -e`, and prefer `write_file` a scratch script + run it over inline code. |
| `save_state` / `load_state` | `name, note?, data` | Conversation-survivable JSON in `<stateDir>/harness-state/` |
| `snapshot` / `restore` | `label[, force?]` | `git stash create` (tree untouched) or zip fallback; restore applies, never pops |
| *(gate — internal)* | — | `approve_action` runs inside the dispatcher on every guarded call; it is NOT a callable registry tool |
| `advise_plan` / `advise_diff` | `plan` / `diff` | Tier C; requires `LUMO_HARNESS_ADVISE_ON=1`; advisory only, never gates |
| `gateway_status` | — | Usage readout via gateway/usage.mjs; read-only |
| `symbol_find` / `symbol_refs` | `pattern` / `symbol` | **Deferred stub**: serena via uvx exposes only `activate_project`/`initial_instructions`/`serena_repl`; `find_symbol`/`find_referencing_symbols` need a serena edition/session config unreachable through the uvx CLI. With `LUMO_HARNESS_INTEL=1` the stub returns that diagnosis verbatim; future work: drive `serena_repl` with its required `session` id |

Intentionally NOT built: `omp_task` (Tier D delegation) — it relocates rounds rather
than reducing them; stubbed behind `LUMO_HARNESS_DELEGATE=1`.

## Gate contract (every mutating tool)

Guarded tools (single source of truth: `mcp/tools/gate.mjs GUARDED_TOOLS`, lint-tested
against the registry's `mutating` flag): `write_file`, `edit_files`, `apply_patch`,
`run_cmd`, `build_and_tail`, `restore`, `save_state`, `snapshot`.

- Evidence pack (intent + action summary + evidence files, 64KB/file, 192KB total) +
  obfuscation screening (base64 pipes, `-EncodedCommand`, eval-family, download-piped-
  into-shell; ordinary builds never flagged) → ONE lumo-lite call.
- Approve iff `decision=approve AND confidence ≥ 0.7`. deny/ask_user → the call does
  NOT execute; the model is told to `escalate to the user in chat; if the user
  explicitly confirms, re-call the tool with force: true`. `force:true` executes and
  is logged to `harness-gate.json`.
- **Fail-closed**: API error/unavailability → escalation message, never auto-approve.
- **Daily fuse**: 150 gate calls/local day; past it, every guarded call escalates to
  the user (ask_user semantics, NOT deny).
- **Network quarantine (sticky)**: any `run_cmd` matching curl/wget/iwr/etc. taints
  the session; afterwards every guarded call escalates to the user unconditionally,
  until server restart.
- State: `<stateDir>/harness-gate.json` (fuse counters + force-override log).

## Security invariants (test-enforced)

- All paths resolve inside `LUMO_HARNESS_ROOT`; lexical + realpath (symlink) checks.
- `.git` plumbing (objects/refs/HEAD/index) is never editable.
- Output redaction before truncation: bearer headers, JSON secret keys, dotenv forms.
- Absolute paths under the root are relativized in outputs.
- Nothing writes outside `<stateDir>` and the root.

## Metering (P0b) — **pending**

Instructions: `mcp/probe-metering.md`. On a quiet account note the usage indicator,
force ~5 serial single-tool rounds in one desktop conversation, re-check. Delta ≈ 5 →
per-round billing (macro-tools mandatory). Delta ≈ 1 → per-turn billing (design
unchanged, fat tools free).

**Result: _pending — fill in the observed delta here._**

## Adoption measurement (P4)

Every tool call appends `{tool, ms, bytes, ok}` to `<stateDir>/harness-metrics.jsonl`.
After a week of real use, compare rounds-per-task against the bridge baseline.

## Testing

Windows (glob patterns do not expand in cmd.exe — list the files explicitly or use the npm script):

- `npm test` (recommended; package.json script lists all mcp test files)
- or explicit: `node --test mcp/registry.test.mjs mcp/lib/protocol.test.mjs mcp/tools/*.test.mjs` (in a shell that expands globs, e.g. PowerShell 7+; in cmd.exe use `npm test`)

— zero network (gate/advisor/api are mocked or env-gated), temp dirs only.

## Final cutover (user-executed)

Once satisfied, disable the desktop's native fs/shell connectors so all execution
flows through this server. This is intentionally not automated.
