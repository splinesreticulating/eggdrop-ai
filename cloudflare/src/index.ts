// Env is generated from cloudflare.config.ts by `npm run types`.
const MODEL = '@cf/qwen/qwen3-30b-a3b-fp8';
const MAX_BODY_BYTES = 16_384;
type Message = { role: 'user' | 'assistant'; content: string };

class RequestError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });
}

async function authenticate(request: Request, token: string): Promise<boolean> {
  const value = request.headers.get('Authorization') ?? '';
  if (!value.startsWith('Bearer ') || value.length <= 7 || value.length > 1024) return false;
  // HMAC verification avoids comparing secret strings or depending on Node APIs.
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(token),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
  const challenge = new TextEncoder().encode('eggdrop-ai-auth-v1');
  const signature = await crypto.subtle.sign('HMAC', key, challenge);
  const suppliedKey = await crypto.subtle.importKey('raw', new TextEncoder().encode(value.slice(7)),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
  return crypto.subtle.verify('HMAC', suppliedKey, signature, challenge);
}

async function readBody(request: Request): Promise<unknown> {
  if (request.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw new RequestError(415, 'unsupported_media_type');
  }
  const reader = request.body?.getReader();
  if (!reader) throw new RequestError(400, 'invalid_json');
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BODY_BYTES) {
        await reader.cancel();
        throw new RequestError(413, 'body_too_large');
      }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes)); }
  catch { throw new RequestError(400, 'invalid_json'); }
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validate(value: unknown): { request_id: string; messages: Message[]; max_tokens: number } {
  if (!object(value) || Object.keys(value).some(key =>
    !['request_id', 'profile', 'messages', 'max_output_tokens'].includes(key))) {
    throw new RequestError(400, 'invalid_request');
  }
  if (typeof value.request_id !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(value.request_id)) {
    throw new RequestError(400, 'invalid_request_id');
  }
  if (value.profile !== 'channel-companion') throw new RequestError(400, 'invalid_profile');
  if (!Array.isArray(value.messages) || value.messages.length < 1 || value.messages.length > 16) {
    throw new RequestError(400, 'invalid_messages');
  }
  const messages: Message[] = value.messages.map((m: unknown) => {
    if (!object(m) || Object.keys(m).some(k => !['role', 'content'].includes(k)) ||
        (m.role !== 'user' && m.role !== 'assistant') || typeof m.content !== 'string' ||
        !m.content.trim() || m.content.length > 2000) throw new RequestError(400, 'invalid_messages');
    return { role: m.role, content: m.content };
  });
  if (messages.at(-1)?.role !== 'user' || messages.reduce((n, m) => n + m.content.length, 0) > 8000) {
    throw new RequestError(400, 'invalid_messages');
  }
  const limit = value.max_output_tokens === undefined ? 120 : value.max_output_tokens;
  if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1) {
    throw new RequestError(400, 'invalid_output_limit');
  }
  return { request_id: value.request_id, messages, max_tokens: Math.min(limit, 300) };
}

// IRC output must be ASCII. Transliterate what we can (cafe with an accent -> cafe, smart quotes,
// dashes) before replacing the rest, so words aren't broken by stray spaces.
function toAscii(text: string): string {
  return text.normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .replace(/[‘’‚′]/g, "'").replace(/[“”„″]/g, '"')
    .replace(/[‐-―−]/g, '-').replace(/…/g, '...')
    .replace(/[^\x20-\x7e]/g, ' ');
}

// Fit one IRC line: end at a sentence if one ends past halfway, else at a word, never mid-word.
function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const sentence = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('! '), cut.lastIndexOf('? '));
  if (sentence > max / 2) return cut.slice(0, sentence + 1);
  const space = cut.lastIndexOf(' ', max - 3);
  return `${(space > 0 ? cut.slice(0, space) : cut.slice(0, max - 3)).trimEnd()}...`;
}

// The model returns OpenAI-compatible choices; do not expose reasoning_content.
// Qwen3 often prefixes even /no_think replies with an empty <think></think> block: drop that,
// but reject any remaining reasoning (non-empty or unterminated) rather than leak it to IRC.
function replyFrom(result: unknown): { reply: string; usage: Record<string, number> } {
  if (!object(result) || !Array.isArray(result.choices)) throw new RequestError(502, 'invalid_model_response');
  const first: unknown = result.choices[0];
  const raw = object(first) && object(first.message) ? first.message.content : undefined;
  const content = typeof raw === 'string' ? raw.replace(/^\s*<think>\s*<\/think>/i, '') : undefined;
  if (typeof content !== 'string' || /<\/?think>/i.test(content)) throw new RequestError(502, 'invalid_model_response');
  const reply = clip(toAscii(content).replace(/\s+/g, ' ').trim(), 380);
  if (!reply) throw new RequestError(502, 'empty_reply');
  const usage: Record<string, number> = { inference_calls: 1 };
  if (object(result.usage)) {
    for (const [source, target] of [['prompt_tokens', 'input_tokens'], ['completion_tokens', 'output_tokens']]) {
      const count = result.usage[source];
      if (typeof count === 'number' && Number.isSafeInteger(count) && count >= 0) usage[target] = count;
    }
  }
  return { reply, usage };
}

// Qwen3 reasons by default, which can use the whole output budget before any reply.
// Enforce its /no_think switch here so it doesn't depend on the deployed SYSTEM_PROMPT.
function withNoThink(prompt: string): string {
  return /\/no_think\b/.test(prompt) ? prompt : `${prompt.trimEnd()}\n/no_think`;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (path === '/health' && request.method === 'GET') return json({ status: 'ok' });
    if (path !== '/v1/chat') return json({ error: 'not_found' }, 404);
    if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);
    let requestId: string | undefined;
    try {
      if (!env.API_TOKEN || env.API_TOKEN.length < 32 || !env.SYSTEM_PROMPT?.trim()) {
        throw new RequestError(503, 'not_configured');
      }
      if (!await authenticate(request, env.API_TOKEN)) throw new RequestError(401, 'unauthorized');
      const input = validate(await readBody(request));
      requestId = input.request_id;
      if (env.INFERENCE_ENABLED !== 'true') throw new RequestError(503, 'inference_disabled');
      // No retries or fallback: every accepted request makes exactly one inference call.
      const result = await env.AI.run(MODEL, {
        messages: [{ role: 'system', content: withNoThink(env.SYSTEM_PROMPT) }, ...input.messages],
        max_tokens: input.max_tokens,
        stream: false,
      });
      return json({ request_id: requestId, model: MODEL, ...replyFrom(result) });
    } catch (error) {
      if (error instanceof RequestError) return json({ request_id: requestId, error: error.code }, error.status);
      // Never log prompts, credentials, or upstream error bodies.
      console.error(JSON.stringify({ event: 'inference_failed', request_id: requestId }));
      return json({ request_id: requestId, error: 'inference_failed' }, 502);
    }
  },
} satisfies ExportedHandler<Env>;
