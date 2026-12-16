// One-shot OpenAI-compatible calls to lumo-api.proton.me/v1. The ONLY network path
// besides run_cmd. Key from LUMO_API_KEY; never logged. Usage recorded to the
// shared ledger via gateway/usage.mjs recordApi. Injectable for tests.
import { stateDir, recordApi } from "../../gateway/usage.mjs";

const API_BASE = "https://lumo-api.proton.me/v1";
export const MODEL = "lumo-lite";

/**
 * chatOnce({ messages, temperature?, timeoutMs?, fetchImpl?, apiKey?, sessionId?, env? })
 * Returns { content, usage } or throws on HTTP/transport failure.
 */
export async function chatOnce({
  messages,
  temperature = 0,
  timeoutMs = 30000,
  fetchImpl = fetch,
  apiKey = process.env.LUMO_API_KEY,
  sessionId,
  env = process.env,
}) {
  if (!apiKey) throw new Error("LUMO_API_KEY not set");
  const res = await fetchImpl(`${API_BASE}/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({ model: MODEL, messages, temperature }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`api ${res.status}`);
  const body = await res.json();
  const content = body.choices?.[0]?.message?.content ?? "";
  try {
    recordApi(stateDir(env), { model: MODEL, usage: body.usage, sessionId });
  } catch {} // ledger is best-effort; never fail the call over bookkeeping
  return { content, usage: body.usage };
}

// Extract the first JSON object from a model reply (tolerates code fences).
export function extractJson(text) {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  const candidate = fenced ? fenced[1] : text;
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("no JSON object in reply");
  return JSON.parse(candidate.slice(start, end + 1));
}
