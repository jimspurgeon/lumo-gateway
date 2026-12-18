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

const IS_WINDOWS = process.platform === "win32";

const CHECK = `
$e = $null
[void][System.Management.Automation.Language.Parser]::ParseFile('${join(HERE, '..', 'lib', 'ask-window.ps1').replaceAll('\\', '\\')}', [ref]$null, [ref]$e)
if ($e.Count) { $e | ForEach-Object { $_.Message }; exit 1 } else { 'PARSE OK' }
`;

test('card script parses cleanly (invisible-card regression)', () => {
  // PowerShell exists only on the live harness host (Windows). Elsewhere the
  // ps1 is never invoked, so the parse lock is a no-op rather than a failure.
  if (!IS_WINDOWS) return;
  const r = spawnSync('powershell', ['-NoProfile', '-Command', CHECK], { encoding: 'utf8', windowsHide: true });
  assert.ok(typeof r.stdout === "string", 'stdout should be a string');
  assert.ok(typeof r.stderr === "string", 'stderr should be a string');
  const diag = (String(r.stdout || '') + String(r.stderr || '')).trim();
  assert.ok(r.status === 0, 'ask-window.ps1 failed to parse: ' + diag);
  assert.ok((r.stdout || '').includes('PARSE OK'));
});
