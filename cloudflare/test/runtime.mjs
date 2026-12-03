import { Miniflare } from 'miniflare';
import assert from 'node:assert/strict';
import workerd from 'workerd';

// Exercise the actual bundled handler in workerd without remote inference.
const token = 'runtime-test-token-with-at-least-32-characters';
process.env.MINIFLARE_WORKERD_PATH = workerd.default;
const mf = new Miniflare({
  cf: false,
  workers: [{
    name: 'eggdrop-ai-poc',
    modules: true,
    scriptPath: '.cloudflare/output/v0/workers/default/bundle/index.js',
    compatibilityDate: '2026-10-22',
    bindings: { API_TOKEN: token, INFERENCE_ENABLED: 'false', SYSTEM_PROMPT: 'Test' },
  }],
});
try {
  assert.equal((await mf.dispatchFetch('http://localhost/health')).status, 200);
  const payload = JSON.stringify({ request_id: 'runtime-1', profile: 'channel-companion',
    messages: [{ role: 'user', content: 'Hello' }] });
  for (const [authorization, status, code] of [
    ['Bearer wrong-token', 401, 'unauthorized'],
    [`Bearer ${token}`, 503, 'inference_disabled'],
  ]) {
    const response = await mf.dispatchFetch('http://localhost/v1/chat', {
      method: 'POST', body: payload,
      headers: { Authorization: authorization, 'Content-Type': 'application/json' },
    });
    assert.equal(response.status, status);
    assert.equal((await response.json()).error, code);
  }
  console.log('workerd smoke checks passed (health, authentication, inference disabled)');
} finally { await mf.dispose(); }
