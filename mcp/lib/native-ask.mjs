// OS-level human ask for gate escalations. Spawns the WPF corner card
// (ask-window.ps1) with NO shell layer (argument-passed, not interpolated),
// reads ALLOW / ALLOW_ORDER::<rule> / DENY / AUTO_DENY from stdout. ON BY
// DEFAULT (opt out with LUMO_GATE_NATIVE_ASK=0). The card ALWAYS spawns with
// the FULL process environment. CRITICAL: the body file is deleted only in
// the close/error handlers - a finally block would race the child process and
// delete the body before the card reads it (the cause of the empty-card bug).
// Fail-closed: spawn error, crash, or timeout => blocked.
import { spawn } from 'node:child_process';
import { writeFile, rm } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';

const HERE = dirname(fileURLToPath(import.meta.url));

export function nativeAsk(question, { timeoutSec = 180, env = process.env } = {}) {
  if (env.LUMO_GATE_NATIVE_ASK === '0') return Promise.resolve(null);
  return new Promise((resolve) => {
    (async () => {
      let bodyFile = null;
      try {
        const rnd = Math.random().toString(36).slice(2);
        bodyFile = join(tmpdir(), 'lumo-ask-' + process.pid + '-' + rnd + '.txt');
        await writeFile(bodyFile, String(question), 'utf8');
        const cleanup = () => { if (bodyFile) rm(bodyFile, { force: true }).catch(() => {}); };
        const t = Math.max(30, Number(timeoutSec) || 180);
        const proc = spawn('powershell', [
          '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
          '-File', join(HERE, 'ask-window.ps1'),
          '-BodyFile', bodyFile,
          '-TimeoutSec', String(t),
        ], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, env: process.env });
        let out = '';
        proc.stdout.on('data', (d) => (out += d));
        const killer = setTimeout(() => { try { proc.kill(); } catch {} }, (t + 20) * 1000);
        proc.on('error', () => { clearTimeout(killer); cleanup(); resolve('AUTO_DENY'); });
        proc.on('close', () => {
          clearTimeout(killer);
          cleanup();
          const lines = out.trim().split('\n');
          const last = lines.length ? lines[lines.length - 1].trim() : '';
          if (last.startsWith('ALLOW_ORDER::')) resolve(last);
          else if (last === 'ALLOW') resolve('ALLOW');
          else if (last === 'DENY') resolve('DENY');
          else resolve('AUTO_DENY');
        });
      } catch {
        if (bodyFile) rm(bodyFile, { force: true }).catch(() => {});
        resolve('AUTO_DENY');
      }
    })();
  });
}
