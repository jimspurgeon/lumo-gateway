// Scratch: delete the orphan line whose trim is exactly ); located right after a valid join line. Deleted after run.
import { readFileSync, writeFileSync } from 'node:fs';
const p = 'mcp/dispatch.mjs';
let src = readFileSync(p, 'utf8');
const nl = src.includes(String.fromCharCode(13, 10)) ? String.fromCharCode(13, 10) : String.fromCharCode(10);
let lines = src.split(/\r?\n/);
const j = lines.findIndex((l) => l.includes('return lines.join(') && /\);\s*$/.test(l));
if (j < 0) { console.log('FAIL: join line not found'); process.exit(1); }
if (lines[j + 1] === undefined || lines[j + 1].trim() !== ');') { console.log('next line after join: ' + JSON.stringify(lines[j + 1])); process.exit(1); }
lines.splice(j + 1, 1);
writeFileSync(p, lines.join(nl));
console.log('orphan deleted, join now followed by: ' + JSON.stringify(lines[j + 1]));
