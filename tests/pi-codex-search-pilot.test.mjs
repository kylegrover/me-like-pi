import assert from 'node:assert/strict';
import test from 'node:test';
import { searchCodex, runCodexBatch, SEARCH_ENDPOINT, MAX_STREAM_BYTES } from '../extensions/lib/codex-search-client.ts';

const done = (text = 'Source-backed answer.', extra = '') => [
  `event: response.output_item.done\ndata: ${JSON.stringify({item:{type:'message',role:'assistant',content:[{type:'output_text',text,annotations:[{type:'url_citation',url:'https://example.org/page',title:'Reference'}]}]}})}\n\n`,
  extra, 'event: response.completed\ndata: {"response":{"usage":{"input_tokens":4,"output_tokens":7}}}\n\n',
].join('');
const fake = body => async (url, opts) => {
  assert.equal(url, SEARCH_ENDPOINT);
  assert.equal(SEARCH_ENDPOINT, 'https://api.openai.com/v1/responses');
  assert.equal(opts.redirect, 'manual');
  assert.equal(opts.headers.authorization, 'Bearer FAKE');
  assert.equal(opts.headers['chatgpt-account-id'], undefined, 'no Codex-only account header');
  assert.equal(opts.headers.originator, undefined, 'no Codex CLI originator');
  assert.equal(JSON.parse(opts.body).store, false);
  return new Response(body, { headers: {'content-type':'text/event-stream'} });
};
const run = (body, fetcher = fake(body)) => searchCodex('public docs', 'FAKE', undefined, fetcher);

test('complete stream returns provider-synthesis evidence and observed usage', async () => {
  const result = await run(done());
  assert.equal(result.text, 'Source-backed answer.');
  assert.deepEqual(result.citations, [{url:'https://example.org/page',title:'Reference'}]);
  assert.equal(result.usage.inputTokens, 4);
});
test('truncated, malformed, incomplete, empty and oversized responses fail closed', async () => {
  for (const body of [
    'event: response.output_text.delta\ndata: {"delta":"partial"}\n\n',
    'event: response.incomplete\ndata: {}\n\n',
    'event: response.output_item.done\ndata: not-json\n\n',
    'event: response.completed\ndata: {}\n\n',
    done('x'.repeat(12_001)),
    'x'.repeat(MAX_STREAM_BYTES + 1),
  ]) await assert.rejects(run(body));
});
test('missing annotations/usage remain absent; oversized citation is discarded', async () => {
  const text = 'event: response.output_item.done\ndata: ' + JSON.stringify({item:{type:'message',role:'assistant',content:[{type:'output_text',text:'Unverified synthesis',annotations:[{type:'url_citation',url:'https://example.org/'+'a'.repeat(2000)}]}]}}) + '\n\n' +
    'event: response.completed\ndata: {"response":{}}\n\n';
  const result = await run(text);
  assert.deepEqual(result.citations, []);
  assert.equal(result.usage, undefined);
});
test('redirect rejected, no bearer replay', async () => {
  let calls = 0;
  await assert.rejects(run('', async (_url, opts) => { calls++; assert.equal(opts.redirect,'manual'); return new Response('', {status:302,headers:{location:'https://attacker.test'}}); }), /redirect blocked/);
  assert.equal(calls, 1);
});
test('aborted request and invalid query never dispatch', async () => {
  const controller = new AbortController(); controller.abort();
  await assert.rejects(searchCodex('public docs','FAKE',controller.signal, async () => {throw Error('called');}));
  await assert.rejects(searchCodex('x'.repeat(300),'FAKE',undefined, async () => {throw Error('called');}), /Invalid search/);
});

test('a stalled SSE read stops on cancellation even when a fake fetch ignores the signal', async () => {
  let cancelled = false;
  const stalled = new ReadableStream({ cancel() { cancelled = true; } });
  const controller = new AbortController();
  const request = searchCodex('public docs', 'FAKE', controller.signal,
    async () => new Response(stalled, {headers: {'content-type': 'text/event-stream'}}));
  const guard = setTimeout(() => controller.abort(new Error('fixture aborted')), 20);
  try {
    await assert.rejects(Promise.race([request,
      new Promise((_, reject) => setTimeout(() => reject(new Error('stalled read never stopped')), 500))]),
      /fixture aborted/);
    assert.equal(cancelled, true);
  } finally { clearTimeout(guard); }
});

test('the internal deadline also stops a stalled SSE read', async () => {
  let cancelled = false;
  const stalled = new ReadableStream({ cancel() { cancelled = true; } });
  const request = searchCodex('public docs', 'FAKE', undefined,
    async () => new Response(stalled, {headers: {'content-type': 'text/event-stream'}}), 25);
  await assert.rejects(Promise.race([request,
    new Promise((_, reject) => setTimeout(() => reject(new Error('deadline did not stop read')), 500))]),
    /Timeout|deadline|aborted/i);
  assert.equal(cancelled, true);
});

test('batch counts attempts, failures, missing usage and unattempted queries without retry', async () => {
  const dispatched = [];
  const batch = await runCodexBatch(['first', 'second', 'never'], async query => {
    dispatched.push(query);
    if (query === 'second') throw new Error('offline failure');
    return {text: 'First answer', citations: [], searchCalls: 1,
      usage: {inputTokens: 4, outputTokens: 7}};
  });
  assert.deepEqual(dispatched, ['first', 'second']);
  assert.equal(batch.requestedCount, 3);
  assert.equal(batch.attemptedCount, 2);
  assert.equal(batch.completedCount, 1);
  assert.equal(batch.failedCount, 1);
  assert.equal(batch.notAttemptedCount, 1);
  assert.equal(batch.reportedUsageCount, 1);
  assert.equal(batch.unknownUsageCount, 1);
  assert.equal(batch.partial, true);
  assert.match(batch.attempts[1].error, /offline failure/);
  const noUsage = await runCodexBatch(['missing usage'], async () =>
    ({text: 'Unverified answer', citations: [], searchCalls: 0}));
  assert.equal(noUsage.reportedUsageCount, 0);
  assert.equal(noUsage.unknownUsageCount, 1);
  assert.equal(noUsage.partial, false);
});
