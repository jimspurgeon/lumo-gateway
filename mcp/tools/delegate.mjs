// Tier D: omp headless delegation. A real delegation surface for ATOMIC,
// tightly-scoped but NOT oppressive mandates. Runs lumo-lite via omp -p with:
// no session, no extensions/skills/rules/context-files, a sensible tool set,
// time and cost ceilings. The mandate is a one-shot task spec; the lumo-desktop
// (Max) agent authors it and OWNS the plan - this lane never plans, persists,
// or drifts beyond the mandate.
//
// BALANCE: control comes from the MANDATE'S SCOPE, not from hobbling the agent.
// The lite agent gets the tools a real task needs (including edit/write for
// file-changing work) and light thinking (GLM 5.3 Flash is cheap and thinks
// better than it guesses). Hard ceilings (time, cost) stay as runaway brakes,
// not micromanagement. omp's auto-approver screens mutations against the
// mandate using the shared approver config.
//
// TRUST CHAIN: desktop authors the mandate -> harness gate screens the LAUNCH
// -> omp's auto-approver screens tool calls INSIDE the run against the mandate
// -> the corner card keeps the human reachable end to end. There is NO force
// override anywhere in this chain: a blocked action is decided by the user's
// own click or it stays blocked.
import { spawn } from 'node:child_process';
import { resolveInRoot } from '../lib/confine.mjs';

const TOOL_ALLOWLIST_DEFAULT = 'read,glob,grep,edit,write,bash';

export const ompTaskTool = {
  name: 'omp_task',
  description: 'Delegate ONE atomic task to a headless lumo-lite omp agent. Give a precise self-contained mandate (exact files, exact operations, exact done-condition). The lite agent has a practical tool set (read/glob/grep/edit/write/bash), light thinking, and runaway-brake ceilings (time, spend) - but no session persistence and no scope extension; it works exactly the mandate. Use for: mechanical multi-file refactors, tricky quoting/escaping surgery, bulk transformations too large or corruption-prone to push over the tool-call wire. Results come back as text. The desktop agent keeps the plan; this call only executes the mandate. Mutations inside the run are screened by the omp auto-approver against the shared approver config. Scope the mandate to the task; do not pad it with warnings - the auto-approver judges against the mandate text.',
  inputSchema: {
    type: 'object',
    properties: {
      mandate: { type: 'string', description: 'Complete self-contained task spec: exact paths, exact operations, exact completion condition. No references to conversation history; the lite agent sees only this.' },
      cwd: { type: 'string', description: 'Working directory under the harness root (default: root).' },
      tools: { type: 'string', description: 'Comma-separated omp tool allowlist (default: read,glob,grep,edit,write,bash). Extend only with reason, e.g. adding web_search for research mandates.' },
      max_time_sec: { type: 'number', description: 'Hard kill after this many seconds (default 600, max 1800).' },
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
    const maxTime = Math.min(Math.max(Number(args.max_time_sec) || 600, 30), 1800);

    const cliArgs = [
      '-p', '--no-session', '--no-extensions', '--no-skills', '--no-rules',
      '--no-context-files', '--no-lsp', '--no-title', '--no-pty',
      '--thinking', 'low',
      '--tools', tools,
      '--max-time', String(maxTime),
      '--max-cost', '0.50',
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
