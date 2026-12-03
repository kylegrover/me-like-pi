import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { piDependency } from './helpers/pi-package.mjs';

const root = process.env.PI_PACKAGE_ROOT;
async function load(path = resolve('extensions/pi-codex-search-pilot.ts')) {
  const { loadExtensions } = await import(pathToFileURL(resolve(root, 'dist/core/extensions/loader.js')).href);
  const result = await loadExtensions([path], process.cwd());
  assert.deepEqual(result.errors, []);
  assert.equal(result.extensions.length, 1);
  const extension = result.extensions[0];
  return {
    extension, tool: extension.tools.get('web_search').definition,
    emit: name => { for (const fn of extension.handlers.get(name) ?? []) fn(); },
  };
}
const noLogin = { modelRegistry: { getApiKeyForProvider: async () => undefined } };
const fakeLogin = { modelRegistry: { getApiKeyForProvider: async () => 'FAKE' } };
const execute = (tool, queries = ['docs'], ctx = noLogin, provider = 'openai') => tool.execute('fixture', { queries, provider }, undefined, undefined, ctx);

test('native Pi loads web_search with bounded schema and no legacy/browser tool', { skip: !root }, async () => {
  const { extension, tool } = await load();
  assert.deepEqual([...extension.tools.keys()], ['web_search']);
  const { validateToolArguments } = await import(pathToFileURL(piDependency(root, '@earendil-works/pi-ai', 'dist/utils/validation.js')).href);
  const validate = args => validateToolArguments(tool, { id: 'fixture', name: tool.name, arguments: args });
  assert.deepEqual(validate({ queries: ['one', 'two', 'three'], provider: 'openai' }), { queries: ['one', 'two', 'three'], provider: 'openai' });
  assert.throws(() => validate({ queries: ['one', 'two', 'three', 'four'], provider: 'openai' }));
  assert.throws(() => validate({ queries: ['one'] }), 'provider is required: no implicit default');
  assert.throws(() => validate({ queries: ['one'], provider: 'searxng' }));
});
test('failures block the run, invalid inputs do not; concurrent work is rejected', { skip: !root }, async () => {
  const { tool, emit } = await load();
  await assert.rejects(execute(tool), /No active/);
  emit('before_agent_start');
  await assert.rejects(execute(tool), /login required/);
  await assert.rejects(execute(tool), /blocked after a failure/);
  emit('before_agent_start');
  await assert.rejects(execute(tool), /blocked after a failure/);
  emit('agent_settled'); emit('before_agent_start');
  await assert.rejects(execute(tool, ['1', '2', '3', '4']), /Invalid search batch/);
  await assert.rejects(execute(tool), /login required/);
  emit('agent_settled'); emit('before_agent_start');
  let release;
  const first = execute(tool, ['docs'], { modelRegistry: { getApiKeyForProvider: () => new Promise(resolve => { release = resolve; }) } });
  await assert.rejects(execute(tool), /already in progress/);
  release(undefined);
  await assert.rejects(first, /login required/);
  emit('session_shutdown');
  await assert.rejects(execute(tool), /No active/);
});
test('stale credential lookup cannot dispatch or block a replacement run', { skip: !root }, async () => {
  const { tool, emit } = await load();
  let release;
  emit('before_agent_start');
  const oldCall = execute(tool, ['docs'], { modelRegistry: { getApiKeyForProvider: () => new Promise(resolve => { release = resolve; }) } });
  emit('session_shutdown'); emit('session_start'); emit('before_agent_start');
  release(undefined);
  await assert.rejects(oldCall, /run ended|session changed|cancelled/i);
  await assert.rejects(execute(tool), /login required/);
});

test('successful follow-ups, partial failure lockout, usage wording and rendering (offline)', { skip: !root }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-search-fixture-'));
  try {
    const entry = join(dir, 'index.ts');
    await writeFile(entry, `import { registerCodexSearch } from ${JSON.stringify(resolve('extensions/pi-codex-search-pilot.ts').replaceAll('\\', '/'))};
export default function(pi) {
  registerCodexSearch(pi, async (query) => {
    if (query === 'fail') throw new Error('Codex search HTTP 429');
    return {text: 'Fixture answer', citations: [], searchCalls: 1,
      usage: query === 'unknown' ? undefined : {inputTokens: 4, outputTokens: 7, totalTokens: 11}};
  }, async (queries) => {
    if (queries[0] === 'fail') throw new Error('Claude search exited 1: auth required');
    return {text: 'Claude fixture', model: 'claude-haiku-5-5', turns: 2, durationMs: 1500};
  });
}`);
    const { tool, emit } = await load(entry);
    emit('before_agent_start');
    const first = await execute(tool, ['docs'], fakeLogin);
    const second = await execute(tool, ['follow-up'], fakeLogin);
    assert.equal(second.details.completedQueryCount, 1);
    assert.ok(first.details.elapsedMs >= 0);
    assert.doesNotMatch(first.content[0].text, /remaining usage unknown|usage unknown for/);
    const theme = { fg: (_color, text) => text };
    const render = (result, expanded = false, isPartial = false) =>
      tool.renderResult(result, {expanded, isPartial}, theme).render(120).join('\n');
    assert.match(render(first), /tokens in\/out\/total: 4 \/ 7 \/ 11/);
    assert.match(render(first), /\d+\.\d+s/);
    assert.doesNotMatch(render(first), /Fixture answer/);
    assert.match(render(first, true), /Fixture answer/);
    assert.match(render(first, false, true), /Searching/);
    assert.match(render({content: [{type:'text', text:'error fixture'}], details: undefined}), /error fixture/);
    const unknown = await execute(tool, ['unknown'], fakeLogin);
    assert.match(unknown.content[0].text, /usage unknown for 1 attempt/);
    assert.match(render(unknown), /unknown \/ unknown \/ unknown/);
    const partial = await execute(tool, ['docs', 'fail', 'never'], fakeLogin);
    assert.equal(partial.details.failedQueryCount, 1);
    assert.equal(partial.details.notAttemptedQueryCount, 1);
    assert.match(render(partial), /4\+\? \/ 7\+\? \/ 11\+\?/);
    assert.match(partial.content[0].text, /usage unknown for 1 attempt/);
    await assert.rejects(execute(tool, ['again'], fakeLogin), /blocked after a failure/);
    emit('agent_settled'); emit('before_agent_start');
    await assert.rejects(execute(tool, ['fail'], fakeLogin), /HTTP 429/);
    await assert.rejects(execute(tool, ['again'], fakeLogin), /blocked after a failure/);
    emit('agent_settled'); emit('before_agent_start');
    assert.equal((await execute(tool, ['docs'], fakeLogin)).details.completedQueryCount, 1);
    // provider: claude goes to the Claude CLI only; its failure doesn't touch OpenAI, nor fall back.
    const viaClaude = await execute(tool, ['docs'], noLogin, 'claude');
    assert.match(viaClaude.content[0].text, /Claude fixture/);
    assert.match(render(viaClaude), /claude · claude-haiku-5-5 · 2 turns · 1\.5s/);
    await assert.rejects(execute(tool, ['fail'], fakeLogin, 'claude'), /auth required/);
    assert.equal((await execute(tool, ['docs'], fakeLogin)).details.completedQueryCount, 1, 'OpenAI unaffected');
    await assert.rejects(execute(tool, ['a', 'b', 'c', 'd'], noLogin, 'claude'), /Invalid search batch/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
