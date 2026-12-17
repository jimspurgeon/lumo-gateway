// Scratch: intent-cache test fix + wiring the new flow through gate/dispatch/info.
// Line-based, CRLF-immune. Deleted after run.
import { readFileSync, writeFileSync } from 'node:fs';

// 1. test fix: async signature for the await-import test.
{
  const p = 'mcp/tools/intent-cache.test.mjs';
  let src = readFileSync(p, 'utf8');
  const a = 'test("stores are separate from standing orders: different keyspaces, no bleed", () => {';
  if (!src.includes(a)) { console.log('FAIL: test sig'); process.exit(1); }
  src = src.replace(a, 'test("stores are separate from standing orders: different keyspaces, no bleed", async () => {');
  writeFileSync(p, src);
  console.log('test async fix');
}

// 2. registry: add INTENT_TOOLS.
{
  const p = 'mcp/registry.mjs';
  let src = readFileSync(p, 'utf8');
  if (src.includes('INTENT_TOOLS')) { console.log('registry already wired'); }
  else {
    src = src.replace('import { OMP_TASK_TOOLS } from "./tools/delegate.mjs";', 'import { OMP_TASK_TOOLS } from "./tools/delegate.mjs";\nimport { INTENT_TOOLS } from "./tools/intent-cache.mjs";');
    src = src.replace('  ...OMP_TASK_TOOLS,', '  ...OMP_TASK_TOOLS,\n  ...INTENT_TOOLS,');
    writeFileSync(p, src);
    console.log('registry wired');
  }
}

// 3. gate.mjs: import intentDigest; add both caches to the evidence pack with
// clear trust labels; new confirm verdict mode.
{
  const p = 'mcp/tools/gate.mjs';
  let src = readFileSync(p, 'utf8');
  if (src.includes('intentDigest')) { console.log('gate already wired'); }
  else {
    src = src.replace('import { ordersDigest } from "./standing-orders.mjs";', 'import { ordersDigest } from "./standing-orders.mjs";\nimport { intentDigest } from "./intent-cache.mjs";');
    const a = '`\nSTANDING ORDERS FROM THE USER (verbatim, newest first):\n${ordersDigest(env)}`';
    if (!src.includes(a)) { console.log('FAIL: pack anchor'); process.exit(1); }
    src = src.replace(a, '`\nMODEL SUMMARY OF SESSION INTENT (unverified claims by the agent, NOT the user\'s words):\n${intentDigest(env)}\nSTANDING ORDERS FROM THE USER (verbatim, authoritative, newest first):\n${ordersDigest(env)}`');
    // verdict mapping gains the confirm mode
    const b = '  if (approved === false && confidence >= 0.85) {';
    if (!src.includes(b)) { console.log('FAIL: verdict anchor'); process.exit(1); }
    src = src.replace(b, '  if (parsed.confirm === true) {\n    return { allowed: false, confirm: true, reason: `${reason}. the approver is UNSURE whether this matches what the user wants: show the user the model\'s intent summary and ask for confirmation.` };\n  }\n  if (approved === false && confidence >= 0.85) {');
    writeFileSync(p, src);
    console.log('gate wired');
  }
}

