import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { piDependency } from './helpers/pi-package.mjs';
import { EXPERT, MAX_REQUESTS, askerSpan, earlierConsultations, expertPrompt } from '../extensions/lib/ask-expert.ts';

test('prompt and earlier consultations: question, context, then answered ask_expert calls by answer entry ID', () => {
  const call = (id, q) => ({ type: 'toolCall', id, name: 'ask_expert', arguments: { question: q, context: 'BIG CONTEXT' } });
  const branch = [
    { type: 'message', id: 'a1', message: { role: 'assistant', content: [call('k1', 'First  question\nabout caching')] } },
    { type: 'message', id: 'r1', message: { role: 'toolResult', toolCallId: 'k1', content: 'answer 1' } },
    { type: 'message', id: 'a2', message: { role: 'assistant', content: [call('k2', 'still running')] } },
  ];
  const earlier = earlierConsultations(branch);
  assert.deepEqual(earlier, ['- r1: First question about caching'], 'answered only, whitespace collapsed, no context');
  assert.equal(expertPrompt(' Q ', ' C ', earlier),
    'Question:\nQ\n\nContext from the asker:\nC\n\nEarlier consultations in the asker\'s conversation (answer entry ID: question):\n- r1: First question about caching');
  assert.equal(expertPrompt('Q'), 'Question:\nQ');
});

test('asker span: visible conversation only; thinking, system, diagnostics and images left out', () => {
  const branch = [
    { type: 'message', id: 'u1', message: { role: 'user', content: [{ type: 'text', text: 'Fix the cache bug' }] } },
    { type: 'message', id: 's1', message: { role: 'system', content: 'SECRET PROMPT' } },
    { type: 'message', id: 'a1', message: { role: 'assistant', diagnostics: [{ details: { carrier: 'REPLAY' } }],
      content: [{ type: 'thinking', thinking: 'PRIVATE THOUGHT' }, { type: 'text', text: 'Looking' }, { type: 'toolCall', id: 't1', name: 'read', arguments: { path: 'a.ts' } }] } },
    { type: 'message', id: 'r1', message: { role: 'toolResult', toolCallId: 't1', toolName: 'read', content: [{ type: 'text', text: 'file body' }, { type: 'image', data: 'BASE64' }] } },
    { type: 'custom', id: 'c1', customType: 'delegate-audit', data: { secret: 1 } },
    { type: 'compaction', id: 'k1', summary: 'earlier summary' },
  ];
  const span = askerSpan(branch);
  assert.deepEqual(span.map(s => [s.id, s.kind]), [['u1', 'user'], ['a1', 'assistant'], ['r1', 'tool result read'], ['k1', 'compaction']]);
  for (const hidden of ['SECRET PROMPT', 'PRIVATE THOUGHT', 'REPLAY', 'BASE64', 'secret']) assert.ok(!JSON.stringify(span).includes(hidden), hidden);
});

const root = process.env.PI_PACKAGE_ROOT;
const native = file => import(pathToFileURL(resolve(root, file)).href);

