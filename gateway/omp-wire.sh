#!/bin/bash
# omp-wire.sh: idempotent omp wiring for the lumo gateway bridge (extracted from
# install-omp-full.sh stage 3). Writes the litellm provider block into
# <AGENT_DIR>/models.yml and refreshes LITELLM_MASTER_KEY in <AGENT_DIR>/.env from
# the current master.key (the key value is never printed and never lands in yaml).
# Never touches modelRoles — the default model stays whatever the user chose.
#
#   gateway/omp-wire.sh [--remove] [AGENT_DIR]
#
#   AGENT_DIR   omp agent dir (default ~/.omp/agent; OMP_AGENT_DIR env also honored,
#               for tests)
#   --remove    tear the wiring down: drop providers.litellm from models.yml, drop the
#               litellm/* fallback-chain keys from config.yml, drop the
#               LITELLM_MASTER_KEY= line from <AGENT_DIR>/.env.
set -euo pipefail

MODE=install
for arg in "$@"; do
  case "$arg" in
    --remove) MODE=remove ;;
    -*) echo "omp-wire: unknown option $arg" >&2; exit 2 ;;
    *) AGENT_DIR="$arg" ;;
  esac
done
AGENT_DIR="${AGENT_DIR:-${OMP_AGENT_DIR:-$HOME/.omp/agent}}"
MODELS_YML="$AGENT_DIR/models.yml"
CONFIG_YML="$AGENT_DIR/config.yml"
ENV_FILE="$AGENT_DIR/.env"
BASE_URL="${LUMO_GATEWAY_BASE_URL:-http://127.0.0.1:4000}"
KEY_PATH="${CLAUDE_LUMO_STATE_DIR:-$HOME/.claude-lumo}/master.key"

PY="$(command -v python3 || command -v python)"
[ -n "$PY" ] || { echo "omp-wire: python not found" >&2; exit 1; }

if [ "$MODE" = remove ]; then
  "$PY" - "$MODELS_YML" "$CONFIG_YML" <<'PYEOF'
import sys, os
import yaml

models_path, config_path = sys.argv[1], sys.argv[2]
changed = []

if os.path.exists(models_path):
    with open(models_path, encoding="utf-8") as f:
        data = yaml.safe_load(f) or {}
    providers = data.get("providers")
    if isinstance(providers, dict) and "litellm" in providers:
        del providers["litellm"]
        changed.append("models.yml: removed providers.litellm")
        os.makedirs(os.path.dirname(models_path) or ".", exist_ok=True)
        with open(models_path, "w", encoding="utf-8") as f:
            yaml.safe_dump(data, f, sort_keys=False, allow_unicode=True)

if os.path.exists(config_path):
    with open(config_path, encoding="utf-8") as f:
        cfg = yaml.safe_load(f) or {}
    chains = (cfg.get("retry") or {}).get("fallbackChains")
    if isinstance(chains, dict):
        dropped = [k for k in list(chains) if k.startswith("litellm/")]
        for k in dropped:
            del chains[k]
        if dropped:
            changed.append("config.yml: removed fallbackChains keys " + ", ".join(dropped))
            os.makedirs(os.path.dirname(config_path) or ".", exist_ok=True)
            with open(config_path, "w", encoding="utf-8") as f:
                yaml.safe_dump(cfg, f, sort_keys=False, allow_unicode=True)

print("\n".join(changed) if changed else "omp-wire: nothing to remove (already unwired)")
PYEOF
  if [ -f "$ENV_FILE" ] && grep -q '^LITELLM_MASTER_KEY=' "$ENV_FILE"; then
    sed -i.bak '/^LITELLM_MASTER_KEY=/d' "$ENV_FILE" && rm -f "$ENV_FILE.bak"
    echo "omp-wire: removed LITELLM_MASTER_KEY from $ENV_FILE"
  fi
  EXT_DST="$AGENT_DIR/extensions/lumo-usage.ts"
  if [ -f "$EXT_DST" ]; then rm -f "$EXT_DST"; echo "omp-wire: removed $EXT_DST"; fi
  exit 0
fi

