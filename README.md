# claude-lumo

Run AI coding agents on [Proton Lumo](https://proton.me/lumo) through a local
gateway — no API keys. The gateway speaks the OpenAI protocol (and the Anthropic
protocol) on one port, so any harness or tool can use it.

Models: `lumo-max` (GLM 5.3) and `lumo-lite` (Qwen 3.5), signed with your Lumo
login read from your browser's cookie store. Plain `claude` users get the
claude-lumo launcher that looks and behaves like `claude` on the same models.

Details and deep dives: [docs/](docs/).

## Quick start

```bash
# Install (auto-installs Git, Node 22+, Python 3.12+; idempotent)
# Windows (PowerShell):
irm https://raw.githubusercontent.com/jimspurgeon/lumo-gateway/master/install.ps1 | iex
# macOS / Linux:
curl -sL https://raw.githubusercontent.com/jimspurgeon/lumo-gateway/master/install.sh | bash
```

The only credential setup: log in at [lumo.proton.me](https://lumo.proton.me) in
Firefox, Chrome, Edge, Brave, Vivaldi or Opera — the proxy reads the login from
the browser's cookie store. Manual fallback: save the `AUTH-*` cookie value as
`~/.claude-lumo/login.json` (`{"uid": "...", "token": "..."}`).

Then test:

```bash
claude-lumo -p "reply with pong"
```

Use `claude-lumo` anywhere you'd use `claude`. Status line shows which plane
you're on: `[LUMO] lumo-max`.

## Adding an app to the API

Point any OpenAI-compatible client at the gateway:

| Setting | Value |
|---|---|
| Base URL | `http://127.0.0.1:4000/v1` |
| API key | value of `~/.claude-lumo/master.key` (never paste it into configs — see below) |
| Models | `lumo-max`, `lumo-lite` (`litellm/lumo-max` / `litellm/lumo-lite` in omp) |

Anthropic-protocol clients: `http://127.0.0.1:4000/v1/messages`. Full contract,
examples, and per-tool notes: [docs/GATEWAY.md](docs/GATEWAY.md).

Get the key without printing it into a config file:

```bash
python ~/.claude/lumo/gateway/api-key.py
```

## Day-to-day commands

| Command | What it does |
|---|---|
| `claude-lumo` | Launch a Lumo session (looks/behaves like `claude`) |
| `claude-lumo update` | Newest `v*` release tag (+ re-run installer, restart offers) |
| `claude-lumo revert <tag>\|last` | Previous release |
| `claude-lumo wipe` | Delete finished conversation data (`--dry-run`, `--days N`, `--session <id>`, `--project <name>`) |
| `claude-lumo privacy-audit` | Data-safety posture report (read-only) |
| `lumo-gateway status` | Service state + health + quota headroom |
| `lumo-gateway quota` | Web-plane budget per model; `--clear` clears a transient 429 |
| `lumo-gateway doctor` | 8-point end-to-end check; prints `DOCTOR PASS n/n` |
| `lumo-gateway omp` | One-command omp install (gateway + harness + wiring) |

Install omp (instead of / alongside Claude Code) in one command:

```bash
# Windows (PowerShell):
irm https://raw.githubusercontent.com/jimspurgeon/lumo-gateway/master/install-omp-full.ps1 | iex
# macOS / Linux:
curl -fsSL https://raw.githubusercontent.com/jimspurgeon/lumo-gateway/master/install-omp-full.sh | bash
```

## Web-plane budget

This plane is metered **per request** — roughly **1000 requests/day/model**, reset
at local midnight. An **internal reserve of 500/day/model** gates bridge traffic
first (`LUMO_RESERVE_LIMIT`), always leaving ~500 for human web conversations;
`lumo-gateway quota` shows both numbers.

Additionally, identical concurrent requests share one upstream fetch (dedupe) and
a byte-identical body within 60 s is served from a local memo — retry storms cost
one request, not ten.

## Setup / teardown (services)

Windows services (one UAC prompt) and teardown:

```powershell
powershell -ExecutionPolicy Bypass -File scripts/stack-up.ps1
powershell -ExecutionPolicy Bypass -File scripts/stack-down.ps1
```

Non-Windows: `lumo-gateway setup` (gateway-only) prints the systemd/launchd
equivalents. `stack-up` deploys to `~/.claude/lumo`, wires the harness, and ends
with `lumo-gateway doctor`.

## Uninstall

```bash
curl -sL https://raw.githubusercontent.com/jimspurgeon/lumo-gateway/master/uninstall.sh | bash
```

```powershell
# Windows (PowerShell)
irm https://raw.githubusercontent.com/jimspurgeon/lumo-gateway/master/uninstall.ps1 | iex
```

Plain `claude` and your Claude Code login are untouched.

## Troubleshooting (quick)

| Symptom | Fix |
|---------|-----|
| `command not found` after install | Reopen terminal (PATH refresh) |
| 401 from Lumo | Log in again at lumo.proton.me; the proxy picks up fresh cookies itself |
| 429 `daily_limit` | Expected at budget end; `lumo-gateway quota --clear` if transient |
| `ECONNREFUSED` mid-response | Run any `claude-lumo` command — both services restart automatically |
| Slow (minutes per turn) | Normal on lumo-max (~16 tok/s) |

Full troubleshooting, environment knobs, logs, data separation, personal
overrides: [docs/CLAUDE-CODE.md](docs/CLAUDE-CODE.md) and
[docs/GATEWAY.md](docs/GATEWAY.md).

> **Note:** `claude-lumo` began as a Claude Code launcher; its full
> Claude-Code-specific documentation (credential handling, wipe/audit modes,
> data separation, personal overrides, developer file map) lives in
> [docs/CLAUDE-CODE.md](docs/CLAUDE-CODE.md).
