// Scratch: delete the orphan after the SECOND join. Deleted after run.
import { readFileSync, writeFileSync } from 'node:fs';
const p = 'mcp/dispatch.mjs';
let src = readFileSync(p, 'utf8');
const nl = src.includes(String.fromCharCode(13, 10)) ? String.fromCharCode(13, 10) : String.fromCharCode(10);
let lines = src.split(/\r?\n/);
const js = [];
lines.forEach((l, i) => { if (l.includes('return lines.join(') && /\);\s*$/.test(l)) js.push(i); });
if (js.length < 2) { console.log('FAIL: expected 2 join lines, found ' + js.length); process.exit(1); }
const j = js[1]; // the confirmCardBody one
if (lines[j + 1].trim() !== ');') { console.log('next line after second join: ' + JSON.stringify(lines[j + 1])); process.exit(1); }
lines.splice(j + 1, 1);
writeFileSync(p, lines.join(nl));
console.log('orphan deleted after second join at line ' + (j + 1));
