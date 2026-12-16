# tests/test_omp_wire.py: gateway/omp-wire.sh writes an idempotent litellm provider
# block into a temp omp agent dir, and --remove tears it back out.
# Run: python -m pytest -q tests/test_omp_wire.py
import json
import os
import shutil
import subprocess
import tempfile
import pathlib
import unittest

import yaml

REPO = pathlib.Path(__file__).resolve().parent.parent
WIRE = REPO / "gateway" / "omp-wire.sh"

BASE_URL = "http://127.0.0.1:4000"


def _find_bash():
    """Find a POSIX bash. On Windows the WSL stub (C:\\Windows\\System32\\bash.exe)
    sits earlier on PATH than Git Bash and exits 1 with 'wsl --install'."""
    candidates = []
    if os.environ.get("OMP_WIRE_BASH"):
        candidates.append(os.environ["OMP_WIRE_BASH"])
    found = shutil.which("bash")
    if found:
        candidates.append(found)
    for p in (
        r"C:\Program Files\Git\bin\bash.exe",
        r"C:\Program Files (x86)\Git\bin\bash.exe",
    ):
        candidates.append(p)
    for cand in candidates:
        if cand and "system32" not in cand.lower():
            try:
                subprocess.run([cand, "-c", "true"], capture_output=True, check=True)
                return cand
            except (OSError, subprocess.CalledProcessError):
                continue
    return None

BASH = _find_bash()


def run(args, agent_dir, env_extra=None, check=True):
    if BASH is None:
        raise unittest.SkipTest("no POSIX bash available (only the WSL stub)")
    env = dict(os.environ)
    env["OMP_AGENT_DIR"] = str(agent_dir)
    env["CLAUDE_LUMO_STATE_DIR"] = str(agent_dir / "_state")
    env["LUMO_GATEWAY_BASE_URL"] = BASE_URL
    if env_extra:
        env.update(env_extra)
    r = subprocess.run([BASH, str(WIRE), *args], env=env, capture_output=True, text=True)
    if check:
        assert r.returncode == 0, f"omp-wire {' '.join(args)} failed:\n{r.stdout}\n{r.stderr}"
    return r


def load_models(agent_dir):
    with open(agent_dir / "models.yml", encoding="utf-8") as f:
        return yaml.safe_load(f) or {}


def test_install_twice_is_idempotent_then_remove():
    d = pathlib.Path(tempfile.mkdtemp(prefix="omp-wire-"))
    try:
        # Existing content must survive the round-trip.
        (d / "models.yml").write_text(yaml.safe_dump({"providers": {"other": {"baseUrl": "x"}}}), encoding="utf-8")

        run([], d)
        first = load_models(d)
        p = first["providers"]["litellm"]
        assert p["baseUrl"] == BASE_URL + "/v1"
        assert p["apiKey"] == "LITELLM_MASTER_KEY"  # env indirection, never the value
        assert p["authHeader"] is True
        assert p["modelOverrides"]["lumo-max"]["name"] == "lumo-max-web"
        assert p["modelOverrides"]["lumo-lite"]["contextWindow"] == 262144
        assert p["modelOverrides"]["lumo-max"]["reasoning"] is False
        assert p["modelOverrides"]["lumo-max"]["api"] == "openai-completions"
        assert first["providers"]["other"] == {"baseUrl": "x"}
        assert list(first["providers"].keys()).count("litellm") == 1

        before = (d / "models.yml").read_text(encoding="utf-8")
        run([], d)  # second run: "already wired", no yaml change
        assert (d / "models.yml").read_text(encoding="utf-8") == before

        # .env gets the master key line (value never in yaml/stdout).
        (d / "_state").mkdir(parents=True, exist_ok=True)
        (d / "_state" / "master.key").write_text("sk-test-key-value\n", encoding="utf-8")
        run([], d)
        envfile = d / ".env"
        assert envfile.exists()
        lines = envfile.read_text(encoding="utf-8").strip().splitlines()
        assert "LITELLM_MASTER_KEY=sk-test-key-value" in lines
        assert all("sk-test-key-value" not in l or l.startswith("LITELLM_MASTER_KEY=") for l in lines)

        # --remove tears the wiring out.
        run(["--remove"], d)
        after = load_models(d)
        assert "litellm" not in after.get("providers", {})
        assert after["providers"]["other"] == {"baseUrl": "x"}
        assert not any(l.startswith("LITELLM_MASTER_KEY=") for l in (d / ".env").read_text(encoding="utf-8").splitlines())

        # Removing twice is fine.
        run(["--remove"], d)
    finally:
        shutil.rmtree(d, ignore_errors=True)


def test_remove_drops_litellm_fallback_chain_keys():
    d = pathlib.Path(tempfile.mkdtemp(prefix="omp-wire-"))
    try:
        (d / "config.yml").write_text(
            yaml.safe_dump(
                {
                    "retry": {
                        "modelFallback": True,
                        "fallbackChains": {
                            "default": ["lumo-api/lumo-max"],
                            "litellm/lumo-max": ["lumo-api/lumo-max"],
                            "litellm/lumo-lite": ["lumo-api/lumo-lite"],
                            "advisor": ["lumo-api/lumo-lite"],
                        },
                        "fallbackOn": "any",
                    }
                }
            ),
            encoding="utf-8",
        )
        (d / "models.yml").write_text("", encoding="utf-8")
        run(["--remove"], d)
        with open(d / "config.yml", encoding="utf-8") as f:
            cfg = yaml.safe_load(f)
        chains = cfg["retry"]["fallbackChains"]
        assert set(chains) == {"default", "advisor"}
        assert chains["default"] == ["lumo-api/lumo-max"]
        assert cfg["retry"]["modelFallback"] is True
    finally:
        shutil.rmtree(d, ignore_errors=True)
