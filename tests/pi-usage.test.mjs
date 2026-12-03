import assert from 'node:assert/strict';
import { test } from 'node:test';
import { countCommands, countSessions } from '../scripts/lib/pi-usage.mjs';
import { commandOf, logLine } from '../extensions/lib/command-log.ts';

const t = '2026-11-15T12:00:00Z', old = '2026-10-01T12:00:00Z', since = Date.parse('2026-11-01T00:00:00Z');
const L = (o) => JSON.stringify(o);
const call = (name) => ({ type: 'toolCall', id: name, name, arguments: {} });

test('session counts: tools by kind, delegate copies skipped, old entries skipped', () => {
  const files = {
    main: [L({ type: 'session', cwd: '/x/proj', timestamp: t }),
      L({ type: 'message', timestamp: t, message: { role: 'assistant', content: [call('bash'), call('bash'), call('read')] } }),
      L({ type: 'message', timestamp: old, message: { role: 'assistant', content: [call('write')] } }),
      L({ type: 'compaction', timestamp: t, details: { mode: 'rolling' } }),
      L({ type: 'model_change', timestamp: t, provider: 'openai', modelId: 'gpt-6-astra' })].join('\n'),
    del: [L({ type: 'message', timestamp: t, message: { role: 'assistant', content: [call('bash')] } }),
      L({ type: 'custom', customType: 'delegate-origin', timestamp: t }),
      L({ type: 'message', timestamp: t, message: { role: 'assistant', content: [call('edit')] } })].join('\n'),
  };
  const r = countSessions([{ file: 'main', kind: 'main' }, { file: 'del', kind: 'delegate' }], since, (f) => files[f]);
  assert.deepEqual(r.tools, { 'main:bash': 2, 'main:read': 1, 'delegate:edit': 1 }, 'the parent copy in a delegate file is not counted');
  assert.deepEqual(r.compactions, { rolling: 1 });
  assert.deepEqual(r.models, { 'openai/gpt-6-astra': 1 });
  assert.deepEqual(r.projects, { proj: 1 });
});

test('command log: names only; paths and messages are not commands; counts in range', () => {
  assert.equal(commandOf('/warm-compact edit keep=30k focus'), '/warm-compact');
  assert.equal(commandOf('  /Model'), '/model');
  assert.equal(commandOf('/skill:agent-chrome go'), '/skill:agent-chrome');
  assert.equal(commandOf('/tmp/cc/file.txt is what I meant'), undefined);
  assert.equal(commandOf('please run /reload'), undefined);
  assert.equal(commandOf(''), undefined);
  const line = JSON.parse(logLine('/split', 'proj', new Date(t)));
  assert.deepEqual(line, { t: '2026-11-15T12:00:00.000Z', cmd: '/split', project: 'proj' });
  const log = [logLine('/split', 'p', new Date(t)), logLine('/split', 'p', new Date(t)), logLine('/tree', 'p', new Date(old)), 'bad'].join('');
  assert.deepEqual(countCommands('log', since, () => log), { commands: { '/split': 2 }, logged: true }, 'old and bad lines skipped');
  assert.equal(countCommands('missing', since, () => { throw new Error('ENOENT'); }).logged, false);
});
