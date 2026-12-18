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
// GATED AT INVOCATION (user order): omp's internal auto-approver treats the
// mandate prompt as USER INTENT by design - so a malicious or over-broad
// mandate would be rubber-stamped inside the run. The only checkpoint that can
// judge the mandate itself is the harness gate AT LAUNCH TIME. omp_task is a
// GUARDED tool: the desktop gate sees the FULL mandate text in its evidence
// pack (carried by the action summary) and can block the launch before any
// lite agent spawns. Inside the run, omp's approver remains the second
// checkpoint for per-call judgment - one rulebook, two joints.
//
// TRUST CHAIN: desktop authors the mandate -> harness gate screens the LAUNCH
// (mandate text in evidence) -> omp's auto-approver screens tool calls INSIDE
// the run against the mandate -> the corner card keeps the human reachable
// end to end.
//
// WIRE DISCIPLINE: the mandate is long free text and a prime wire-corruption
// vector. SPLIT large/complex/escape-heavy mandates into several small
// omp_task calls, or spool the mandate to a file with write_chunked first.
import { spawn } from 'node:child_process';
import { writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveInRoot } from '../lib/confine.mjs';

const TOOL_ALLOWLIST_DEFAULT = 'read,glob,grep,edit,write,bash';

// Spool the mandate to a temp file for SPAWNING: Windows command-line limits
// and quoting hazards make the spooled form safer for long mandates; the file
// lives only for the call duration and is removed after.
function spoolMandate(mandate) {
  const dir = mkdtempSync(join(tmpdir(), 'lumo-mandate-'));
  const file = join(dir, 'mandate.txt');
  writeFileSync(file, mandate, 'utf8');
  return { dir, file };
}

export const ompTaskTool = {
  name: 'omp_task',
  description: 'Delegate ONE atomic task to a headless lumo-lite omp agent. Give a precise self-contained mandate (exact files, exact operations, exact done-condition). The lite agent has a practical tool set (read/glob/grep/edit/write/bash), light thinking, and runaway-brake ceilings (time, spend) - but no session persistence and no scope extension; it works exactly the mandate. The harness GATE screens this launch because omp\'s internal approver treats the mandate as user intent and cannot judge it: the FULL mandate text reaches the gate\'s evidence pack via the action summary, so a malicious or over-broad mandate is blocked before any lite agent spawns. Mutations inside the run are screened by omp\'s auto-approver (shared approver config). WIRE SAFETY: keep mandates short and plain - long/escape-heavy mandate text is the top cause of corrupted tool calls; split big jobs into several small calls, or spool the mandate via write_chunked and have the run read it. DELEGATE BY DEFAULT: any awkward, tricky, or corruption-prone sequence of operations SHOULD be delegated here rather than attempted as awkward direct tool calls from the desktop agent.',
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
  mutating: true,
  async run(args) {
    const mandate = String(args.mandate || '').trim();
    if (!mandate) return 'ERROR: mandate required';
    if (mandate.length > 8000) return 'ERROR: mandate too long - split the work into smaller atomic tasks';
    const cwd = args.cwd ? resolveInRoot(args.cwd) : undefined;
    const tools = String(args.tools || TOOL_ALLOWLIST_DEFAULT);
    const maxTime = Math.min(Math.max(Number(args.max_time_sec) || 600, 30), 1800);
    const spool = spoolMandate(mandate);
    const cliArgs = [
      '-p', '--no-session', '--no-extensions', '--no-skills', '--no-rules',
      '--no-context-files', '--no-lsp', '--no-title', '--no-pty',
      '--thinking', 'low',
      '--tools', tools,
      '--max-time', String(maxTime),
      '--max-cost', '0.50',
      '--approval-mode', 'always-ask',
      '--model', 'lumo-api/lumo-lite',
      'Read the mandate in ' + spool.file + ' and execute it exactly.',
    ];
    if (cwd) cliArgs.splice(2, 0, '--cwd', cwd);
    return await new Promise((resolve) => {
      const proc = spawn('omp', cliArgs, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env: { ...process.env, LUMO_OMP_HEADLESS_DELEGATED: '1' } });
      let out = '';
      let err = '';
      let killed = false;
      proc.stdout.on('data', (d) => (out += d));
      proc.stderr.on('data', (d) => (err += d));
      const killer = setTimeout(() => { killed = true; try { proc.kill(); } catch {} }, maxTime * 1000 + 15000);
      proc.on('error', (e) => { clearTimeout(killer); try { rmSync(spool.dir, { recursive: true, force: true }); } catch {} resolve('ERROR: omp spawn failed: ' + e.message); });
      proc.on('close', (code) => {
        clearTimeout(killer);
        try { rmSync(spool.dir, { recursive: true, force: true }); } catch {}
        if (killed) resolve('RESULT: (killed at time ceiling ' + maxTime + 's)' + String.fromCharCode(10) + (out || err).slice(-4000));
        else if (code === 0) resolve(('RESULT: ' + out).slice(0, 20000));
        else resolve('RESULT: (omp exit ' + code + ') ' + (out || err).slice(-4000));
      });
    });
  },
};

export const OMP_TASK_TOOLS = [ompTaskTool];
