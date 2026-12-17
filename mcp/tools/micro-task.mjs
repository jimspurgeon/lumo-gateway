// Micro-task: bare-token lumo-lite call for precision subtasks that are
// awkward or corruption-prone over the tool-call wire (huge transformations,
// tricky quoting, mechanical multi-file edits). Context files in paths[] are
// read SERVER-SIDE (confined to root, capped) - file contents never cross the
// wire, only the short instruction and the result do. The output is RETURNED
// to the caller as text; applying it happens through write_file/edit_files,
// which are gate-screened as usual, so every resulting mutation is still
// subject to the gate independently.
import { readFileSync } from 'node:fs';
import { resolveInRoot } from '../lib/confine.mjs';
import { chatOnce } from '../lib/api.mjs';

const SYSTEM = [
  'You are a precise transformation engine inside a coding harness.',
  'Perform EXACTLY the instruction. Output ONLY the result, no commentary, no code fences.',
  'When asked to produce file content, output raw file content only.',
].join('\n');

export async function runMicroTask({ instruction, paths = [], env = process.env }, { apiFn } = {}) {
  const FILE_CAP = 64 * 1024;
  const TOTAL_CAP = 192 * 1024;
  const root = (env && env.LUMO_HARNESS_ROOT) || undefined;
  const parts = ['INSTRUCTION: ' + String(instruction)];
  let total = 0;
  for (const p of paths) {
    const abs = resolveInRoot(p, root);
    try {
      const buf = readFileSync(abs);
      const remaining = TOTAL_CAP - total;
      if (remaining <= 0) {
        parts.push('--- ' + p + ': omitted (context full)');
        continue;
      }
      const slice = buf.subarray(0, Math.min(FILE_CAP, remaining));
      total += slice.length;
      parts.push('--- ' + p + ' ---\n' + slice.toString('utf8') + (buf.length > slice.length ? '\n[truncated]' : ''));
    } catch (err) {
      parts.push('--- ' + p + ': WARNING unreadable (' + err.message + ')');
    }
  }
  const { content } = await (apiFn ?? chatOnce)({
    messages: [
      { role: 'system', content: SYSTEM },
      { role: 'user', content: parts.join('\n') },
    ],
    env,
  });
  return content;
}

export const microTaskTool = {
  name: 'micro_task',
  description: 'Targeted lumo-lite micro-call for tricky subtasks (awkward quoting, large mechanical transformations, precise surgery) that are error-prone over the tool-call wire. Pass a short instruction; optional paths[] are read server-side (confined to the harness root) and given as context, so big file contents never cross the wire. Returns the result as text; APPLY it via write_file/edit_files, which are gate-screened as usual.',
  inputSchema: {
    type: 'object',
    properties: {
      instruction: { type: 'string', description: 'Precise instruction for the micro-task, e.g. rewrite the supplied file so that X becomes Y' },
      paths: { type: 'array', items: { type: 'string' }, description: 'Optional context files, read server-side under the harness root' },
      task_intent: { type: 'string', description: 'One sentence of why, for the audit trail' },
    },
    required: ['instruction', 'task_intent'],
  },
  mutating: false,
  async run(args) {
    return runMicroTask(args);
  },
};

export const MICRO_TOOLS = [microTaskTool];
