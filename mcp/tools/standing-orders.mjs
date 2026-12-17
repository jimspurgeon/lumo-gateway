// Session-scoped standing orders: the human's recorded intentions for the gate.
// SESSION MEMORY ONLY: orders live in this server process's memory and vanish
// on disconnect/reconnect (the session boundary). Entries carry the timestamp
// and the context of the decision that prompted them. The store is keyed by
// state dir so tests stay isolated. NOTHING is ever written to disk: there is
// no file for the model to tamper with. Additions happen only through the
// human channel (corner card), never through model tool calls - the shared
// approver config auto-denies modification attempts.
const STORES = new Map();

function store(env = process.env) {
  const key = (env && env.CLAUDE_LUMO_STATE_DIR) || 'default';
  if (!STORES.has(key)) STORES.set(key, []);
  return STORES.get(key);
}

// Newest first. A monotonic seq breaks timestamp ties (orders recorded in the
// same millisecond would otherwise sort in insertion order - oldest first).
export function readStandingOrders(env = process.env) {
  return store(env).slice().sort((a, b) => b.seq - a.seq);
}

// Human-only write path (corner card / in-process CLI). Immutable append;
// each entry records WHEN it was recorded and WHAT decision prompted it.
export function recordStandingOrder(text, note, env = process.env) {
  const arr = store(env);
  arr.push({
    seq: arr.length,
    ts: Date.now(),
    iso: new Date().toISOString(),
    text: String(text).slice(0, 2000),
    note: note ?? null,
  });
  return true;
}

// Compact digest for the gate's evidence pack and the card body: newest first,
// each line stamped with the recording time and context.
export function ordersDigest(env = process.env, n = 5) {
  const orders = readStandingOrders(env).slice(0, n);
  if (!orders.length) return '(no standing orders recorded this session)';
  return orders
    .map((o, i) => i + 1 + '. [' + o.iso + ']' + (o.note ? ' (' + o.note + ')' : '') + ' ' + o.text)
    .join('\n');
}
