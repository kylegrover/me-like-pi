import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { piDependency } from './helpers/pi-package.mjs';
import { localStamp, markerText, paneArgs, parseSplitArgs } from '../extensions/lib/split.ts';

test('args: optional one-word pane name, then a note (with or without --)', () => {
  assert.deepEqual(parseSplitArgs(''), {});
  assert.deepEqual(parseSplitArgs('docs'), { name: 'docs', note: undefined });
  assert.deepEqual(parseSplitArgs('docs -- write the README'), { name: 'docs', note: 'write the README' });
  assert.deepEqual(parseSplitArgs('-- try the other approach'), { name: undefined, note: 'try the other approach' });
  assert.deepEqual(parseSplitArgs('docs try it'), { name: 'docs', note: 'try it' });
});

test('marker: names this side and the other, the shared folder, the reminders and the note', () => {
  const d = { side: 'fork', thisId: 'F', otherId: 'O', at: '2026-11-12 10:00', note: 'try B' };
  const t = markerText(d, '/repo');
  assert.match(t, /This is the new branch; the original is session O\./);
  assert.match(t, /same folder \(\/repo\)/);
  assert.match(t, /re-read it; check `git status` before committing/);
  assert.match(t, /The user's note for this split: try B/);
  const o = markerText({ ...d, side: 'original', otherId: 'F', pane: 'docs', note: undefined }, '/repo');
  assert.match(o, /This is the original session; the new branch is session F \(zellij pane "docs"\)\./);
  assert.doesNotMatch(o, /note for this split/);
});

test('pane: opens next to this pane (zellij picks the direction), in the folder, resuming the exact fork', () => {
  const a = paneArgs({ name: 'docs', cwd: 'C:/repo', sessionId: "abc'1", bash: 'bash' });
  assert.deepEqual(a.slice(0, 9), ['action', 'new-pane', '--near-current-pane', '--close-on-exit', '--name', 'docs', '--cwd', 'C:/repo', '--']);
  assert.ok(!a.includes('--direction'), 'no forced direction: zellij splits the biggest space');
  assert.equal(a[9], 'bash');
  assert.equal(a[10], '-lc');
  assert.match(a[11], /^pi --session 'abc'\\''1';/, 'session ID quoted for bash');
  assert.match(a[11], /if \[ \$s -ne 0 \]; then .*exec bash -l; fi$/, 'a clean exit closes the pane; an error leaves a shell');
});

test('marker time is local with its offset', () => {
  const s = localStamp(new Date(2026, 10, 12, 18, 12));
  assert.match(s, /^2026-11-12 18:12 \(UTC[+-]\d+(:\d\d)?\)$/);
});

const root = process.env.PI_PACKAGE_ROOT;
const native = file => import(pathToFileURL(resolve(root, file)).href);

test('native: /split forks the saved session, marks both sides, and the fork continues from the same point', { skip: !root }, async () => {
  const [{ createAgentSession }, { SettingsManager }, { SessionManager }, { loadExtensions }, { AssistantMessageEventStream }] = await Promise.all([
    native('dist/core/sdk.js'), native('dist/core/settings-manager.js'), native('dist/core/session-manager.js'),
    native('dist/core/extensions/loader.js'),
    import(pathToFileURL(piDependency(root, '@earendil-works/pi-ai', 'dist/utils/event-stream.js')).href)]);
  const dir = mkdtempSync(join(tmpdir(), 'pi-split-'));
  const saved = { ...process.env };
  process.env.PI_SPLIT_NO_PANE = '1';
  try {
    const model = { id: 'm', name: 'M', api: 'claude-code-stream-json', provider: 'claude-code', reasoning: false,
      input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 200_000, maxTokens: 1000 };
    const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
    const requests = [];
    const runtime = { getModel: () => model, getPhysicalModel: () => model, hasConfiguredAuth: () => true, isUsingOAuth: () => true,
      getAvailableSnapshot: () => [model],
      async streamSimple(_m, context) {
        requests.push(structuredClone(context.messages));
        const msg = { role: 'assistant', api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(), usage,
          stopReason: 'stop', content: [{ type: 'text', text: `reply ${requests.length}` }] };
        const s = new AssistantMessageEventStream(); s.push({ type: 'done', reason: 'stop', message: msg }); s.end(); return s;
      } };
    const loaded = await loadExtensions([resolve('extensions/pi-split.ts')], process.cwd());
    const resourceLoader = { getExtensions: () => loaded, getSkills: () => ({ skills: [], diagnostics: [] }), getPrompts: () => ({ prompts: [], diagnostics: [] }),
      getThemes: () => ({ themes: [], diagnostics: [] }), getAgentsFiles: () => ({ agentsFiles: [] }), getSystemPrompt: () => undefined,
      getSystemPromptSource: () => undefined, getAppendSystemPrompt: () => [], getAppendSystemPromptSources: () => [],
      extendResources: () => {}, reload: async () => {} };
    const manager = SessionManager.create(process.cwd(), dir);
    const { session } = await createAgentSession({ cwd: process.cwd(), model, thinkingLevel: 'off', modelRuntime: runtime,
      sessionManager: manager, resourceLoader, tools: [], customTools: [],
      settingsManager: SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false }, cacheWarming: 'off' }) });
    const notes = [];
    await session.bindExtensions?.({ uiContext: { notify: (m, t) => notes.push(`${t}:${m}`) } });
    await session.prompt('First task');
    await session.prompt('/split docs -- try the other approach');
    assert.equal(requests.length, 1, '/split starts no turn');
    assert.match(notes.join('\n'), /fork saved \(.*\)\. Open it in another terminal here: pi --session /, notes.join('\n'));

    const files = readdirSync(dir).filter(f => f.endsWith('.jsonl'));
    assert.equal(files.length, 2, 'original + fork');
    const forkFile = files.map(f => join(dir, f)).find(f => f !== manager.getSessionFile());
    const forkLines = readFileSync(forkFile, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    assert.equal(forkLines[0].parentSession.replace(/\\/g, '/'), manager.getSessionFile().replace(/\\/g, '/'));
    const forkMarker = forkLines.find(e => e.type === 'custom_message' && e.customType === 'pi-split');
    assert.equal(forkMarker.details.side, 'fork');
    assert.equal(forkMarker.details.otherId, manager.getSessionId());
    assert.match(forkMarker.content, /This is the new branch/);

    // The original continues with its own marker in context.
    await session.prompt('Next in the original');
    const flat = JSON.stringify(requests.at(-1));
    assert.match(flat, /This is the original session; the new branch is session /);
    assert.match(flat, /try the other approach/);

    // The fork, opened by a new Pi, continues from the split point with its own marker.
    const reopened = SessionManager.open(forkFile, dir);
    const ctx = reopened.buildSessionContext().messages;
    assert.deepEqual(ctx.filter(m => m.role === 'user').map(m => typeof m.content === 'string' ? m.content : m.content[0].text), ['First task']);
    assert.match(JSON.stringify(ctx.at(-1)), /This is the new branch/);
    assert.ok(!JSON.stringify(ctx).includes('Next in the original'), 'later turns of the original are not in the fork');
  } finally {
    process.env = saved;
    rmSync(dir, { recursive: true, force: true });
  }
});
