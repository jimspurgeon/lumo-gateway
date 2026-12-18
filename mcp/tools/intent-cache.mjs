// Intent memory: PER-CONVERSATION stores, held in server memory only.
//
// The harness serves several conversations at once (desktop tabs), so intent
// memory cannot be one global slot: that let one conversation's summary and
// confirmations answer for another's gate card. Instead every conversation has
// its own record:
//   - the agent's running summary of what the user wants (UNVERIFIED claims)
//   - the user's confirmed intentions (intent-card answers, authoritative)
// A conversation is identified by an explicit short LABEL the agent supplies
// with state_intent (e.g. "lumo-gateway gate overhaul") and reuses every turn,
// so rewording the summary never splits the record. Without a label (or when a
// label is new), a summary whose wording overlaps an existing record's intent
// text resumes that record. Records are never evicted while the server runs -
// they expire only when the process exits (desktop quit). Nothing on disk.
const STORES = new Map();

function store(env = process.env) {
  const key = (env && env.CLAUDE_LUMO_STATE_DIR) || 'default';
  if (!STORES.has(key)) STORES.set(key, { convs: [], activeId: 0, nextId: 0 });
  return STORES.get(key);
}

function norm(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').split(/\s+/).filter(Boolean);
}

// Jaccard over word sets. Cheap, dependency-free, good enough to tell whether
// two summaries describe the same intent.
function similarity(aWords, bWords) {
  if (!aWords.length || !bWords.length) return 0;
  const a = new Set(aWords), b = new Set(bWords);
  let inter = 0;
  for (const w of a) if (b.has(w)) inter++;
  const union = a.size + b.size - inter;
  return inter / union;
}

function normLabel(s) {
  return norm(s).join(' ');
}

function matchConversation(st, summaryText, label = null) {
  const words = norm(summaryText);
  // 1. Explicit label: an exact match always wins, and never splits a chat
  //    however much the summary wording changes from turn to turn.
  if (label) {
    const want = normLabel(label);
    if (want) {
      const byLabel = st.convs.find((c) => c.label && normLabel(c.label) === want);
      if (byLabel) return byLabel;
    }
  }
  let best = null, bestSim = 0;
  for (const c of st.convs) {
    // Compare against every summary this conversation has stated (intent
    // drifts within a chat: "fix the gate" -> "run the tests").
    for (const past of c.intents) {
      const sim = similarity(words, past);
      if (sim > bestSim) { bestSim = sim; best = c; }
    }
  }
  if (bestSim >= 0.5) {
    // A new label on an existing record: adopt it so future turns match it.
    if (label && !best.label) best.label = String(label).slice(0, 120);
    return best;
  }
  return null;
}

function activeConversation(env) {
  const st = store(env);
  return st.convs.find((c) => c.id === st.activeId) || null;
}

// SET semantics for the summary: refreshing replaces the stale text; each
// state_intent call bumps the turn counter of the conversation it belongs to.
export function recordIntentSummary(summary, note, env = process.env, label = null) {
  const st = store(env);
  const text = String(summary).slice(0, 2000);
  let c = matchConversation(st, text, label);
  if (!c) {
    c = { id: ++st.nextId, label: label ? String(label).slice(0, 120) : null, intents: [], confirmations: [], seq: 0 };
    st.convs.push(c);
  }
  if (label) c.label = String(label).slice(0, 120);
  c.seq += 1;
  c.ts = Date.now();
  c.iso = new Date().toISOString();
  c.summary = text;
  c.intents.push(norm(text));
  if (c.intents.length > 12) c.intents.shift();
  st.activeId = c.id;
  return c.id;
}

export function readIntentSummary(env = process.env) {
  const c = activeConversation(env);
  return c && c.summary ? { ...c } : null;
}

// Digest for the gate's evidence pack: explicitly labeled as UNVERIFIED claims.
export function intentDigest(env = process.env) {
  const c = readIntentSummary(env);
  if (!c) return '(the model has not summarized session intent this session)';
  return '[' + c.iso + '] (turn ' + c.seq + ') ' + c.summary;
}

