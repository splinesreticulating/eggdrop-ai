import { randomUUID } from 'node:crypto';

export interface ContextMessage { role: string; content: string }
export interface CloudflareConfig { url: string; token: string }

// The Worker clamps output to this too: a per-reply budget guard for the Workers AI free tier.
export const CLOUDFLARE_MAX_OUTPUT_TOKENS = 300;

export class CloudflareError extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

export function cloudflareConfig(env: NodeJS.ProcessEnv): CloudflareConfig {
  if (!env.CLOUDFLARE_AI_URL || !env.CLOUDFLARE_AI_TOKEN || env.CLOUDFLARE_AI_TOKEN.length < 32) {
    throw new Error('Cloudflare chat requires CLOUDFLARE_AI_URL and CLOUDFLARE_AI_TOKEN (at least 32 characters)');
  }
  let url: URL;
  try { url = new URL(env.CLOUDFLARE_AI_URL); }
  catch { throw new Error('CLOUDFLARE_AI_URL must be an HTTPS Worker origin'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || url.pathname !== '/') {
    throw new Error('CLOUDFLARE_AI_URL must be an HTTPS Worker origin');
  }
  return { url: `${url.origin}/v1/chat`, token: env.CLOUDFLARE_AI_TOKEN };
}

// Keep the newest context in chronological order, always retaining the current user turn.
// Count UTF-8 JSON bytes as well as characters: Unicode and JSON escapes expand on the wire.
export function cloudflareRequest(messages: ContextMessage[], maxTokens: number) {
  const current = messages.at(-1);
  if (!current || current.role !== 'user' || !current.content.trim()) {
    throw new CloudflareError(400, 'Missing or invalid message');
  }
  const selected: ContextMessage[] = [];
  const body = { request_id: randomUUID(), profile: 'channel-companion', messages: selected,
    max_output_tokens: Math.max(1, Math.min(CLOUDFLARE_MAX_OUTPUT_TOKENS, Math.floor(maxTokens))) };
  let chars = 0;
  for (let i = messages.length - 1; i >= 0 && selected.length < 16; i--) {
    const m = messages[i];
    if (m.role !== 'user' && m.role !== 'assistant') continue;
    const content = m.content.slice(0, 2000);
    if (!content.trim()) continue;
    if (chars + content.length > 8000) break;
    selected.unshift({ role: m.role, content });
    if (Buffer.byteLength(JSON.stringify(body), 'utf8') > 16384) {
      selected.shift();
      break;
    }
    chars += content.length;
  }
  if (!selected.length) throw new CloudflareError(400, 'Message exceeds provider limits');
  return body;
}

export async function cloudflareChat(config: CloudflareConfig, messages: ContextMessage[], maxTokens: number,
  timeoutMs: number, fetcher: typeof fetch = fetch): Promise<string> {
  const body = cloudflareRequest(messages, maxTokens);
  try {
    const response = await fetcher(config.url, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
      headers: { Authorization: `Bearer ${config.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!response.ok) {
      // The Worker's error body is a short code (e.g. unauthorized, inference_disabled) and never
      // contains prompts or secrets, so log it to make token/config problems diagnosable.
      const text = (await response.text().catch(() => '')).slice(0, 500);
      let code = 'unknown';
      try { const e: unknown = JSON.parse(text); if (typeof e === 'object' && e && 'error' in e) code = String(e.error); }
      catch { /* non-JSON body, e.g. from a proxy */ }
      console.error(`Cloudflare error: ${response.status} ${code.replace(/[^\w.-]/g, '').slice(0, 64)}`);
      throw new CloudflareError(502, 'LLM service error');
    }
    // Bound the response even if a proxy or upstream returns an unexpected payload.
    const reader = response.body?.getReader();
    if (!reader) throw new CloudflareError(502, 'Empty response from LLM');
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > 50_000) { await reader.cancel(); throw new CloudflareError(502, 'LLM service error'); }
        chunks.push(value);
      }
    } finally { reader.releaseLock(); }
    const data: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (typeof data !== 'object' || data === null || !('request_id' in data) || data.request_id !== body.request_id ||
        !('reply' in data) || typeof data.reply !== 'string' || !data.reply.trim()) {
      throw new CloudflareError(502, 'Empty response from LLM');
    }
    const reply = data.reply.replace(/[^\x20-\x7e]/g, ' ').replace(/\s+/g, ' ').trim();
    if (!reply) throw new CloudflareError(502, 'Empty response from LLM');
    return reply;
  } catch (error) {
    if (error instanceof CloudflareError) throw error;
    if (error instanceof Error && ['TimeoutError', 'AbortError'].includes(error.name)) {
      console.error('Cloudflare error: timeout');
      throw new CloudflareError(504, 'LLM service timeout');
    }
    // Network failures, redirects (redirect: 'error') and malformed JSON land here.
    console.error(`Cloudflare error: ${error instanceof Error ? `${error.name}: ${error.message}` : 'unknown'}`);
    throw new CloudflareError(502, 'LLM service error');
  }
}
