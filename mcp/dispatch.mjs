// Guarded dispatcher: wraps tool.run with gate approval for GUARDED_TOOLS members.
// INTENT-CONSENT CHOKE POINT: every confirm verdict flows through
// approveGuardedWithCard, which shows the user an INTENT CARD (plain-language
// summary + multiple-choice intent questions; never command text) via the
// OS-level corner card. The user's answers are saved to the confirmed-intent
// cache, which the approver reads as authoritative for the rest of the session.
// Fail-closed everywhere; a timeout is a PARK, not a denial.
import { approveGuarded, GUARDED_TOOLS, commandTouchesNetwork, setNetworkQuarantine } from './tools/gate.mjs';
import { nativeAsk } from './lib/native-ask.mjs';
import { ordersDigest, recordStandingOrder } from './tools/standing-orders.mjs';
import { readIntentSummary, recordIntentConfirmation, currentConversationId } from './tools/intent-cache.mjs';

// Compose the INTENT CARD spec. No command text, no paths, no jargon: the user
// is asked what they want, not what to permit.
function intentCardSpec(tool, verdict, args, env) {
  const ic = readIntentSummary(env) || {};
  const modelSummary = ic.summary || '';
  const plainAction = verdict.plain || toolLabel(tool);
  // The approver's plain text usually already says what the agent wants ("The
  // agent wants to ..."). Only prefix a lead-in when it doesn't, so the card
  // never reads "The agent wants to: The agent wants to ...".
  const actionLine = /^\s*(the )?agent wants/i.test(plainAction) ? plainAction : 'Right now: ' + plainAction;
  const summary = verdict.destructive
    ? plainAction + (modelSummary ? '\n\nYour stated goal: ' + modelSummary : '')
    : (modelSummary || plainAction) + (plainAction && plainAction !== modelSummary ? '\n\n' + actionLine : '');
  const questions = Array.isArray(verdict.questions) && verdict.questions.length
    ? verdict.questions
    : [{ q: 'Is this what you want the agent to be doing?', options: ['Yes, go ahead', 'No, stop'] }];
  return {
    header: verdict.destructive ? 'Please confirm this one' : 'Is this what you want?',
    summary,
    questions,
  };
}

function toolLabel(tool) {
  switch (tool) {
    case 'write_file': case 'write_chunked': case 'edit_files': case 'apply_patch': return 'make changes to files';
    case 'run_cmd': case 'build_and_tail': case 'test_summary': return 'run a command';
    case 'save_state': return 'save progress notes';
    case 'snapshot': case 'restore': return 'take or revert a checkpoint';
    case 'omp_task': return 'hand a piece of the work to a helper agent';
    default: return 'take an action';
  }
}

function describeAnswers(answers) {
  if (!Array.isArray(answers) || !answers.length) return '';
  return answers.map((a) => a.q + ' -> ' + a.a).join('; ');
}

// Single choke point. opts.askFn is the injectable card (tests). Returns:
//   { allowed: true, confirmed?: true, reason }
//   { allowed: false, reason }
//   { allowed: false, needSummary: true, reason }  (agent must call state_intent first)
export async function approveGuardedWithCard(call, opts = {}) {
  const verdict = await approveGuarded(call, opts);
  if (verdict.allowed) return verdict;
  if (verdict.needSummary) return verdict; // no card: tell the agent to state_intent

  const ask = opts.askFn || nativeAsk;
  const processOptOut = !opts.askFn && process.env.LUMO_GATE_NATIVE_ASK === '0';
  const cardOptOut = (call.env && call.env.LUMO_GATE_NATIVE_ASK === '0') || processOptOut;
  if (cardOptOut) return verdict;

  // Tier-1 hard deny: no card. A malicious/destructive verdict stands; the
  // intent card is for intent questions, never a way to wave through a deny.
  if (!verdict.confirm) return verdict;

  // CONFIRM verdict: show the intent card. Pin the conversation that asked so
  // the answer lands there even if another chat calls state_intent meanwhile.
  const convId = currentConversationId(call.env);
  const spec = intentCardSpec(call.tool, verdict, call.args, call.env);
  const answer = await ask(spec, { env: call.env });
  return handleAnswer(answer, call, verdict, opts, convId);
}

