// Micro-task tool tests. Single quotes only. All API calls mocked.
import { test } from 'node:test';
import assert from 'node:assert';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runMicroTask } from './micro-task.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));

function tmpEnv() {
  const dir = mkdtempSync(join(tmpdir(), 'lumo-micro-'))
  process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
  return { CLAUDE_LUMO_STATE_DIR: dir, LUMO_HARNESS_ROOT: dir };
}

test('instruction and file context reach the API; result returns as text', async () => {
  const env = tmpEnv();
  writeFileSync(join(env.LUMO_HARNESS_ROOT, 'input.txt'), 'alpha beta gamma', 'utf8');
  let captured;
  const api = async (req) => {
    captured = req;
    return { content: 'ALPHA BETA GAMMA' };
  };
  const out = await runMicroTask({ instruction: 'uppercase the text', paths: ['input.txt'], env }, { apiFn: api });
  assert.equal(out, 'ALPHA BETA GAMMA');
  assert.ok(captured.messages[1].content.includes('INSTRUCTION: uppercase the text'));
  assert.ok(captured.messages[1].content.includes('alpha beta gamma'));
});

test('path outside the harness root is refused server-side', async () => {
  const env = tmpEnv();
  await assert.rejects(
    () => runMicroTask({ instruction: 'read this', paths: ['../outside.txt'], env }, { apiFn: async () => ({ content: 'x' }) }),
    /escapes harness root/
  );
});

test('unreadable context file becomes a warning, not a silent skip or crash', async () => {
  const env = tmpEnv();
  let captured;
  const api = async (req) => { captured = req; return { content: 'ok' }; };
  const out = await runMicroTask({ instruction: 'transform', paths: ['missing.txt'], env }, { apiFn: api });
  assert.equal(out, 'ok');
  assert.ok(captured.messages[1].content.includes('WARNING unreadable'));
});

test('paths are optional: instruction-only calls work', async () => {
  const env = tmpEnv();
  let captured;
  const api = async (req) => { captured = req; return { content: 'done' }; };
  const out = await runMicroTask({ instruction: 'say hi', env }, { apiFn: api });
  assert.equal(out, 'done');
  assert.ok(captured.messages[1].content.includes('INSTRUCTION: say hi'));
});
