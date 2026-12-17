// Model-authored intent cache: the agent's running summary of session context
// and user intent, maintained BY THE MODEL in server memory. This is CLAIMS
// SPACE, deliberately separate from the human's standing-orders store:
// the approver reads both but weighs them differently (user-verbatim =
// authoritative, model summary = unverified claims requiring skepticism).
// SESSION-SCOPED, in-memory only, keyed by state dir; nothing on disk.
// Written via the state_intent tool (NOT gated: it touches only model claims,
// never the real world; every real mutation remains fully gated).
const CACHES = new Map();

function cache(env = process.env) {
  const key = (env && env.CLAUDE_LUMO_STATE_DIR) || 'default';
  if (!CACHES.has(key)) CACHES.set(key, { seq: 0, summary: null });
  return CACHES.get(key);
}

// SET semantics, not append: the agent refreshes one running summary per turn
// (stale summaries are replaced, never accumulated into a misleading log).
export function recordIntentSummary(summary, note, env = process.env) {
  const c = cache(env);
  c.seq += 1;
  c.ts = Date.now();
  c.iso = new Date().toISOString();
  c.summary = String(summary).slice(0, 2000);
  return true;
}

export function readIntentSummary(env = process.env) {
  const c = cache(env);
  return c.summary ? { ...c } : null;
}

// Digest for the gate's evidence pack: explicitly labeled as UNVERIFIED claims.
export function intentDigest(env = process.env) {
  const c = readIntentSummary(env);
  if (!c) return '(the model has not summarized session intent this session)';
  return '[' + c.iso + '] (turn ' + c.seq + ') ' + c.summary;
}

export const stateIntentTool = {
  name: 'state_intent',
  description: 'Record YOUR running summary of the session context, the user\'s intent, and their standing directives - one or two sentences, refreshed before you make gated calls each turn. The gate\'s approver reads it alongside the user\'s own verified statements, but treats yours as unverified claims. If the approver is unsure whether your summary matches what the user actually wants, the user gets a one-click confirmation card; a confirmed summary is remembered for the session. Not gated: this only ever touches your own claims, never the real world.',
  inputSchema: {
    type: 'object',
    properties: {
      summary: { type: 'string', description: 'One or two sentences: what the user wants right now, plus any directives in force. Plain language, no padding.' },
      task_intent: { type: 'string', description: 'Why (audit trail).' },
    },
    required: ['summary'],
  },
  mutating: false,
  async run({ summary }) {
    recordIntentSummary(summary, null, process.env);
    return 'intent summary recorded for this session (turn ' + readIntentSummary(process.env).seq + ')';
  },
};

export const INTENT_TOOLS = [stateIntentTool];
