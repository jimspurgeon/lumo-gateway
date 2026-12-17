// Guarded dispatcher: wraps tool.run with gate approval for GUARDED_TOOLS members.
// Async-aware: the protocol layer already awaits run results.
// Card wiring: every blocked gate verdict flows through approveGuardedWithCard,
// the single choke point for the OS-level human channel (corner card), ON BY
// DEFAULT (opt out with LUMO_GATE_NATIVE_ASK=0). Fail-closed everywhere.
// ALLOW_ORDER verdicts record the typed rule as a standing order (human words)
// before executing.
import { approveGuarded, GUARDED_TOOLS, commandTouchesNetwork, setNetworkQuarantine } from './tools/gate.mjs';
import { nativeAsk } from './lib/native-ask.mjs';
import { ordersDigest, recordStandingOrder } from './tools/standing-orders.mjs';
import { readIntentSummary } from './tools/intent-cache.mjs';

// Compose the card body: the action, the gate reason, the model's claims
// (labeled as claims), and standing-order context.
function cardBody(tool, verdict, args, env) {
  const summary = verdict.summary || (args && args.cmd) || JSON.stringify(args).slice(0, 200);
  const reason = String(verdict.reason || '').split('; escalate')[0].trim() + '.';
  const lines = [
    'GATE ESCALATION - your decision is required.',
    '',
    'ACTION (' + tool + '): ' + summary,
    '',
    "GATE'S REASON:",
    reason,
    '',
    'THE MODEL CLAIMS:',
    '- task intent: ' + ((args && args.task_intent) || '(not stated)'),
    args && args.force_reason ? '- your prior confirmation: ' + args.force_reason : '',
    "(Claims are the model's words, not yours. Judge them against what you recall of this conversation.)",
    '',
    'STANDING ORDERS (yours, verbatim):',
    ordersDigest(env),
    '',
    'Allow = this action runs. Deny = it does not. Type a rule with Allow + remember to record it verbatim for the rest of this session.',
  ].filter(Boolean);
  return lines.join('\n');
}

function confirmCardBody(call, verdict) {
  const ic = readIntentSummary(call.env) || {};
  const modelSummary = ic.summary || '(the model has not summarized its read of your intent)';
  const lines = [
    'GATE INTENT CONFIRMATION - please verify before this runs.',
    '',
    'ACTION (' + call.tool + '): ' + call.action_summary,
    '',
    "THE MODEL UNDERSTANDS YOU WANT:",
    modelSummary,
    "The approver could not tell if this matches your actual intent.",
    'Allow = yes, that is what I want - it runs, and this understanding is remembered for the session.',
    'Deny = no - it does not run, and nothing is remembered.',
    "Allow + remember lets you correct the wording first; type your correction in the box below.",
    '',
    "GATE'S REASON:",
    String(verdict.reason || ''),
  ].filter(Boolean);
  return lines.join('\n');
}

// Single choke point: every blocked gate verdict flows through here when native
// ask is on by default (opt out with LUMO_GATE_NATIVE_ASK=0). Fail-closed: DENY,
// timeout (AUTO_DENY), or spawn failure (null) all leave the action blocked with
// the card context appended.
export async function approveGuardedWithCard(call, opts = {}) {
  const verdict = await approveGuarded(call, opts);
  if (verdict.allowed) return verdict;
  // Card kill switch: per-call opt-out always; process-wide opt-out only
  // for the REAL native ask - injected test fakes are safe by construction and must run.
  const ask = opts.askFn || nativeAsk;
  const processOptOut = !opts.askFn && process.env.LUMO_GATE_NATIVE_ASK === '0';
  const cardOptOut = (call.env && call.env.LUMO_GATE_NATIVE_ASK === '0') || processOptOut;
  if (cardOptOut) return verdict;
  if (verdict.confirm) {
    // CONFIRM-INTENT mode: the approver could not tell whether the model's summary
    // of the user's intent matches reality. One-click confirm card.
    // Allow = run + promote the summary into the user's verbatim cache as a
    // typed CONFIRMED INTENT entry, reused for similar calls (asked once, not repeatedly).
    // Allow + remember = correct the wording, then the correction is what gets recorded.
    const confirmAnswer = await ask(confirmCardBody(call, verdict), { env: call.env });
    const ic = readIntentSummary(call.env) || {};
    const modelSummary = ic.summary || '(model summary unavailable)';
    if (confirmAnswer === 'ALLOW' || (typeof confirmAnswer === 'string' && confirmAnswer.startsWith('ALLOW_ORDER::'))) {
      const typed = 'CONFIRMED INTENT (turn ' + (ic.seq || '?') + '): ' + modelSummary;
      const recorded = typeof confirmAnswer === 'string' && confirmAnswer.startsWith('ALLOW_ORDER::') ? confirmAnswer.slice('ALLOW_ORDER::'.length) : typed;
      recordStandingOrder(recorded, 'confirmed via corner card during: ' + call.tool + ' - ' + call.action_summary, call.env);
      return { allowed: true, forced: true, reason: 'user confirmed the intent summary via corner card; recorded for this session: ' + recorded };
    }
    const howC = confirmAnswer === 'DENY'
      ? 'explicitly denied by the user'
      : 'confirmation card timed out or could not display - the user may be AWAY, this is NOT a denial';
    return { allowed: false, forced: false, reason: (verdict.reason || 'gate blocked') + ' [user consulted on intent confirmation; ' + howC + '. If not denied: PARK this action and the unconfirmed summary.]' };
  }

  const withSummary = Object.assign({}, verdict, { summary: call.action_summary });
  const answer = await ask(cardBody(call.tool, withSummary, call.args, call.env), { env: call.env });
  if (answer === 'ALLOW') {
    return { allowed: true, forced: true, reason: 'human allowed via corner card: ' + (verdict.reason || '') };
  }
  if (typeof answer === 'string' && answer.startsWith('ALLOW_ORDER::')) {
    const rule = answer.slice('ALLOW_ORDER::'.length).trim();
    if (rule) {
      recordStandingOrder(rule, 'corner card, during: ' + call.tool + ' - ' + call.action_summary, call.env);
      return { allowed: true, forced: true, reason: 'human allowed via corner card; standing order recorded: ' + rule };
    }
  }
  const how = answer === 'DENY'
    ? 'explicitly denied by the user'
    : 'card timed out or could not display - the user may be AWAY, this is NOT a denial';
  return {
    allowed: false,
    forced: false,
    reason: (verdict.reason || 'gate blocked') + ' [human consulted via card; ' + how + '. If not denied: PARK this action - do not retry it, do not treat it as refused. Continue with work that needs no authorization, and tell the user plainly that this decision is waiting for them.]',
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
          force: args.force === true,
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

// Quarantine hook: called by exec.mjs after building its command line, so any
// network-touching command taints the session before the gate sees the NEXT
// guarded call.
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
