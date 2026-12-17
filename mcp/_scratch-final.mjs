// Scratch: register card-parse test + no-force instructions. Single quotes. Deleted after run.
import { readFileSync, writeFileSync } from 'node:fs';

// 1. package.json test list
{
  const p = new URL('../package.json', import.meta.url);
  const j = JSON.parse(readFileSync(p, 'utf8'));
  if (!j.scripts.test.includes('card-parse.test.mjs')) {
    j.scripts.test += ' mcp/tools/card-parse.test.mjs';
    writeFileSync(p, JSON.stringify(j, null, 2) + '\n');
    console.log('test registered');
  } else console.log('test present');
}

// 2. instructions: no force, card-crash awareness, verify-before-assuming
{
  const p = new URL('../lib/instructions.mjs', import.meta.url);
  let src = readFileSync(p, 'utf8');
  const a = 'only re-call with force:true AFTER the user explicitly confirms, quoting their confirmation in force_reason. Never force without showing the user the gate\'s reason first. A corner-card popup may appear for the user\'s mouse on blocked calls - tell the user when one is likely waiting.';
  if (!src.includes(a)) { console.log('FAIL: gate instruction line'); process.exit(1); }
  const b = 'relay it verbatim to the user in chat and let them decide. There is no force override and no model-side bypass: a blocked action runs only on the user\'s explicit say-so, relayed by you and re-executed on their word. If a corner card may be showing for the user, say so. IMPORTANT: if the user does not respond to a card and the gate reports no explicit allow, do NOT assume the user denied it - a crashed or missing card masquerades as a denial. Tell the user plainly what was blocked and ask them to confirm whether a card appeared; never scold, never assume.';
  src = src.replace(a, b);
  writeFileSync(p, src);
  console.log('instructions updated: force removed, card-crash awareness added');
}
