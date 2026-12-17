// Scratch v2: wire intent cache into gate evidence pack + confirm verdict.
// Line-based, no escape-sensitive anchors. Deleted after run.
import { readFileSync, writeFileSync } from 'node:fs';

// gate.mjs: import + pack section + confirm verdict, applied independently.
{
  const p = 'mcp/tools/gate.mjs';
  let src = readFileSync(p, 'utf8');
  if (src.includes('intentDigest')) {
    console.log('gate: already wired');
  } else {
    // import line: insert after the standing-orders import
    const lines = src.split(/\r?\n/);
    const idx = lines.findIndex((l) => l.includes('import { ordersDigest } from "./standing-orders.mjs";'));
    if (idx < 0) { console.log('FAIL: import anchor'); process.exit(1); }
    lines.splice(idx + 1, 0, 'import { intentDigest } from "./intent-cache.mjs";');
    // pack line: insert the model-claims section before STANDING ORDERS inside the template literal
    const pIdx = lines.findIndex((l) => l.includes('STANDING ORDERS FROM THE USER (verbatim, newest first)'));
    if (pIdx < 0) { console.log('FAIL: pack anchor'); process.exit(1); }
    const NL = String.fromCharCode(10);
    lines[pIdx] = lines[pIdx].replace(
      'STANDING ORDERS FROM THE USER (verbatim, newest first)',
      'MODEL SUMMARY OF SESSION INTENT (unverified claims by the agent, NOT the user' + String.fromCharCode(39) + 's words):' + NL + '${intentDigest(env)}' + NL + 'STANDING ORDERS FROM THE USER (verbatim, authoritative, newest first)'
    );
    // confirm verdict: insert before the hard-deny mapping branch
    const vIdx = lines.findIndex((l) => l.includes('if (approved === false && confidence >= 0.85) {'));
    if (vIdx < 0) { console.log('FAIL: verdict anchor'); process.exit(1); }
    const confirmBlock = [
      '  if (parsed.confirm === true) {',
      '    return { allowed: false, confirm: true, reason: `${reason}. the approver is UNSURE whether this matches what the user wants: show the user the model' + String.fromCharCode(39) + 's intent summary and ask for confirmation.` };',
      '  }',
      '',
    ];
    lines.splice(vIdx, 0, ...confirmBlock);
    writeFileSync(p, lines.join(src.includes(String.fromCharCode(13, 10)) ? String.fromCharCode(13, 10) : NL));
    console.log('gate wired');
  }
}
console.log('v2 gate patch done');