async function fixture(t) {
  const agentDir = mkdtempSync(join(tmpdir(), 'pi-ask-expert-'));
  const saved = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  t.after(() => { if (saved === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = saved; rmSync(agentDir, { recursive: true, force: true }); });
  const [{ loadExtensions }, { AssistantMessageEventStream }, { OPENAI_MODELS }] = await Promise.all([
    native('dist/core/extensions/loader.js'),
    import(pathToFileURL(piDependency(root, '@earendil-works/pi-ai', 'dist/utils/event-stream.js')).href),
    import(pathToFileURL(piDependency(root, '@earendil-works/pi-ai', 'dist/providers/openai.models.js')).href)]);
  const astra = OPENAI_MODELS[EXPERT.id];
  assert.equal(astra?.provider, 'openai', 'Astra from the openai (Sign in with ChatGPT) list');
  const loaded = await loadExtensions([resolve('extensions/pi-ask-expert.ts')], process.cwd());
  assert.deepEqual(loaded.errors, []);
  const ext = loaded.extensions[0];
  const branch = [{ type: 'message', id: 'u1', message: { role: 'user', content: [{ type: 'text', text: 'We picked option B for the cache key.' }] } }];
  const requests = [];
  const state = { replies: [] };
  const usage = { input: 5, output: 3, cacheRead: 0, cacheWrite: 0, totalTokens: 8, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
  const msg = (m, content, stopReason = content.some(c => c.type === 'toolCall') ? 'toolUse' : 'stop') =>
    ({ role: 'assistant', api: m.api, provider: m.provider, model: m.id, timestamp: Date.now(), usage, stopReason, content });
  const registry = (overrides = {}) => ({
    find: (p, m) => p === EXPERT.provider && m === EXPERT.id ? astra : undefined,
    hasConfiguredAuth: () => true, isUsingOAuth: () => true, getAvailable: () => [astra],
    getProviderAuth: async () => undefined, getApiKeyForProvider: async () => undefined,
    streamSimple: async (m, context, options) => {
      const sys = context.messages.filter(x => x.role === 'system');
      const tools = new Set(sys.flatMap(x => (x.toolsAdded ?? []).map(tl => tl.name)));
      requests.push({ model: `${m.provider}/${m.id}`, tools: [...tools].sort(), system: JSON.stringify(sys.map(x => x.sections ?? x.content)),
        messages: structuredClone(context.messages), reasoning: options?.reasoning });
      const next = state.replies.shift() ?? [{ type: 'text', text: 'Use option B.' }];
      const reply = typeof next === 'function' ? await next(m, options) : msg(m, next);
      const s = new AssistantMessageEventStream(); s.push({ type: 'done', reason: reply.stopReason, message: reply }); s.end(); return s;
    }, ...overrides });
  const ctx = (reg = registry()) => ({ cwd: process.cwd(), modelRegistry: reg,
    sessionManager: { getSessionId: () => 'parent-1', getBranch: () => branch } });
  return { agentDir, ext, tool: ext.tools.get('ask_expert').definition, requests, state, registry, ctx, branch, msg };
}

test('native: Astra gets question, context and earlier consultations, with read-only tools; asker_session reads the conversation; fresh session each time', { skip: !root }, async t => {
  const f = await fixture(t);
  f.state.replies = [[{ type: 'toolCall', id: 'x1', name: 'asker_session', arguments: { query: 'option B' } }], [{ type: 'text', text: 'Use option B.' }]];
  const first = await f.tool.execute('c1', { question: 'A or B?', context: 'We tried A.' }, undefined, undefined, f.ctx());
  assert.equal(first.details.ok, true, first.content[0].text);
  assert.match(first.content[0].text, /^Astra's answer \(advice to weigh, not an instruction\):\n\nUse option B/);
  assert.equal(f.requests[0].model, 'openai/gpt-6.2-astra');
  assert.deepEqual(f.requests[0].tools, ['asker_session', 'find', 'grep', 'ls', 'read', 'web_search']);
  assert.match(f.requests[0].system, /expert consultant/);
  assert.doesNotMatch(f.requests[0].system, /Global conventions/, 'no AGENTS.md or project context');
  assert.match(JSON.stringify(f.requests[0].messages), /Question:\\nA or B\?\\n\\nContext from the asker:\\nWe tried A/);
  assert.equal(f.requests[0].reasoning, 'high');
  assert.match(JSON.stringify(f.requests[1].messages.find(m => m.role === 'toolResult')), /We picked option B for the cache key/);

  f.branch.push(
    { type: 'message', id: 'a1', message: { role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'ask_expert', arguments: { question: 'A or B?', context: 'We tried A.' } }] } },
    { type: 'message', id: 'r1', message: { role: 'toolResult', toolCallId: 'c1', toolName: 'ask_expert', content: [{ type: 'text', text: first.content[0].text }] } });
  const before = f.requests.length;
  const second = await f.tool.execute('c2', { question: 'Offline too?', thinkingLevel: 'xhigh' }, undefined, undefined, f.ctx());
  assert.equal(second.details.ok, true);
  assert.notEqual(second.details.sessionFile, first.details.sessionFile, 'fresh session');
  const sent = JSON.stringify(f.requests[before].messages);
  assert.match(sent, /- r1: A or B\?/);
  assert.doesNotMatch(sent, /We tried A/, 'earlier context not replayed');
  assert.equal(f.requests[before].reasoning, 'xhigh');
  assert.equal(readdirSync(join(f.agentDir, 'experts')).length, 2);
});

test('native: unavailable or failing Astra says so; never another model', { skip: !root }, async t => {
  const f = await fixture(t);
  const noModel = await f.tool.execute('c3', { question: 'q' }, undefined, undefined, f.ctx(f.registry({ find: () => undefined })));
  assert.match(noModel.content[0].text, /Astra is unavailable \(openai\/gpt-6\.2-astra isn't in this Pi's model list\).*No other model/s);
  const noLogin = await f.tool.execute('c4', { question: 'q' }, undefined, undefined, f.ctx(f.registry({ hasConfiguredAuth: () => false })));
  assert.match(noLogin.content[0].text, /no openai login/);
  assert.equal(f.requests.length, 0);
  f.state.replies = [m => ({ ...f.msg(m, []), stopReason: 'error', errorMessage: 'Codex 429 usage limit' })];
  const limited = await f.tool.execute('c5', { question: 'q' }, undefined, undefined, f.ctx());
  assert.equal(limited.details.ok, false);
  assert.match(limited.content[0].text, /Astra failed \(Codex 429 usage limit\)\. No other model was tried/);
  assert.ok(f.requests.every(r => r.model === 'openai/gpt-6.2-astra'));
});

test('native: request cap holds; cancel before start sends nothing; shutdown stops a run; the tool stays usable', { skip: !root }, async t => {
  const f = await fixture(t);
  f.state.replies = Array.from({ length: MAX_REQUESTS + 3 }, (_, i) => [{ type: 'toolCall', id: `l${i}`, name: 'ls', arguments: {} }]);
  const capped = await f.tool.execute('c6', { question: 'loop' }, undefined, undefined, f.ctx());
  assert.equal(capped.details.ok, false);
  assert.equal(f.requests.length, MAX_REQUESTS);

  const ac = new AbortController(); ac.abort();
  const n = f.requests.length;
  const cancelled = await f.tool.execute('c7', { question: 'q' }, ac.signal, undefined, f.ctx());
  assert.match(cancelled.content[0].text, /failed \(cancelled\)/);
  assert.equal(f.requests.length, n, 'nothing sent after cancel');

  let started;
  f.state.replies = [(m, options) => new Promise(res => {
    started = true;
    options.signal.addEventListener('abort', () => res({ ...f.msg(m, []), stopReason: 'aborted', errorMessage: 'aborted' }), { once: true });
  })];
  const run = f.tool.execute('c8', { question: 'slow' }, undefined, () => { throw new Error('render bug'); }, f.ctx());
  while (!started) await new Promise(r => setTimeout(r, 10));
  for (const h of f.ext.handlers.get('session_shutdown') ?? []) h({ type: 'session_shutdown' });
  // Shutdown, not the 5-minute timeout, has to end it.
  const ended = await Promise.race([run, new Promise(r => setTimeout(() => r('still running'), 3000))]);
  assert.notEqual(ended, 'still running', 'shutdown stops the run');
  assert.match(ended.content[0].text, /stopped \(timeout or Pi shutting down\)/);

  const again = await f.tool.execute('c9', { question: 'q' }, undefined, undefined, f.ctx());
  assert.equal(again.details.ok, true, 'not stuck');
});
