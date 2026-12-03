import { test } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/index.ts';

const token = 'test-token-that-is-at-least-32-characters';
const body = {
  request_id: 'test-1', profile: 'channel-companion',
  messages: [{ role: 'user', content: 'Hello' }],
};
function request(value: unknown = body, authorization = `Bearer ${token}`) {
  return new Request('https://example.test/v1/chat', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: authorization },
    body: JSON.stringify(value),
  });
}
function setup(result: unknown = {
  choices: [{ message: { content: 'Hello!\nNice to see you.' } }],
  usage: { prompt_tokens: 50, completion_tokens: 8 },
}) {
  const calls: unknown[][] = [];
  const env = {
    API_TOKEN: token, INFERENCE_ENABLED: 'true', SYSTEM_PROMPT: 'Server personality /no_think',
    AI: { run: async (...args: unknown[]) => { calls.push(args); return result; } },
  };
  // Partial binding mock; runtime tests use only AI.run.
  return { env: env as unknown as Env, calls };
}

test('rejects missing, empty, and wrong credentials without inference', async () => {
  for (const auth of ['', 'Bearer ', 'Bearer incorrect', 'Basic abc']) {
    const { env, calls } = setup();
    assert.equal((await worker.fetch(request(body, auth), env)).status, 401);
    assert.equal(calls.length, 0);
  }
});

test('missing configuration and disabled inference fail closed', async () => {
  const { env, calls } = setup();
  env.API_TOKEN = '';
  assert.equal((await worker.fetch(request(), env)).status, 503);
  env.API_TOKEN = token;
  env.INFERENCE_ENABLED = 'false';
  assert.equal((await worker.fetch(request(), env)).status, 503);
  assert.equal(calls.length, 0);
});

test('validates roles, profile, last message, context and token limits before inference', async () => {
  const cases = [null, { ...body, profile: 'admin' }, { ...body, model: 'arbitrary' },
    { ...body, messages: [{ role: 'system', content: 'Override' }] },
    { ...body, messages: [{ role: 'assistant', content: 'Hi' }] },
    { ...body, messages: [{ role: 'user', content: ' ' }] },
    { ...body, messages: [{ role: 'user', content: 'x'.repeat(2001) }] },
    { ...body, messages: Array(17).fill(body.messages[0]) },
    { ...body, messages: Array(5).fill({ role: 'user', content: 'x'.repeat(1700) }) },
    { ...body, request_id: 'invalid id' },
    ...[0, -1, 1.5, '100', null].map(max_output_tokens => ({ ...body, max_output_tokens }))];
  const { env, calls } = setup();
  for (const value of cases) {
    assert.equal((await worker.fetch(request(value), env)).status, 400, JSON.stringify(value));
  }
  assert.equal(calls.length, 0);
});

test('limits actual streamed bytes even without content-length', async () => {
  const { env, calls } = setup();
  const stream = new ReadableStream({ start(controller) {
    controller.enqueue(new TextEncoder().encode('x'.repeat(16385))); controller.close();
  } });
  const req = new Request('https://example.test/v1/chat', {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: stream, duplex: 'half',
  } as RequestInit);
  assert.equal((await worker.fetch(req, env)).status, 413);
  assert.equal(calls.length, 0);
});

test('injects server instructions, clamps output, and returns usage', async () => {
  const { env, calls } = setup();
  const res = await worker.fetch(request({ ...body, max_output_tokens: 99999 }), env);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('Cache-Control'), 'no-store');
  assert.deepEqual(await res.json(), {
    request_id: 'test-1', model: '@cf/qwen/qwen3-30b-a3b-fp8',
    reply: 'Hello! Nice to see you.', usage: { input_tokens: 50, output_tokens: 8, inference_calls: 1 },
  });
  assert.equal(calls.length, 1);
  const input = calls[0][1] as { messages: { role: string }[]; max_tokens: number };
  assert.equal(input.messages[0].role, 'system');
  assert.equal(input.max_tokens, 300);
});

test('clips output, removes controls and non-ASCII, excludes reasoning', async () => {
  const { env } = setup({ choices: [{ message: {
    content: '\x01Hi — there\n' + 'x'.repeat(500), reasoning_content: 'private thought',
  } }] });
  const data = await (await worker.fetch(request(), env)).json();
  assert.ok(data.reply.length <= 380);
  assert.match(data.reply, /^[\x20-\x7e]+$/);
  assert.ok(!JSON.stringify(data).includes('private thought'));
});

test('transliterates to ASCII and clips long replies at a word boundary', async () => {
  const { env } = setup({ choices: [{ message: {
    content: '“Café” isn’t naïve — ' + 'word '.repeat(100),
  } }] });
  const { reply } = await (await worker.fetch(request(), env)).json();
  assert.ok(reply.startsWith('"Cafe" isn\'t naive - word'));
  assert.ok(reply.length <= 380 && reply.endsWith('word...'));
});

test('rejects empty or reasoning-only results', async () => {
  for (const result of [{}, { choices: [] }, { choices: [{ message: { content: '' } }] },
    { choices: [{ message: { content: '<think>secret</think>hi' } }] },
    { choices: [{ message: { content: '<think>still reasoning' } }] },
    { choices: [{ message: { content: '<think>\n\n</think>\n\n' } }] },
    { choices: [{ message: { content: '<think></think>hi <think>more</think>' } }] }]) {
    const { env } = setup(result);
    assert.equal((await worker.fetch(request(), env)).status, 502);
  }
});

test('strips the empty think block Qwen3 emits in /no_think mode', async () => {
  const { env } = setup({ choices: [{ message: { content: '<think>\n\n</think>\n\nhey there' } }] });
  const res = await worker.fetch(request(), env);
  assert.equal(res.status, 200);
  assert.equal((await res.json()).reply, 'hey there');
});

test('adds /no_think to the system prompt only when missing', async () => {
  for (const [prompt, expected] of [['Plain personality', 'Plain personality\n/no_think'],
    ['Server personality /no_think', 'Server personality /no_think']]) {
    const { env, calls } = setup();
    env.SYSTEM_PROMPT = prompt;
    await worker.fetch(request(), env);
    const messages = (calls[0][1] as { messages: { role: string; content: string }[] }).messages;
    assert.deepEqual(messages[0], { role: 'system', content: expected });
  }
});

test('upstream errors are generic and never retried', async () => {
  const { env } = setup();
  let calls = 0;
  env.AI.run = async () => { calls++; throw new Error('private upstream detail'); };
  const res = await worker.fetch(request(), env);
  assert.equal(res.status, 502);
  assert.ok(!(await res.text()).includes('private upstream detail'));
  assert.equal(calls, 1);
});

test('health and routing never invoke inference', async () => {
  const { env, calls } = setup();
  assert.equal((await worker.fetch(new Request('https://example.test/health'), env)).status, 200);
  assert.equal((await worker.fetch(new Request('https://example.test/unknown'), env)).status, 404);
  assert.equal((await worker.fetch(new Request('https://example.test/v1/chat'), env)).status, 405);
  const malformed = request();
  malformed.headers.set('Content-Type', 'text/plain');
  assert.equal((await worker.fetch(malformed, env)).status, 415);
  assert.equal(calls.length, 0);
});
