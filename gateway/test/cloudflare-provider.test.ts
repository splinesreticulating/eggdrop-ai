import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cloudflareConfig, cloudflareRequest, cloudflareChat, CloudflareError } from '../cloudflare-provider.ts';

const config = { url: 'https://example.test/v1/chat', token: 'x'.repeat(43) };
const current = { role: 'user', content: 'listener: Hello' };

test('configuration requires HTTPS origin and application token', () => {
  assert.deepEqual(cloudflareConfig({ CLOUDFLARE_AI_URL: 'https://example.test', CLOUDFLARE_AI_TOKEN: config.token }), config);
  for (const url of ['http://example.test', 'https://user:pass@example.test', 'https://example.test/v1/chat',
    'https://example.test/?token=x', 'https://example.test/#fragment', 'invalid']) {
    assert.throws(() => cloudflareConfig({ CLOUDFLARE_AI_URL: url, CLOUDFLARE_AI_TOKEN: config.token }));
  }
  assert.throws(() => cloudflareConfig({}));
});

test('keeps newest chronological context, omits system instructions and clamps output', () => {
  const history = Array.from({ length: 25 }, (_, i) => ({ role: 'user', content: String(i) }));
  const body = cloudflareRequest([{ role: 'system', content: 'Private local prompt' }, ...history, current], 900);
  assert.equal(body.messages.length, 16);
  assert.deepEqual(body.messages.at(-1), current);
  assert.equal(body.messages[0].content, '10');
  assert.equal(body.max_output_tokens, 300);
  assert.ok(!JSON.stringify(body).includes('Private local prompt'));
});

test('respects message, total character and serialized UTF-8 byte budgets', () => {
  for (const content of ['x'.repeat(4000), '\\"'.repeat(2000), '雪'.repeat(2000), '😀'.repeat(1000)]) {
    const history = Array(30).fill({ role: 'user', content });
    const body = cloudflareRequest([...history, current], 100);
    assert.ok(body.messages.every(m => m.content.length <= 2000));
    assert.ok(body.messages.reduce((n, m) => n + m.content.length, 0) <= 8000);
    assert.ok(Buffer.byteLength(JSON.stringify(body)) <= 16384);
    assert.deepEqual(body.messages.at(-1), current);
  }
  assert.throws(() => cloudflareRequest([], 100));
  assert.throws(() => cloudflareRequest([{ role: 'assistant', content: 'Hello' }], 100));
});

test('authenticates one request, refuses redirects, validates correlation and sanitizes reply', async () => {
  let calls = 0;
  const reply = await cloudflareChat(config, [current], 100, 90_000, async (url, options) => {
    calls++;
    assert.equal(url, config.url);
    assert.equal(options?.redirect, 'error');
    assert.equal((options?.headers as Record<string, string>).Authorization, `Bearer ${config.token}`);
    assert.ok(options?.signal);
    const request = JSON.parse(String(options?.body));
    return Response.json({ request_id: request.request_id, reply: '\x01Hello — channel!\n' });
  });
  assert.equal(reply, 'Hello channel!');
  assert.equal(calls, 1);
});

test('masks upstream errors and malformed replies without retries', async () => {
  for (const response of [new Response('private details', { status: 401 }), new Response('not JSON'),
    Response.json({ request_id: 'wrong', reply: 'Hi' })]) {
    let calls = 0;
    await assert.rejects(cloudflareChat(config, [current], 100, 90_000, async () => { calls++; return response; }),
      (error: unknown) => error instanceof CloudflareError && error.status === 502 && !error.message.includes('private'));
    assert.equal(calls, 1);
  }
});

test('oversized upstream responses and timeouts map to plain gateway errors', async () => {
  await assert.rejects(cloudflareChat(config, [current], 100, 90_000, async () => new Response('x'.repeat(50001))),
    (error: unknown) => error instanceof CloudflareError && error.status === 502);
  await assert.rejects(cloudflareChat(config, [current], 100, 90_000, async () => {
    throw new DOMException('private timeout details', 'TimeoutError');
  }), (error: unknown) => error instanceof CloudflareError && error.status === 504 && error.message === 'LLM service timeout');
});
