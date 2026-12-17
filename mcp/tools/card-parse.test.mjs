// Card script integrity: the ps1 must PARSE, or a gate escalation pops
// NOTHING and the crash masquerades as a user denial. This test parses it with
// the PowerShell AST parser - if the file is malformed (e.g. an unescaped
// apostrophe terminating a single-quoted XAML attribute), the suite fails
// here, at build time, not at escalation time. Regression lock for the
// invisible-card incident.
import { test } from 'node:test';
import assert from 'node:assert';
import { spawnSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));

const CHECK = `
$e = $null
[void][System.Management.Automation.Language.Parser]::ParseFile('${join(HERE, '..', 'lib', 'ask-window.ps1').replaceAll('\\', '\\')}', [ref]$null, [ref]$e)
if ($e.Count) { $e | ForEach-Object { $_.Message }; exit 1 } else { 'PARSE OK' }
`;

test('card script parses cleanly (invisible-card regression)', () => {
  const r = spawnSync('powershell', ['-NoProfile', '-Command', CHECK], { encoding: 'utf8', windowsHide: true });
  assert.ok(r.status === 0, 'ask-window.ps1 failed to parse: ' + (r.stdout + r.stderr).trim());
  assert.ok((r.stdout || '').includes('PARSE OK'));
});
