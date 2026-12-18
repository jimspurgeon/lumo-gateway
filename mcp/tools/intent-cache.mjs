// Intent caches: TWO stores with opposite trust polarity, both in server memory.
//
// 1. MODEL SUMMARY (claims space): the agent's running summary of session
//    context and user intent, refreshed via state_intent. The gate's approver
//    reads it as UNVERIFIED claims and stays skeptical.
//
// 2. USER-CONFIRMED INTENT (authoritative): the user's answers to the intent
//    card - a plain-language summary they said yes to, plus multiple-choice
//    answers about what they want. The approver trusts these the way it
//    trusts standing orders: they are the user's own words.
//
// SESSION-SCOPED, in-memory only, keyed by state dir; nothing on disk.
const CACHES = new Map();

function cache(env = process.env) {
  const key = (env && env.CLAUDE_LUMO_STATE_DIR) || 'default';
  if (!CACHES.has(key)) CACHES.set(key, { seq: 0, summary: null, confirmations: [] });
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

// USER-CONFIRMED INTENT: appended when the user answers the intent card.
// Immutable append; each entry keeps the summary the user said yes to, the
// plain-language description of what the agent wanted to do, and the
// multiple-choice answers verbatim.
export function recordIntentConfirmation({ summary, plain_action, answers, correction, verdict }, env = process.env) {
  const c = cache(env);
  const entry = {
    seq: c.confirmations.length,
    ts: Date.now(),
    iso: new Date().toISOString(),
    summary: summary ? String(summary).slice(0, 2000) : null,
    plain_action: plain_action ? String(plain_action).slice(0, 500) : null,
    answers: Array.isArray(answers)
      ? answers.slice(0, 6).map((a) => ({ q: String(a && a.q || '').slice(0, 400), a: String(a && a.a || '').slice(0, 400) }))
      : [],
    correction: correction ? String(correction).slice(0, 1000) : null,
    verdict: verdict || 'YES',
  };
  c.confirmations.push(entry);
  return entry;
}

// Newest first.
export function readIntentConfirmations(env = process.env) {
  return cache(env).confirmations.slice().reverse();
}

// Digest for the gate's evidence pack and the intent card: the user's confirmed
// intent, labeled authoritative. Newest first.
export function confirmedIntentDigest(env = process.env, n = 5) {
  const list = readIntentConfirmations(env).slice(0, n);
  if (!list.length) return '(the user has not confirmed any intent this session yet)';
  return list.map((e, i) => {
    const lines = [];
    lines.push((i + 1) + '. [' + e.iso + '] user confirmed (' + e.verdict + '): ' + (e.summary || e.correction || '(no summary text)'));
    if (e.plain_action) lines.push('   about: ' + e.plain_action);
    for (const qa of e.answers) lines.push('   - Q: ' + qa.q + ' -> A: ' + qa.a);
    if (e.correction) lines.push('   user wording correction: ' + e.correction);
    return lines.join('\n');
  }).join('\n');
}

export const stateIntentTool = {
  name: 'state_intent',
  description: 'Record YOUR running summary of the session context, the user\'s intent, and their standing directives - one or two sentences in plain language, refreshed before you make gated calls each turn. The gate\'s approver reads it as UNVERIFIED claims. When the approver is unsure whether your summary matches what the user actually wants, the user gets an intent card: they see your summary (in plain language, no commands or jargon) and answer multiple-choice questions about what they want. Their answers are saved as confirmed intent that the gate trusts for the rest of the session. Not gated: this only ever touches your own claims, never the real world.',
  inputSchema: {
    type: 'object',
    properties: {
      summary: { type: 'string', description: 'Plain-language summary of what the user wants right now, plus any directives in force. No command text, paths, or jargon - this is shown to the user on the intent card.' },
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
