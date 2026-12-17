// Scratch: fix the two remaining force checks in checkpoint.mjs run body. Deleted after run.
import { readFileSync, writeFileSync } from 'node:fs';
const p = 'mcp/tools/checkpoint.mjs';
let src = readFileSync(p, 'utf8');
// Token-level replacement: any remaining bare force reference in the restore body.
const n1 = (src.match(/\bforce\b/g) || []).length;
src = src
  .replace('if (differing.length && !force)', 'if (differing.length && !overwrite)')
  .replace('if (!force) {', 'if (!overwrite) {');
// any leftover 'force' tokens (excluding rmSync force and comments) fail loudly
const leftovers = src.split(/\r?\n/).filter((l) => /\bforce\b/.test(l) && !/rmSync/.test(l) && !/force: true\)/.test(l) && !/^\s*\/\//.test(l));
if (leftovers.length) { console.log('LEFTOVERS:'); console.log(leftovers.join('\n')); process.exit(1); }
writeFileSync(p, src);
console.log('fixed; force tokens before: ' + n1);
