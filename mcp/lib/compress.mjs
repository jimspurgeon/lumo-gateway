// Output discipline: redact secrets BEFORE truncation, normalize absolute paths
// under LUMO_HARNESS_ROOT to root-relative, truncate with a paging hint.
import { getRoot } from "./root.mjs";

const REDACTIONS = [
  // Bearer/basic auth headers
  [/(\b(?:Authorization|Proxy-Authorization)\s*:\s*)(?:Bearer\s+|Basic\s+)?[A-Za-z0-9\-._~+/=]+/gi, "$1[REDACTED]"],
  // JSON / query-string key-value secret pairs: "api_key": "...", token=...&...
  [/("(?:api[_-]?key|apikey|token|access[_-]?token|secret|password|client[_-]?secret|auth)"\s*:\s*)"[^"]*"/gi, '$1"[REDACTED]"'],
  // dotenv / env-dump forms: TOKEN=..., API_KEY=...
  [/((?:export\s+)?(?:API[_-]?KEY|APIKEY|TOKEN|ACCESS[_-]?TOKEN|SECRET|PASSWORD|CLIENT[_-]?SECRET)[A-Z0-9_-]*\s*[=:]\s*)\S+/gi, "$1[REDACTED]"],
];

export function redact(text) {
  let out = text;
  for (const [re, sub] of REDACTIONS) out = out.replace(re, sub);
  return out;
}

// Replace absolute paths under the harness root with root-relative paths.
export function relativize(text, root = getRoot()) {
  // Work on forward-slash forms too (git, node tools often print posix-ish paths on Windows).
  const normalized = root.replace(/[\\/]+$/, "");
  const variants = [normalized, normalized.replace(/\\/g, "/")].filter(
    (v, i, a) => v.includes("/") || v.includes("\\")
  );
  let out = text;
  for (const v of [...new Set(variants)]) {
    const esc = v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    out = out.replace(new RegExp(`${esc}[\\\\/]`, "g"), "");
  }
  return out;
}

export function compress(text, { maxBytes = 24 * 1024, root } = {}) {
  let out = relativize(redact(String(text)), root);
  const total = Buffer.byteLength(out, "utf8");
  if (total <= maxBytes) return out;
  // Truncate at a byte boundary without splitting a UTF-8 codepoint.
  const buf = Buffer.from(out, "utf8");
  let cut = maxBytes;
  while (cut > 0 && (buf[cut] & 0xc0) === 0x80) cut--;
  out = buf.subarray(0, cut).toString("utf8");
  return `${out}\n[truncated ${total - maxBytes} of ${total} bytes; use list_tree/read_batch with narrower scope]`;
}
