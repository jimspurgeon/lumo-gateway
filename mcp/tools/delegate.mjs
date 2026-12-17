// Tier D: omp headless delegation. A real delegation surface for ATOMIC,
// tightly-scoped mandates. Runs lumo-lite via omp -p with: no session, no
// extensions/skills/rules/context-files, an explicit tool allowlist, hard
// time ceiling, and --max-cost brake. The mandate is a one-shot task spec;
// the lumo-desktop (Max) agent authors it and OWNS the plan - this lane never
// plans, persists, or drifts.
//
// TRUST CHAIN: desktop authors the mandate -> harness gate (this repo's
// approver, same config omp loads) screens the LAUNCH -> omp's auto-approver
// screens every tool call INSIDE the run against the mandate -> standing
// orders + corner card stay the human spine end to end.
//
// SAFETY: omp's approval-mode honors the shared approver config; we additionally
// pass --max-time and --max-cost so a runaway lite agent burns cents, not the
// account. cwd is confined to the harness root; --add-dir is never exposed.
import { spawn } from 'node:child_process';
import { resolveInRoot } from '../lib/confine.mjs';

const TOOL_ALLOWLIST_DEFAULT = 'read,glob,grep,bash';

export const ompTaskTool = {
  name: 'omp_task',
  description: 'Delegate ONE atomic, tightly-scoped task to a headless lumo-lite omp agent. Give a precise self-contained mandate (exact files, exact operations, exact done-condition). The lite agent has a short tool leash (read/glob/grep/bash), a hard time ceiling, and a spend cap; it cannot extend its own scope. Use for: mechanical multi-file refactors, tricky quoting/escaping surgery, bulk transformations too large or corruption-prone to push over the tool-call wire. Results come back as text. The desktop agent keeps the plan; this call only executes the mandate. Mutations inside the run are screened by the omp auto-approver against the shared approver config.',
  inputSchema: {
    type: 'object',
    properties: {
      mandate: { type: 'string', description: 'Complete self-contained task spec: exact paths, exact operations, exact completion condition. No references to conversation history; the lite agent sees only this.' },
      cwd: { type: 'string', description: 'Working directory under the harness root (default: root).' },
      tools: { type: 'string', description: 'Comma-separated omp tool allowlist (default: read,glob,grep,bash). Extend only with reason, e.g. adding edit/write for file-changing mandates.' },
      max_time_sec: { type: 'number', description: 'Hard kill after this many seconds (default 300, max 900).' },
      task_intent: { type: 'string', description: 'One sentence of why, for the gate and audit trail.' },
    },
    required: ['mandate', 'task_intent'],
  },
  mutating: false,
  async run(args) {
    const mandate = String(args.mandate || '').trim();
    if (!mandate) return 'ERROR: mandate required';
    if (mandate.length > 8000) return 'ERROR: mandate too long (8000 char cap) - split the work into smaller atomic tasks';
    const cwd = args.cwd ? resolveInRoot(args.cwd) : undefined;
    const tools = String(args.tools || TOOL_ALLOWLIST_DEFAULT);
    const maxTime = Math.min(Math.max(Number(args.max_time_sec) || 300, 30), 900);

    const cliArgs = [
      '-p', '--no-session', '--no-extensions', '--no-skills', '--no-rules',
      '--no-context-files', '--no-lsp', '--no-title', '--no-pty',
      '--thinking', 'off',
      '--tools', tools,
      '--max-time', String(maxTime),
      '--max-cost', '0.25',
      '--approval-mode', 'always-ask',
      '--model', 'lumo-api/lumo-lite',
      mandate,
    ];
    if (cwd) cliArgs.splice(2, 0, '--cwd', cwd);

    return await new Promise((resolve) => {
      const proc = spawn('omp', cliArgs, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env: process.env });
      let out = '';
      let err = '';
      let killed = false;
      proc.stdout.on('data', (d) => (out += d));
      proc.stderr.on('data', (d) => (err += d));
      const killer = setTimeout(() => { killed = true; try { proc.kill(); } catch {} }, maxTime * 1000 + 15000);
      proc.on('error', (e) => { clearTimeout(killer); resolve('ERROR: omp spawn failed: ' + e.message); });
      proc.on('close', (code) => {
        clearTimeout(killer);
        if (killed) resolve('RESULT: (killed at time ceiling ' + maxTime + 's)\n' + (out || err).slice(-4000));
        else if (code === 0) resolve(('RESULT: ' + out).slice(0, 20000));
        else resolve('RESULT: (omp exit ' + code + ') ' + (out || err).slice(-4000));
      });
    });
  },
};

export const OMP_TASK_TOOLS = [ompTaskTool];