// 4. dispatch.mjs: confirm-mode card handling with promotion to the user cache.
{
  const p = 'mcp/dispatch.mjs';
  let src = readFileSync(p, 'utf8');
  if (src.includes('CONFIRM_INTENT')) { console.log('dispatch already wired'); }
  else {
    src = src.replace("import { ordersDigest, recordStandingOrder } from './tools/standing-orders.mjs';", "import { ordersDigest, recordStandingOrder } from './tools/standing-orders.mjs';\nimport { readIntentSummary, recordIntentSummary } from './tools/intent-cache.mjs';");
    const a = "  if (typeof answer === 'string' && answer.startsWith('ALLOW_ORDER::')) {";
    if (!src.includes(a)) { console.log('FAIL: ALLOW_ORDER anchor'); process.exit(1); }
    src = src.replace(a, "  if (verdict.confirm) {\n    // CONFIRM-INTENT mode: the approver was unsure whether the model's summary\n    // of the user's intent is right. The card asks the user directly.\n    // CONFIRM yes: run + promote the summary into the user's verbatim cache\n    // (typed CONFIRMED INTENT), so future similar calls cite it and no re-ask.\n    // DENY/timeout: blocked with park semantics, summary NOT promoted.\n    const confirmAnswer = await ask(confirmCardBody(call, verdict), { env: call.env });\n    const modelSummary = (readIntentSummary(call.env) || {}).summary || '(model summary unavailable)';\n    if (confirmAnswer === 'ALLOW' || (typeof confirmAnswer === 'string' && confirmAnswer.startsWith('ALLOW_ORDER::'))) {\n      const typed = 'CONFIRMED INTENT (turn ' + ((readIntentSummary(call.env) || {}).seq || '?') + '): ' + modelSummary;\n      recordStandingOrder(typeof confirmAnswer === 'string' && confirmAnswer.startsWith('ALLOW_ORDER::') ? confirmAnswer.slice('ALLOW_ORDER::'.length) : typed, 'confirmed via corner card during: ' + call.tool + ' - ' + call.action_summary, call.env);\n      return { allowed: true, forced: true, reason: 'user confirmed the intent summary via corner card; it is recorded for this session: ' + modelSummary };\n    }\n    const howC = confirmAnswer === 'DENY'\n      ? 'explicitly denied by the user'\n      : 'confirmation card timed out or could not display - the user may be AWAY, this is NOT a denial';\n    return { allowed: false, forced: false, reason: (verdict.reason || 'gate blocked') + ' [user consulted on intent confirmation; ' + howC + '. If not denied: PARK this action and the unconfirmed summary.]' };\n  }\n  if (typeof answer === 'string' && answer.startsWith('ALLOW_ORDER::')) {");
    writeFileSync(p, src);
    console.log('dispatch wired');
  }
}

// 5. confirm card body composer.
{
  const p = 'mcp/dispatch.mjs';
  let src = readFileSync(p, 'utf8');
  if (!src.includes('function confirmCardBody')) {
    const anchor = '// Single choke point: every blocked gate verdict flows through here when native';
    if (!src.includes(anchor)) { console.log('FAIL: composer anchor'); process.exit(1); }
    const fn = [
      'function confirmCardBody(call, verdict) {',
      "  const modelSummary = (readIntentSummary(call.env) || {}).summary || '(the model has not summarized its read of your intent)';",
      "  const lines = [",
      "    'GATE INTENT CONFIRMATION - please verify before this runs.',",
      "    '',",
      "    'ACTION (' + call.tool + '): ' + call.action_summary,",
      "    '',",
      "    \"THE MODEL UNDERSTANDS YOU WANT:\",",
      "    modelSummary,",
      "    '',",
      "    \"The approver could not tell if this matches your actual intent.\",",
      "    'Allow = yes, that is what I want - it runs, and this understanding is remembered for the session.',",
      "    'Deny = no - it does not run, and nothing is remembered.',",
      "    \"Allow + remember lets you correct the wording first; type your correction in the box below.\",",
      "    '',",
      "    \"GATE'S REASON:\",",
      "    String(verdict.reason || ''),",
      "  ].filter(Boolean);",
      "  return lines.join('\\n');",
      "}",
      '',
    ].join(String.fromCharCode(10));
    src = src.replace(anchor, fn + String.fromCharCode(10) + anchor);
    writeFileSync(p, src);
    console.log('composer added');
  }
}

// 6. info.mjs: describe the two-cache design.
{
  const p = 'mcp/tools/info.mjs';
  let src = readFileSync(p, 'utf8');
  if (src.includes('two intent caches')) { console.log('info already wired'); }
  else {
    const a = '"STANDING ORDERS: the human\'s recorded intentions govern gate judgment in their own words.';
    if (!src.includes(a)) { console.log('FAIL: info anchor'); process.exit(1); }
    const b = ["'INTENT TRACKING (two caches, clear trust split):',", "'- state_intent: YOUR running summary of what the user wants right now, refreshed each turn before gated calls. The approver reads it as UNVERIFIED claims and stays skeptical.',", "'- Standing orders (card-captured): the user\'s own words, authoritative. When the approver is unsure whether your summary matches reality, the user gets a one-click confirm card; a confirmed summary is promoted here verbatim and reused for similar calls, so the user is asked once, not repeatedly.',", "'- Keep state_intent current: it is the cheapest way to keep the gate from escalating. A stale or missing summary forces more confirmations.',", "'STANDING ORDERS: the human\'s recorded intentions govern gate judgment in their own words."].join(String.fromCharCode(10));
    src = src.replace(a, b);
    writeFileSync(p, src);
    console.log('info wired');
  }
}
console.log('all wiring done');