function handleAnswer(answer, call, verdict, opts, convId = null) {
  const env = call.env;
  const ic = readIntentSummary(env) || {};
  const modelSummary = ic.summary || verdict.plain || '(model summary unavailable)';
  const verdictWord = answer && typeof answer === 'object' ? answer.verdict : null;
  const correction = answer && typeof answer === 'object' ? String(answer.correction || '').trim() : '';
  const answers = answer && typeof answer === 'object' && Array.isArray(answer.answers) ? answer.answers : [];

  // Legacy string answers (injected test fakes / older callers).
  if (typeof answer === 'string') {
    if (answer === 'ALLOW') return { allowed: true, confirmed: true, reason: 'user affirmed their intent via the intent card: ' + modelSummary };
    if (answer.startsWith('ALLOW_ORDER::')) {
      const rule = answer.slice('ALLOW_ORDER::'.length).trim();
      if (rule) recordStandingOrder(rule, 'intent card, during: ' + call.tool, env);
      return { allowed: true, confirmed: true, reason: 'user affirmed their intent via the intent card; note recorded: ' + rule };
    }
    if (answer === 'DENY') return { allowed: false, reason: (verdict.reason || 'gate blocked') + ' [the user answered NO on the intent card: their intent is NOT this - do not retry, ask what they want.]' };
    return { allowed: false, reason: (verdict.reason || 'gate blocked') + ' [the intent card timed out or could not display - NOT a denial. PARK this action and the unconfirmed summary; tell the user plainly.]' };
  }

  if (verdictWord === 'YES') {
    // The user affirmed the model's plain-language summary (plus any answers
    // and correction). Save it as confirmed intent; the action may proceed.
    recordIntentConfirmation({
      summary: correction || modelSummary,
      plain_action: verdict.plain || call.action_summary,
      answers,
      correction: correction || null,
      verdict: 'YES',
    }, env, convId);
    return { allowed: true, confirmed: true, reason: 'user confirmed the intent summary via the intent card: ' + (correction || modelSummary) + (answers.length ? ' | answers: ' + describeAnswers(answers) : '') };
  }
  if (verdictWord === 'CORRECT') {
    // The user corrected the wording but is not vetoing: record the correction
    // as confirmed intent and let the action proceed when it still fits.
    if (correction) {
      recordIntentConfirmation({
        summary: correction,
        plain_action: verdict.plain || call.action_summary,
        answers,
        correction,
        verdict: 'CORRECT',
      }, env, convId);
      return { allowed: true, confirmed: true, reason: 'user corrected the intent summary via the intent card: ' + correction + (answers.length ? ' | answers: ' + describeAnswers(answers) : '') };
    }
    return { allowed: false, reason: (verdict.reason || 'gate blocked') + ' [user said the summary was not quite right but gave no wording - PARK and ask what they want.]' };
  }
  if (verdictWord === 'NO') {
    return { allowed: false, reason: (verdict.reason || 'gate blocked') + ' [the user answered NO on the intent card: their intent is NOT this - do not retry, ask what they want.]' };
  }

  // TIMEOUT / null / spawn failure: park, not a denial.
  return {
    allowed: false,
    reason: (verdict.reason || 'gate blocked') + ' [intent card timed out or could not display - the user may be AWAY, this is NOT a denial. PARK this action - do not retry it, do not treat it as refused. Continue with work that needs no authorization, and tell the user plainly that this decision is waiting for them.]',
  };
}

export function wrapGate(toolsRegistry, opts = {}) {
  const { apiFn } = opts;
  const env = opts.env ?? process.env;
  return toolsRegistry.map((tool) => {
    if (!GUARDED_TOOLS.has(tool.name)) return tool;
    return {
      ...tool,
      async run(args) {
        const verdict = await approveGuardedWithCard({
          tool: tool.name,
          args,
          action_summary: summarize(tool.name, args),
          task_intent: args.task_intent ?? '(not stated)',
          evidence_paths: args.evidence_paths ?? [],
          reason: args.force_reason,
          env,
        }, { ...opts, env });
        if (verdict.allowed) return tool.run(args);
        const err = new Error(verdict.reason);
        err.gateBlocked = true;
        throw err;
      },
    };
  });
}

// Quarantine hook: called by exec.mjs after building its command line.
export function noteCommandForQuarantine(tool, args) {
  if (tool === 'run_cmd' && typeof args?.cmd === 'string' && commandTouchesNetwork(args.cmd)) {
    setNetworkQuarantine(args.cmd);
  }
}

export { approveGuarded, GUARDED_TOOLS, commandTouchesNetwork, setNetworkQuarantine, isNetworkQuarantined } from './tools/gate.mjs';

function summarize(tool, args = {}) {
  switch (tool) {
    case 'run_cmd':
    case 'build_and_tail':
      return `run command: ${args.cmd}`;
    case 'write_file':
      return `write ${args.path}`;
    case 'edit_files':
      return `edit ${(args.edits ?? []).map((e) => e.path).join(', ')}`;
    case 'apply_patch':
      return 'apply patch';
    case 'save_state':
      return `save state '${args.name}'`;
    case 'snapshot':
      return `snapshot '${args.label}'`;
    case 'restore':
      return `restore '${args.label}'`;
    default:
      return JSON.stringify(args).slice(0, 200);
  }
}