# --- install mode: idempotent yaml round-trip, key never written to yaml ---
mkdir -p "$AGENT_DIR"
"$PY" - "$MODELS_YML" "$BASE_URL" <<'PYEOF'
import sys, os
import yaml

path, base_url = sys.argv[1], sys.argv[2]
data = {}
if os.path.exists(path):
    with open(path, encoding="utf-8") as f:
        content = f.read()
    if content.strip():
        data = yaml.safe_load(content) or {}

providers = data.setdefault("providers", {})
if not isinstance(providers, dict):
    sys.exit("models.yml: 'providers' is not a mapping; refusing to overwrite.")

want = {
    "baseUrl": base_url + "/v1",
    # Env-var indirection, same convention as the lumo-api block's LUMO_API_KEY:
    # omp reads the value from ~/.omp/agent/.env. The key value never lands here.
    "apiKey": "LITELLM_MASTER_KEY",
    "authHeader": True,
    "modelOverrides": {
        "lumo-max": {
            "name": "lumo-max-web", "reasoning": False, "api": "openai-completions",
            "contextWindow": 262144, "maxTokens": 32768, "input": ["text", "image"],
        },
        "lumo-lite": {
            "name": "lumo-lite-web", "reasoning": False, "api": "openai-completions",
            "contextWindow": 262144, "maxTokens": 32768, "input": ["text", "image"],
        },
    },
}

litellm = providers.get("litellm")
if litellm == want:
    print("  models.yml: litellm provider already wired. No changes.")
else:
    if litellm is not None and not isinstance(litellm, dict):
        sys.exit("models.yml: providers.litellm is not a mapping; refusing to overwrite.")
    providers["litellm"] = want
    os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        yaml.safe_dump(data, f, sort_keys=False, allow_unicode=True)
    print("  models.yml: litellm provider wired (baseUrl=%s/v1, apiKey=LITELLM_MASTER_KEY)." % base_url)
PYEOF

# --- mandatory .env refresh: heals the stale-key hazard after master.key regen ---
if [ -s "$KEY_PATH" ]; then
  KEY_VALUE="$(tr -d '\r\n' < "$KEY_PATH")"
  if [ -n "$KEY_VALUE" ]; then
    umask_bak=$(umask); umask 077
    if [ -f "$ENV_FILE" ] && grep -q '^LITELLM_MASTER_KEY=' "$ENV_FILE"; then
      sed -i.bak "s|^LITELLM_MASTER_KEY=.*|LITELLM_MASTER_KEY=$KEY_VALUE|" "$ENV_FILE" && rm -f "$ENV_FILE.bak"
      echo "  $ENV_FILE: refreshed LITELLM_MASTER_KEY (value not printed)."
    else
      printf 'LITELLM_MASTER_KEY=%s\n' "$KEY_VALUE" >> "$ENV_FILE"
      echo "  $ENV_FILE: added LITELLM_MASTER_KEY (value not printed)."
    fi
    chmod 600 "$ENV_FILE" 2>/dev/null || true
    umask "$umask_bak"
  else
    echo "  WARNING: master key at $KEY_PATH is empty; .env not refreshed." >&2
  fi
else
  echo "  WARNING: no master key at $KEY_PATH; run 'lumo-gateway setup' first." >&2
fi

# --- usage extension: install (or refresh) gateway/omp-extensions/lumo-usage.ts ---
# Idempotent: same file path every run, so omp loads one registration no matter how
# often this script runs. --remove also drops the installed copy.
EXT_SRC="$(cd "$(dirname "$0")" && pwd)/omp-extensions/lumo-usage.ts"
EXT_DST="$AGENT_DIR/extensions/lumo-usage.ts"
if [ "$MODE" = remove ]; then
  if [ -f "$EXT_DST" ]; then rm -f "$EXT_DST"; echo "  removed $EXT_DST"; fi
elif [ -f "$EXT_SRC" ]; then
  mkdir -p "$AGENT_DIR/extensions"
  cp -f "$EXT_SRC" "$EXT_DST"
  echo "  installed usage extension -> $EXT_DST"
else
  echo "  WARNING: no extension source at $EXT_SRC; skipping extension install." >&2
fi
