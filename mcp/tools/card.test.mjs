// Intent-card tests: approveGuardedWithCard choke point, the card spec (plain
// language, multiple-choice questions, NO command text), answer handling
// (YES records confirmed intent and runs; CORRECT records the correction;
// NO blocks; timeout is a PARK not a denial).
// All spawns are injected - no GUI appears during tests.
process.env.LUMO_GATE_NATIVE_ASK = '0';

import { test } from 'node:test';
import assert from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { approveGuardedWithCard } from '../dispatch.mjs';
import { recordIntentSummary, readIntentConfirmations } from './intent-cache.mjs';

function tmpEnv() {
  const dir = mkdtempSync(join(tmpdir(), 'lumo-card-'));
  process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
  return { CLAUDE_LUMO_STATE_DIR: dir };
}
function withSummary(env, text = 'user wants the test helper rewritten') {
  recordIntentSummary(text, null, env);
  return env;
}

const denyApprover = async () => ({ content: JSON.stringify({ approved: false, confidence: 0.95, reason: 'looks risky' }) });
const okApprover = async () => ({ content: JSON.stringify({ approved: true, confidence: 0.95, reason: 'fine' }) });
const confirmApprover = async () => ({ content: JSON.stringify({ approved: false, confidence: 0.6, reason: 'unclear fit', plain: 'the agent wants to tidy scratch files', questions: [{ q: 'Should the agent tidy scratch files?', options: ['Yes, tidy them', 'No, leave them'] }] }) });

const CALL = (env) => ({
  tool: 'write_file',
  args: { path: 'a.txt', content: 'x', task_intent: 'fixture' },
  action_summary: 'write a.txt',
  task_intent: 'fixture',
  evidence_paths: [],
  env,
});

test('needSummary verdict returns before any card spawn', async () => {
  const env = tmpEnv(); // no state_intent recorded
  let asked = false;
  const res = await approveGuardedWithCard(CALL(env), { apiFn: okApprover, askFn: async () => { asked = true; return { verdict: 'YES' }; }, env });
  assert.equal(res.allowed, false);
  assert.equal(res.needSummary, true);
  assert.equal(asked, false, 'no card without an intent summary');
});

test('allowed verdict passes through untouched (no card spawn)', async () => {
  const env = withSummary(tmpEnv());
  const res = await approveGuardedWithCard(CALL(env), { apiFn: okApprover, env });
  assert.equal(res.allowed, true);
  assert.equal(res.forced, undefined);
});

test('LUMO_GATE_NATIVE_ASK=0 opts out to chat-only escalation', async () => {
  const env = withSummary(tmpEnv());
  env.LUMO_GATE_NATIVE_ASK = '0';
  const res = await approveGuardedWithCard(CALL(env), { apiFn: denyApprover, env });
  assert.equal(res.allowed, false);
  assert.equal(res.confirm, undefined, 'raw verdict returned with no card suffix');
});

test('tier-1 hard deny: card is NOT shown, action stays blocked', async () => {
  const env = withSummary(tmpEnv());
  let asked = false;
  const res = await approveGuardedWithCard(CALL(env), { apiFn: denyApprover, askFn: async () => { asked = true; return { verdict: 'YES' }; }, env });
  assert.equal(res.allowed, false);
  assert.equal(asked, false, 'a hard deny is final: no intent card, no way to wave it through');
});

test('confirm verdict: card spec has plain summary + questions, no command text; YES records confirmed intent and allows', async () => {
  const env = withSummary(tmpEnv());
  let spec;
  const res = await approveGuardedWithCard(CALL(env), {
    apiFn: confirmApprover,
    askFn: async (s) => {
      spec = s;
      return { verdict: 'YES', correction: '', answers: [{ q: 'Should the agent tidy scratch files?', a: 'Yes, tidy them' }] };
    },
    env,
  });
  assert.equal(res.allowed, true);
  assert.equal(res.confirmed, true);
  // The spec the user sees: plain language, questions, no command.
  assert.ok(spec.summary.includes('user wants the test helper rewritten'), 'summary is the model intent summary');
  assert.ok(!spec.summary.includes('write_file'), 'no tool name in the user-facing summary');
  assert.ok(!spec.summary.includes('a.txt'), 'no paths in the user-facing summary');
  assert.ok(spec.questions.length === 1 && spec.questions[0].options.length === 2);
  const saved = readIntentConfirmations(env);
  assert.equal(saved.length, 1);
  assert.equal(saved[0].verdict, 'YES');
  assert.equal(saved[0].answers[0].a, 'Yes, tidy them');
  assert.ok(saved[0].plain_action.includes('tidy scratch files'));
});

test('CORRECT with wording records the correction and allows', async () => {
  const env = withSummary(tmpEnv());
  const res = await approveGuardedWithCard(CALL(env), {
    apiFn: confirmApprover,
    askFn: async () => ({ verdict: 'CORRECT', correction: 'I want the scratch files deleted, not tidied', answers: [] }),
    env,
  });
  assert.equal(res.allowed, true);
  const saved = readIntentConfirmations(env);
  assert.equal(saved[0].summary, 'I want the scratch files deleted, not tidied');
  assert.ok(res.reason.includes('corrected'));
});

test('NO is an explicit refusal: blocked and labeled', async () => {
  const env = withSummary(tmpEnv());
  const res = await approveGuardedWithCard(CALL(env), {
    apiFn: confirmApprover,
    askFn: async () => ({ verdict: 'NO', correction: '', answers: [] }),
    env,
  });
  assert.equal(res.allowed, false);
  assert.ok(res.reason.includes('answered NO'));
});

test('TIMEOUT and spawn failure are NOT denials: park semantics, fail closed', async () => {
  const env = withSummary(tmpEnv());
  const timeout = await approveGuardedWithCard(CALL(env), { apiFn: confirmApprover, askFn: async () => ({ verdict: 'TIMEOUT' }), env });
  assert.equal(timeout.allowed, false, 'still blocked');
  assert.ok(timeout.reason.includes('NOT a denial'), 'timeout labeled not-a-denial');
  assert.ok(timeout.reason.includes('PARK'), 'park instruction present');
  const spawnFail = await approveGuardedWithCard(CALL(env), { apiFn: confirmApprover, askFn: async () => null, env });
  assert.equal(spawnFail.allowed, false, 'still blocked');
  assert.ok(spawnFail.reason.includes('NOT a denial'));
  assert.ok(spawnFail.reason.includes('PARK'));
});

test('destructive-class command reaches the intent card with a plain-language question, no command text', async () => {
  const env = withSummary(tmpEnv());
  let spec;
  const res = await approveGuardedWithCard({
    tool: 'run_cmd',
    args: { cmd: 'rd /s /q orca/flappy', task_intent: 'cleanup' },
    action_summary: 'run command: rd /s /q orca/flappy',
    task_intent: 'cleanup',
    evidence_paths: [],
    env,
  }, {
    apiFn: denyApprover,
    askFn: async (s) => { spec = s; return { verdict: 'NO', correction: '', answers: [] }; },
    env,
  });
  assert.equal(res.allowed, false);
  assert.ok(spec.summary.includes('permanently delete or destroy'), 'plain summary explains the destructive nature');
  assert.ok(!/rd \/s|Rm creates|rm -rf/.test(spec.summary), 'no command text in the card');
  assert.ok(spec.questions.length >= 1, 'intent question present');
});
