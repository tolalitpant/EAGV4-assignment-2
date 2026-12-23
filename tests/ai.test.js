// Runs the real extension/ai.js with a mocked fetch. Usage: node --test tests/
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');

const enc = new TextEncoder();
const tabs = [
  { id: 1, title: 'PR #1', url: 'https://github.com/a/b' },
  { id: 2, title: 'MDN', url: 'https://developer.mozilla.org/' }
];
const VALID = JSON.stringify({ groups: [{ name: 'Dev', color: 'blue', tabIds: [1, 2] }], summary: 'Dev tabs.' });

function load(fetchImpl) {
  const ctx = vm.createContext({ fetch: fetchImpl, TextDecoder, AbortController, console });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../extension/ai.js'), 'utf8'), ctx);
  return ctx;
}
const streamResp = (pieces, status = 200) =>
  new Response(new ReadableStream({ start(c) { pieces.forEach(p => c.enqueue(enc.encode(p))); c.close(); } }), { status });
const gem = text => `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text }] } }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 } })}\n\n`;
// Splits one SSE payload in the middle of a line to exercise the stream buffer.
const gemSplit = text => { const s = gem(text); const i = Math.floor(s.length / 2); return [s.slice(0, i), s.slice(i)]; };
const base = { provider: 'gemini', apiKey: 'SECRET-KEY', geminiModel: 'gemini-3.5-flash-lite', tabs, customRules: '', instruction: '', topicNames: ['Dev'] };

test('streams chunks, validates, key is sent in a header and never in the URL', async () => {
  const calls = [];
  const ctx = load(async (url, init) => { calls.push({ url, init }); return streamResp(gemSplit(VALID)); });
  const events = [];
  const r = await ctx.planTabGroupsWithAI({ ...base, onEvent: e => events.push(e) });
  assert.equal(r.ok, true);
  assert.equal(r.attempt, 1);
  assert.equal(events.filter(e => e.type === 'chunk').map(e => e.text).join(''), VALID);
  assert.ok(typeof r.ttftMs === 'number');
  assert.ok(!calls[0].url.includes('SECRET-KEY'));
  assert.equal(calls[0].init.headers['x-goog-api-key'], 'SECRET-KEY');
});

test('invalid JSON then valid: retries once and sends the error back', async () => {
  const calls = [];
  const replies = ['{not valid json', VALID];
  const ctx = load(async (url, init) => { calls.push(JSON.parse(init.body)); return streamResp([gem(replies[calls.length - 1])]); });
  const r = await ctx.planTabGroupsWithAI(base);
  assert.equal(r.ok, true);
  assert.equal(r.attempt, 2);
  const retryTurn = calls[1].contents;
  assert.equal(retryTurn.at(-2).role, 'model');
  assert.equal(retryTurn.at(-2).parts[0].text, '{not valid json');
  assert.match(retryTurn.at(-1).parts[0].text, /Invalid JSON/);
});

test('schema violation: error names the field and the bad tab id', async () => {
  const bad = JSON.stringify({ groups: [{ name: 'Dev', color: 'neon', tabIds: [1, 999] }], summary: 's' });
  const calls = [];
  const replies = [bad, VALID];
  const ctx = load(async (url, init) => { calls.push(JSON.parse(init.body)); return streamResp([gem(replies[calls.length - 1])]); });
  const r = await ctx.planTabGroupsWithAI(base);
  assert.equal(r.ok, true);
  const msg = calls[1].contents.at(-1).parts[0].text;
  assert.match(msg, /groups\[0\]\.color/);
  assert.match(msg, /999/);
});

test('a bare `null` reply is validated and retried with a real error message (regression)', async () => {
  const calls = [];
  const replies = ['null', VALID];
  const ctx = load(async (url, init) => { calls.push(JSON.parse(init.body)); return streamResp([gem(replies[calls.length - 1])]); });
  const r = await ctx.planTabGroupsWithAI(base);
  assert.equal(r.ok, true);
  assert.match(calls[1].contents.at(-1).parts[0].text, /Expected a JSON object/);
});

test('still invalid after the retry: stops at exactly 2 calls and reports errors', async () => {
  let n = 0;
  const ctx = load(async () => { n++; return streamResp([gem('still not json')]); });
  const r = await ctx.planTabGroupsWithAI(base);
  assert.equal(n, 2);
  assert.equal(r.ok, false);
  assert.ok(r.errors.length > 0 && /Invalid JSON/.test(r.errors[0]));
});

test('duplicate tab ids across groups are rejected', async () => {
  const dup = JSON.stringify({ groups: [{ name: 'A', tabIds: [1] }, { name: 'B', tabIds: [1, 2] }], summary: 's' });
  const ctx = load(async () => streamResp([gem(dup)]));
  const r = await ctx.planTabGroupsWithAI({ ...base, maxAttempts: 1 });
  assert.equal(r.ok, false);
  assert.ok(r.errors.some(e => /more than one group/.test(e)));
});

test('Ollama NDJSON streaming with usage', async () => {
  const lines = [JSON.stringify({ message: { content: VALID.slice(0, 20) } }) + '\n',
    JSON.stringify({ message: { content: VALID.slice(20) } }) + '\n',
    JSON.stringify({ done: true, prompt_eval_count: 50, eval_count: 20 }) + '\n'];
  const ctx = load(async () => streamResp(lines));
  const r = await ctx.planTabGroupsWithAI({ ...base, provider: 'ollama', ollamaUrl: 'http://localhost:11434', ollamaModel: 'llama3.2' });
  assert.equal(r.ok, true);
  assert.deepEqual({ ...r.usage }, { promptTokens: 50, completionTokens: 20 });
});

test('Ollama 403 and unreachable servers give actionable messages', async () => {
  let ctx = load(async () => new Response('forbidden', { status: 403 }));
  await assert.rejects(ctx.planTabGroupsWithAI({ ...base, provider: 'ollama' }), /OLLAMA_ORIGINS/);
  ctx = load(async () => { throw new TypeError('Failed to fetch'); });
  await assert.rejects(ctx.planTabGroupsWithAI({ ...base, provider: 'ollama' }), /Is it running/);
});

test('aborting is not turned into a network error', async () => {
  const ctx = load(async () => { const e = new Error('aborted'); e.name = 'AbortError'; throw e; });
  await assert.rejects(ctx.planTabGroupsWithAI(base), e => e.name === 'AbortError');
});
