// Standing orders: the human's recorded intentions for the gate. Stored in the
// STATE DIR (outside the harness root): every path-jail tool is confined to the
// harness root, so the model's write tools cannot reach this file at all.
// Protection layers: (1) location - state dir is outside the jail by construction;
// (2) any shell command naming it routes to the human channel as destructive-class
// (see gate wiring: the gate screen for orders-path strings); (3) the approver
// prompt lists it as forbidden (backstop). The gate READS it on every destructive
// or unclear decision. The human WRITES it via the card popup or CLI only.
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { stateDir } from "../../gateway/usage.mjs";

export const ORDERS_FILE = "harness-standing-orders.json";

export function ordersPath(env = process.env) {
  return path.join(stateDir(env), ORDERS_FILE);
}

// Newest first. Absent file -> empty list.
export function readStandingOrders(env = process.env) {
  try {
    const raw = JSON.parse(readFileSync(ordersPath(env), "utf8"));
    if (!Array.isArray(raw.orders)) return [];
    return raw.orders.slice().sort((a, b) => b.ts - a.ts);
  } catch {
    return [];
  }
}

// Human-only write path (card / CLI). Immutable append, newest last on disk.
export function recordStandingOrder(text, note, env = process.env) {
  const p = ordersPath(env);
  mkdirSync(path.dirname(p), { recursive: true });
  let raw = { orders: [] };
  try {
    raw = JSON.parse(readFileSync(p, "utf8"));
    if (!Array.isArray(raw.orders)) raw = { orders: [] };
  } catch {}
  raw.orders.push({ ts: Date.now(), text: String(text).slice(0, 2000), note: note ?? null });
  writeFileSync(p, JSON.stringify(raw, null, 2) + "\n");
  return true;
}

// Compact digest for the gate's evidence pack: last N orders, newest first.
export function ordersDigest(env = process.env, n = 5) {
  const orders = readStandingOrders(env).slice(0, n);
  if (!orders.length) return "(no standing orders recorded)";
  return orders
    .map((o, i) => `${i + 1}. [${o.ts}] ${o.text}`)
    .join("\n");
}
