// Scratch: agent-facing surface cleanup - remove dead force protocol everywhere
// agents can see it. Exact-string replacements, fail loudly on miss.
// Deleted after run.
import { readFileSync, writeFileSync } from 'node:fs';

function patch(file, pairs) {
  let src = readFileSync(file, 'utf8');
  for (const [bad, good] of pairs) {
    if (!src.includes(bad)) { console.log('MISS in ' + file + ': ' + bad.slice(0, 70)); process.exit(1); }
    src = src.replace(bad, good);
  }
  writeFileSync(file, src);
  console.log('ok: ' + file);
}

// 1. exec.mjs: drop dead force params from run_cmd and build_and_tail schemas.
patch('mcp/tools/exec.mjs', [
  ['      task_intent: { type: "string", description: "Why this command serves the task (gate input)" },\n      force: { type: "boolean", description: "Override a gate block after explicit human confirmation in chat" },\n      force_reason: { type: "string", description: "Quote of the user\'s chat confirmation backing a force override" },\n    required: ["cmd"],\n  },\n  run({ cmd, cwd = ".", timeout_ms = 120000 })',
   '      task_intent: { type: "string", description: "Why this command serves the task (gate input)" },\n    required: ["cmd"],\n  },\n  run({ cmd, cwd = ".", timeout_ms = 120000 })'],
  ['      task_intent: { type: "string", description: "Why this command serves the task (gate input)" },\n      force: { type: "boolean", description: "Override a gate block after explicit human confirmation in chat" },\n      force_reason: { type: "string", description: "Quote of the user\'s chat confirmation backing a force override" },\n    required: ["cmd"],\n  },\n  run({ cmd, tail_lines = 60, cwd = "." })',
   '      task_intent: { type: "string", description: "Why this command serves the task (gate input)" },\n    required: ["cmd"],\n  },\n  run({ cmd, tail_lines = 60, cwd = "." })'],
]);

// 2. write.mjs: drop the dead pair.
patch('mcp/tools/write.mjs', [
  ['    force: { type: "boolean", description: "Override a gate block after explicit human confirmation in chat" },\n    force_reason: { type: "string", description: "Quote of the user\'s chat confirmation backing a force override" },\n', ''],
]);

// 3. write-chunked.mjs: drop the dead pair.
patch('mcp/tools/write-chunked.mjs', [
  ['    force: { type: "boolean" },\n    force_reason: { type: "string" },\n', ''],
]);

// 4. checkpoint.mjs: rename the unrelated overwrite-conflicts param so the dead
// word never reaches agents; refusal messages stop teaching force:true.
patch('mcp/tools/checkpoint.mjs', [
  ['refuses differing-file overwrite without force"', 'refuses differing-file overwrite without overwrite:true"'],
  ['force: { type: "boolean", description: "Overwrite differing files without asking (zip path)" }',
   'overwrite: { type: "boolean", description: "Overwrite differing local files without asking (conflict-resolution flag, not a gate override)" }'],
  ['run({ label, force }, env = process.env)', 'run({ label, overwrite }, env = process.env)'],
  ['        if (!force) {\n          return `restore refused: working tree conflicts with snapshot \'${label}\' (local changes would be overwritten); re-call with force:true`;',
   '        if (!overwrite) {\n          return `restore refused: working tree conflicts with snapshot \'${label}\' (local changes would be overwritten); re-call with overwrite:true`;'],
  ['if (differing.length && !force)', 'if (differing.length && !overwrite)'],
  ['re-call with force:true`;', 're-call with overwrite:true`;'],
  ['return `restored \'${label}\' from zip${force ? " (forced)" : ""}`;', 'return `restored \'${label}\' from zip${overwrite ? " (overwritten)" : ""}`;'],
]);

// 5. instructions.mjs: fix the duplicated relay clause; upgrade DELEGATION to
// the delegate-by-default doctrine.
patch('mcp/lib/instructions.mjs', [
  ['If a call is blocked with an escalation message, relay it verbatim to the user in chat; relay it verbatim to the user in chat and let them decide.',
   'If a call is blocked with an escalation message, relay it verbatim to the user in chat and let them decide.'],
  ['DELEGATION: You are the architect; omp_task is the executor. For mechanical multi-file surgery, tricky quoting, or bulk transformations too large or corruption-prone to push over the wire yourself, delegate ONE atomic mandate to the lumo-lite omp agent. Write the mandate as a complete, self-contained spec: exact paths, exact operations, an exact done-condition - the lite agent sees ONLY the mandate, never this conversation. Keep each mandate small and verifiable; decompose big jobs into several calls. After a run, verify the result yourself (read_batch the touched files, run tests) before proceeding. micro_task is the cheaper sibling for pure transformations: it reads context files server-side and returns text you apply via gated writes - no agent, no shell.',
   'DELEGATE BY DEFAULT: You are the architect; the lite agents are the executors. Any task that CAN be handled more elegantly by a lite agent SHOULD be delegated - never attempt awkward, delicate, or corruption-prone operations as direct tool calls yourself. omp_task delegates ONE atomic mandate to a headless lumo-lite omp agent (multi-file surgery, tricky quoting, bulk edits, anything iterative): write the mandate as a complete self-contained spec - exact paths, exact operations, an exact done-condition; the lite agent sees ONLY the mandate, never this conversation. Its launch is gate-screened with the full mandate text, and omp\'s own approver (same shared config) screens every mutation inside the run. Verify results yourself after each run (read_batch the touched files, run tests). micro_task is the cheaper sibling for one-shot transformations: it reads context files server-side and returns text you apply via gated writes - no agent, no shell. Rule of thumb: transformation in->out = micro_task; iterative work = omp_task; simple direct edit = edit_files yourself.'],
]);
console.log('all surfaces cleaned');
