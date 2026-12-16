// Scratch: show suite tail, cwd-relative. Single quotes only. Deleted after run.
import { readFileSync } from 'node:fs';
const s = readFileSync('_suite.txt', 'utf8');
const lines = s.split('\n');
console.log(lines.slice(-25).join('\n'));