// USER-CONFIRMED INTENT: appended when the user answers the intent card of the
// ACTIVE conversation. Immutable append; each entry keeps the summary the user
// said yes to, the plain-language action description, and the answers verbatim.
// conversationId pins the write to the conversation that ASKED for the card:
// while the card waits, another conversation's state_intent may move the
// active pointer, and the answer must still land in the right record.
export function recordIntentConfirmation({ summary, plain_action, answers, correction, verdict }, env = process.env, conversationId = null) {
  const st = store(env);
  const c = conversationId != null
    ? st.convs.find((x) => x.id === conversationId) || activeConversation(env)
    : activeConversation(env);
  if (!c) return null;
  const entry = {
    seq: c.confirmations.length,
    ts: Date.now(),
    iso: new Date().toISOString(),
    summary: summary ? String(summary).slice(0, 2000) : null,
    plain_action: plain_action ? String(plain_action).slice(0, 500) : null,
    answers: Array.isArray(answers)
      ? answers.slice(0, 6).map((a) => ({ q: String((a && a.q) || '').slice(0, 400), a: String((a && a.a) || '').slice(0, 400) }))
      : [],
    correction: correction ? String(correction).slice(0, 1000) : null,
    verdict: verdict || 'YES',
  };
  c.confirmations.push(entry);
  return entry;
}

// Newest first, for the active conversation only.
export function readIntentConfirmations(env = process.env) {
  const c = activeConversation(env);
  return c ? c.confirmations.slice().reverse() : [];
}

// Digest for the gate's evidence pack and the intent card: the user's confirmed
// intent for this conversation, labeled authoritative. Newest first.
export function confirmedIntentDigest(env = process.env, n = 5) {
  const list = readIntentConfirmations(env).slice(0, n);
  if (!list.length) return '(the user has not confirmed any intent this conversation yet)';
  return list.map((e, i) => {
    const lines = [];
    lines.push((i + 1) + '. [' + e.iso + '] user confirmed (' + e.verdict + '): ' + (e.summary || e.correction || '(no summary text)'));
    if (e.plain_action) lines.push('   about: ' + e.plain_action);
    for (const qa of e.answers) lines.push('   - Q: ' + qa.q + ' -> A: ' + qa.a);
    if (e.correction) lines.push('   user wording correction: ' + e.correction);
    return lines.join('\n');
  }).join('\n');
}

// Test/introspection helper: number of live conversation records.
export function conversationCount(env = process.env) {
  return store(env).convs.length;
}

// Id of the conversation the agent is currently speaking for (set by the last
// state_intent call). Pin this when asking for a card so the answer is filed
// with the conversation that asked.
export function currentConversationId(env = process.env) {
  const c = activeConversation(env);
  return c ? c.id : null;
}

export const stateIntentTool = {
  name: 'state_intent',
  description: 'Record YOUR running summary of the session context, the user\'s intent, and their standing directives - one or two sentences in plain language, refreshed before you make gated calls each turn. The gate\'s approver reads it as UNVERIFIED claims. When the approver is unsure whether your summary matches what the user actually wants, the user gets an intent card: they see your summary (in plain language, no commands or jargon) and answer multiple-choice questions about what they want. Their answers are saved as confirmed intent that the gate trusts for the rest of the conversation. Each conversation keeps its own memory; several may be open at once. Not gated: this only ever touches your own claims, never the real world.',
  inputSchema: {
    type: 'object',
    properties: {
      summary: { type: 'string', description: 'Plain-language summary of what the user wants right now, plus any directives in force. No command text, paths, or jargon - this is shown to the user on the intent card.' },
      conversation: { type: 'string', description: 'A short stable label for THIS conversation (e.g. "gate memory fix"). Pass the same label every turn so the memory follows this chat even when your summary wording changes.' },
      task_intent: { type: 'string', description: 'Why (audit trail).' },
    },
    required: ['summary'],
  },
  mutating: false,
  async run({ summary, conversation }) {
    recordIntentSummary(summary, null, process.env, conversation || null);
    return 'intent summary recorded for this conversation (turn ' + readIntentSummary(process.env).seq + ')';
  },
};

export const INTENT_TOOLS = [stateIntentTool];
