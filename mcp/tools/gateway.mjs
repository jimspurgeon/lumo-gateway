// Tier B/C gateway_status: zero-arg read-only usage readout passthrough.
// Side-effect-free on import: reuses usage.mjs's exported helpers and replicates
// its :8790/quota probe (2s timeout, falls back to observations).
import { renderReadout, readWebStore, readApiStore, stateDir } from "../../gateway/usage.mjs";
import { compress } from "../lib/compress.mjs";

async function fetchLiveQuota() {
  try {
    const r = await fetch("http://127.0.0.1:8790/quota", { signal: AbortSignal.timeout(2000) });
    if (r.ok) return await r.json();
  } catch { /* proxy down: fall back to observations */ }
  return null;
}

export const gatewayStatusTool = {
  name: "gateway_status",
  description: "Show current Lumo usage/quota readout (web plane requests, API-plane spend). Read-only.",
  inputSchema: { type: "object", properties: {} },
  async run() {
    const env = process.env;
    const dir = stateDir(env);
    const readout = renderReadout({
      web: readWebStore(dir),
      api: readApiStore(dir),
      env,
      webLive: await fetchLiveQuota(),
    });
    return compress(readout);
  },
};

export const GATEWAY_TOOLS = [gatewayStatusTool];
