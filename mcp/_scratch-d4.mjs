// Scratch: drop the orphan closer line by index scan. Deleted after run.
import { readFileSync, writeFileSync } from 'node:fs';
const p = 'mcp/dispatch.mjs';
let src = readFileSync(p, 'utf8');
const nl = src.includes(String.fromCharCode(13, 10)) ? String.fromCharCode(13, 10) : String.fromCharCode(10);
let lines = src.split(/\r?\n/);
const Q = String.fromCharCode(39);
const target = Q + ');'; // ');
const idx = [];
lines.forEach((l, i) => { if (l.trim() === target) idx.push(i); });
if (idx.length === 0) { console.log('FAIL: orphan closer not found'); process.exit(1); }
// remove only the one directly after the rebuilt join line (which ends in );
const j = lines.findIndex((l) => l.includes('return lines.join(') && /\);\s*$/.test(l));
const victim = idx.find((i) => i === j + 1);
if (victim === undefined) { console.log('FAIL: orphan not adjacent to join'); process.exit(1); }
lines.splice(victim, 1);
writeFileSync(p, lines.join(nl));
console.log('orphan removed at line ' + (victim + 1));
