import express, { Request, Response } from 'express';
import helmet from 'helmet';
import dotenv from 'dotenv';
import fs from 'fs';
import path from 'path';
import Database from 'better-sqlite3';
import { VectorMemory } from './memory';
import { cloudflareChat, cloudflareConfig, CloudflareError, CLOUDFLARE_MAX_OUTPUT_TOKENS } from './cloudflare-provider';

dotenv.config();

// Configuration
const PORT = parseInt(process.env.PORT || '3042', 10);
const OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY;
const OPENROUTER_BASE_URL = 'https://openrouter.ai/api/v1/chat/completions';
const MODEL = process.env.MODEL || 'qwen/qwen3-4b:free';
const REPO_URL = process.env.REPO_URL || 'https://github.com/splinesreticulating/eggdrop-ai';
const BOT_NAME = process.env.BOT_NAME || 'bot';
const DEBUG_LOG_REQUESTS = process.env.DEBUG_LOG_REQUESTS === 'true';
const CHAT_PROVIDER = process.env.CHAT_PROVIDER || 'openrouter';
if (!['openrouter', 'cloudflare'].includes(CHAT_PROVIDER)) {
  console.error('ERROR: CHAT_PROVIDER must be openrouter or cloudflare');
  process.exit(1);
}
let cloudflare: ReturnType<typeof cloudflareConfig> | undefined;
if (CHAT_PROVIDER === 'cloudflare') {
  try { cloudflare = cloudflareConfig(process.env); }
  catch (error) {
    console.error(error instanceof Error ? error.message : 'Invalid Cloudflare configuration');
    process.exit(1);
  }
}

// Validate required configuration on startup
if (CHAT_PROVIDER === 'openrouter' && !OPENROUTER_API_KEY) {
  console.error('ERROR: OPENROUTER_API_KEY environment variable is not set');
  console.error('Get your API key from: https://openrouter.ai/keys');
  process.exit(1);
}

// Vector Memory Configuration
const memory = new VectorMemory({
  dbPath: process.env.MEMORY_DB_PATH || path.join(__dirname, 'data', 'memory.db'),
  topK: parseInt(process.env.MEMORY_TOP_K || '15', 10),
  includeRecent: parseInt(process.env.MEMORY_RECENT_COUNT || '5', 10),
  enabled: process.env.MEMORY_ENABLED !== 'false',
  retentionDays: parseInt(process.env.MEMORY_RETENTION_DAYS || '90', 10)
});

const app = express();
app.use(helmet());
app.use(express.json({ limit: '10kb' }));

// Limits
const MAX_MESSAGE_LENGTH = 1000;
const MAX_USER_LENGTH = 100;
const MAX_CHANNEL_LENGTH = 100;
const TRIM_MESSAGE_TO = 500;
const API_TIMEOUT_MS = 90000; // 90 seconds for slow free tier models
const MAX_TOKENS = 300;
const SUMMARY_MAX_TOKENS = 150;
const SUMMARY_MAX_CHARS = 380; // one IRC line (512-byte limit incl. PRIVMSG overhead)
const HAIKU_MAX_TOKENS = 100;
if (cloudflare && MAX_TOKENS > CLOUDFLARE_MAX_OUTPUT_TOKENS) {
  console.warn(`MAX_TOKENS ${MAX_TOKENS} exceeds the Cloudflare provider cap; replies are limited to ${CLOUDFLARE_MAX_OUTPUT_TOKENS} tokens`);
}
const TEMPERATURE = 1.2;
const TOP_P = 1.0;
const FREQUENCY_PENALTY = 0.8;
const BASH_DB_PATH = process.env.BASH_DB_PATH || path.join(__dirname, 'data', 'bash-quotes.db');

// Load system prompt from file (plus optional gitignored local additions) and substitute bot name
const LOCAL_PROMPT_PATH = path.join(__dirname, 'system-prompt.local.txt');
const SYSTEM_PROMPT = [
  fs.readFileSync(path.join(__dirname, 'system-prompt.txt'), 'utf-8').trim(),
  fs.existsSync(LOCAL_PROMPT_PATH) ? fs.readFileSync(LOCAL_PROMPT_PATH, 'utf-8').trim() : ''
].filter(Boolean).join('\n').replace(/\{\{BOT_NAME\}\}/g, BOT_NAME);

interface ChatRequest {
  message: string;
  user: string;
  channel: string;
}

interface OpenRouterResponse {
  choices?: Array<{ message?: { content?: string } }>;
  usage?: { total_tokens: number; prompt_tokens: number; completion_tokens: number };
}

// Helpers
const isValidString = (value: unknown, maxLength: number): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= maxLength;

const sanitizeForLog = (text: string): string => text.replace(/[\x00-\x1F\x7F]/g, '');

const validateRequest = (req: ChatRequest): string | null => {
  if (!isValidString(req.message, MAX_MESSAGE_LENGTH)) return 'Missing or invalid message';
  if (!isValidString(req.user, MAX_USER_LENGTH)) return 'Missing or invalid user';
  if (!isValidString(req.channel, MAX_CHANNEL_LENGTH)) return 'Missing or invalid channel';
  return null;
};

// Bash quotes db (lazy-initialized on first /bash request)
let bashDb: Database.Database | null = null;
function getBashDb(): Database.Database {
  if (!bashDb) {
    if (!fs.existsSync(BASH_DB_PATH)) {
      throw new Error('bash-quotes.db not found. Run: cd gateway && node import-bash-quotes.js');
    }
    bashDb = new Database(BASH_DB_PATH, { readonly: true });
  }
  return bashDb;
}

// Health check endpoint
app.get('/health', (_req: Request, res: Response) => {
  res.send('OK');
});

// Bash.org quote endpoint
app.post('/bash', (req: Request, res: Response) => {
  const { subcommand = 'random', arg = '' } = req.body as { subcommand?: string; arg?: string };
  try {
    const db = getBashDb();
    type QuoteRow = { id: number; score: number; quote: string };
    let row: QuoteRow | undefined;

    const IRC_MAX_LINES = 15;
    const IRC_MAX_CHARS = 600;
    const isFitForIRC = (q: QuoteRow) => {
      const lines = q.quote.split('\n').filter((l: string) => l.trim());
      return lines.length <= IRC_MAX_LINES && q.quote.length <= IRC_MAX_CHARS;
    };

    if (subcommand === 'random') {
      for (let i = 0; i < 10; i++) {
        const candidate = db.prepare('SELECT id, score, quote FROM quotes ORDER BY RANDOM() LIMIT 1').get() as QuoteRow;
        if (isFitForIRC(candidate)) { row = candidate; break; }
      }
    } else if (subcommand === 'top') {
      const top = db.prepare('SELECT id, score, quote FROM quotes ORDER BY score DESC LIMIT 100').all() as QuoteRow[];
      const candidates = top.filter(isFitForIRC);
      if (candidates.length) row = candidates[Math.floor(Math.random() * candidates.length)];
    } else if (subcommand === 'id') {
      const id = parseInt(arg, 10);
      if (isNaN(id)) return res.status(400).send('Invalid quote ID');
      const candidate = db.prepare('SELECT id, score, quote FROM quotes WHERE id = ?').get(id) as QuoteRow;
      if (candidate && isFitForIRC(candidate)) row = candidate;
    } else if (subcommand === 'search') {
      if (!arg.trim()) return res.status(400).send('Search term required');
      const candidate = db.prepare("SELECT id, score, quote FROM quotes WHERE quote LIKE ? ORDER BY score DESC LIMIT 1").get(`%${arg}%`) as QuoteRow;
      if (candidate && isFitForIRC(candidate)) row = candidate;
    } else {
      return res.status(400).send('Unknown subcommand');
    }

    if (!row) return res.send('No quote found.');

    const lines = row.quote.split('\n').filter((l: string) => l.trim());
    res.send([`bash.org #${row.id} [score: ${row.score}]`, ...lines].join('\n'));
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'bash quote error';
    res.status(500).send(msg);
  }
});

// Store message endpoint (no LLM response, just memory storage)
app.post('/store', async (req: Request, res: Response) => {
  try {
    const chatReq = req.body as ChatRequest;

    const validationError = validateRequest(chatReq);
    if (validationError) return res.status(400).send(validationError);

    const trimmedMessage = chatReq.message.trim().slice(0, TRIM_MESSAGE_TO);

    // Store message in vector memory (async, doesn't block)
    memory.addMessage(chatReq.channel, chatReq.user, trimmedMessage, 'user').catch(err => {
      console.error('Failed to store message:', err);
    });

    res.send('Stored');
  } catch (error) {
    console.error('Store endpoint error:', error);
    res.status(500).send('Internal gateway error');
  }
});

// Clip text to a hard character budget, preferring the last complete sentence.
function truncateToSentence(text: string, maxChars: number): string {
  const oneLine = text.replace(/\s+/g, ' ').trim();
  if (oneLine.length <= maxChars) return oneLine;

  const clipped = oneLine.slice(0, maxChars);
  const lastSentence = Math.max(
    clipped.lastIndexOf('. '),
    clipped.lastIndexOf('! '),
    clipped.lastIndexOf('? ')
  );
  if (lastSentence > maxChars / 2) return clipped.slice(0, lastSentence + 1);

  const lastSpace = clipped.lastIndexOf(' ');
  return (lastSpace > 0 ? clipped.slice(0, lastSpace) : clipped).trimEnd() + '...';
}

// Summary endpoint (time-based retrieval, no semantic search)
app.post('/summary', async (req: Request, res: Response) => {
  if (!OPENROUTER_API_KEY) return res.status(503).send('Summary provider is not configured');
  try {
    const { channel, hours } = req.body as { channel: string; hours: number };

    if (!isValidString(channel, MAX_CHANNEL_LENGTH)) {
      return res.status(400).send('Missing or invalid channel');
    }

    const sinceTimestamp = Date.now() - (hours * 60 * 60 * 1000);
    const messages = await memory.getMessagesSince(channel, sinceTimestamp);

    if (messages.length === 0) {
      return res.type('text/plain').send(`No messages recorded in the last ${hours} hours.`);
    }

    // Build message log; cap total input at ~6000 chars (take from the end = most recent)
    let messageLog = messages.map(m => `${m.user}: ${m.message}`).join('\n');
    if (messageLog.length > 6000) {
      messageLog = messageLog.slice(-6000);
    }

    const summaryMessages = [
      {
        role: 'system',
        content: 'Summarize the following IRC channel activity. Output ONLY the summary itself — never restate or mention these instructions, never add a preamble or a note about length. Keep it to 2 sentences or fewer and under 350 characters; anything longer is cut off mid-word by IRC. Always finish your final sentence — never trail off mid-sentence. Be factual and concise. Focus on main topics and notable events. Use plain text only — no markdown, no bold, no asterisks, no emphasis.'
      },
      {
        role: 'user',
        content: `Summarize the last ${hours} hours of activity in ${channel}:\n\n${messageLog}`
      }
    ];

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), API_TIMEOUT_MS);

    try {
      const response = await fetch(OPENROUTER_BASE_URL, {
        method: 'POST',
        signal: controller.signal,
        headers: {
          'Authorization': `Bearer ${OPENROUTER_API_KEY}`,
          'Content-Type': 'application/json',
          'HTTP-Referer': REPO_URL,
          'X-Title': 'Eggdrop AI Bot',
        },
        body: JSON.stringify({
          model: MODEL,
          messages: summaryMessages,
          max_tokens: SUMMARY_MAX_TOKENS,
          temperature: TEMPERATURE,
          top_p: TOP_P,
          frequency_penalty: FREQUENCY_PENALTY,
        }),
      });
      clearTimeout(timeoutId);

      if (!response.ok) {
        const errorText = await response.text();
        console.error(`OpenRouter error (summary): ${response.status} - ${errorText}`);
        return res.status(502).send('LLM service error');
      }

      const data = await response.json() as OpenRouterResponse;
      const reply = data.choices?.[0]?.message?.content?.trim();

      if (!reply) return res.status(502).send('Empty response from LLM');

      const trimmed = truncateToSentence(reply, SUMMARY_MAX_CHARS);

      console.log(`[${new Date().toISOString()}] /summary ${sanitizeForLog(channel)} (${messages.length} msgs, ${hours}h, ${trimmed.length} chars)`);
      res.type('text/plain').send(trimmed);

    } catch (fetchError: unknown) {
      clearTimeout(timeoutId);
      if (fetchError instanceof Error && fetchError.name === 'AbortError') {
        return res.status(504).send('LLM service timeout');
      }
      throw fetchError;
    }
  } catch (error) {
    console.error('Summary endpoint error:', error);
    res.status(500).send('Internal gateway error');
  }
});

// Haiku endpoint (time-based; distills recent channel activity into a 5-7-5 haiku)
app.post('/haiku', async (req: Request, res: Response) => {
  if (!OPENROUTER_API_KEY) return res.status(503).send('Haiku provider is not configured');
  try {
    const { channel, hours } = req.body as { channel: string; hours?: number };

    if (!isValidString(channel, MAX_CHANNEL_LENGTH)) {
      return res.status(400).send('Missing or invalid channel');
    }

    const windowHours = typeof hours === 'number' && hours > 0 && hours <= 96 ? hours : 24;
    const sinceTimestamp = Date.now() - (windowHours * 60 * 60 * 1000);
    const messages = await memory.getMessagesSince(channel, sinceTimestamp);

    // Nothing to versify — 204 so the caller can stay silent rather than post filler
    if (messages.length === 0) {
      return res.status(204).end();
    }

    // Build message log; cap total input at ~6000 chars (take from the end = most recent)
    let messageLog = messages.map(m => `${m.user}: ${m.message}`).join('\n');
    if (messageLog.length > 6000) {
      messageLog = messageLog.slice(-6000);
    }

    const haikuMessages = [
      {
        role: 'system',
        content: 'You are a haiku poet. Read the IRC channel log and distill its mood and topics into a single haiku: exactly three lines, 5-7-5 syllables, no title, no rhyme, no commentary, no quotation marks, no numbering. Output only the three lines. Use plain ASCII characters only -- no emojis, no smart quotes, no em dashes.'
      },
      {
        role: 'user',
        content: `Write a haiku capturing the last ${windowHours} hours in ${channel}:\n\n${messageLog}`
      }
    ];

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), API_TIMEOUT_MS);

    try {
      const response = await fetch(OPENROUTER_BASE_URL, {
        method: 'POST',
        signal: controller.signal,
        headers: {
          'Authorization': `Bearer ${OPENROUTER_API_KEY}`,
          'Content-Type': 'application/json',
          'HTTP-Referer': REPO_URL,
          'X-Title': 'Eggdrop AI Bot',
        },
        body: JSON.stringify({
          model: MODEL,
          messages: haikuMessages,
          max_tokens: HAIKU_MAX_TOKENS,
          temperature: TEMPERATURE,
          top_p: TOP_P,
          frequency_penalty: FREQUENCY_PENALTY,
        }),
      });
      clearTimeout(timeoutId);

      if (!response.ok) {
        const errorText = await response.text();
        console.error(`OpenRouter error (haiku): ${response.status} - ${errorText}`);
        return res.status(502).send('LLM service error');
      }

      const data = await response.json() as OpenRouterResponse;
      const reply = data.choices?.[0]?.message?.content?.trim();

      if (!reply) return res.status(502).send('Empty response from LLM');

      console.log(`[${new Date().toISOString()}] /haiku ${sanitizeForLog(channel)} (${messages.length} msgs, ${windowHours}h)`);
      res.type('text/plain').send(reply);

    } catch (fetchError: unknown) {
      clearTimeout(timeoutId);
      if (fetchError instanceof Error && fetchError.name === 'AbortError') {
        return res.status(504).send('LLM service timeout');
      }
      throw fetchError;
    }
  } catch (error) {
    console.error('Haiku endpoint error:', error);
    res.status(500).send('Internal gateway error');
  }
});

app.post('/chat', async (req: Request, res: Response) => {
  try {
    const chatReq = req.body as ChatRequest;

    const validationError = validateRequest(chatReq);
    if (validationError) return res.status(400).send(validationError);

    const trimmedMessage = chatReq.message.trim().slice(0, TRIM_MESSAGE_TO);
    console.log(`[${new Date().toISOString()}] ${sanitizeForLog(chatReq.user)} in ${sanitizeForLog(chatReq.channel)}: ${sanitizeForLog(trimmedMessage)}`);

    // NOTE: User message is already stored by Eggdrop via /store endpoint
    // We don't store it again here to avoid duplication
    // We only store the assistant's response below (after LLM generates it)

    // Get relevant context from vector memory
    // This returns messages sorted chronologically (oldest to newest)
    const contextMessages = await memory.getContext(chatReq.channel, trimmedMessage);

    // Build messages array with context
    // Order: system prompt → historical context (chronological) → current message
    const messages = [
      { role: 'system', content: SYSTEM_PROMPT },
      ...contextMessages.map(msg => {
        if (msg.role === 'user') {
          return { role: msg.role, content: `${msg.user}: ${msg.message}` };
        } else {
          // Clean assistant messages that may have been stored with a bot name prefix
          const cleanedContent = msg.message.replace(/^[a-zA-Z0-9_\-]+:\s*/, '').trim();
          return { role: msg.role, content: cleanedContent };
        }
      })
    ];

    // Only append current message if it's not already the last message in context
    // (The /store call from Eggdrop usually completes before /chat, so it's often already there)
    const lastMessage = contextMessages[contextMessages.length - 1];
    const currentMessageAlreadyInContext = lastMessage &&
      lastMessage.user === chatReq.user &&
      lastMessage.message === trimmedMessage;

    if (!currentMessageAlreadyInContext) {
      messages.push({ role: 'user', content: `${chatReq.user}: ${trimmedMessage}` });
    }

    const sendReply = (reply: string) => {
      const cleanedReply = reply.replace(/^[a-zA-Z0-9_\-]+:\s*/, '').trim();
      console.log(`  → Reply: ${sanitizeForLog(cleanedReply)}`);
      memory.addMessage(chatReq.channel, 'assistant', cleanedReply, 'assistant').catch(err => {
        console.error('Failed to store assistant message:', err);
      });
      return res.type('text/plain').send(cleanedReply);
    };

    if (cloudflare) {
      try { return sendReply(await cloudflareChat(cloudflare, messages, MAX_TOKENS, API_TIMEOUT_MS)); }
      catch (error) {
        if (error instanceof CloudflareError) {
          console.error(`Cloudflare chat failed: ${error.status} ${error.message}`);
          return res.status(error.status).send(error.message);
        }
        throw error;
      }
    }

    // Debug logging: log full request if enabled
    if (DEBUG_LOG_REQUESTS) {
      console.log('[DEBUG] Full request to OpenRouter:');
      console.log(JSON.stringify({
        model: MODEL,
        messages: messages,
        max_tokens: MAX_TOKENS,
        temperature: TEMPERATURE,
        top_p: TOP_P,
      }, null, 2));
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), API_TIMEOUT_MS);

    try {
      const response = await fetch(OPENROUTER_BASE_URL, {
        method: 'POST',
        signal: controller.signal,
        headers: {
          'Authorization': `Bearer ${OPENROUTER_API_KEY}`,
          'Content-Type': 'application/json',
          'HTTP-Referer': REPO_URL,
          'X-Title': 'Eggdrop AI Bot',
        },
        body: JSON.stringify({
          model: MODEL,
          messages: messages,
          max_tokens: MAX_TOKENS,
          temperature: TEMPERATURE,
          top_p: TOP_P,
          frequency_penalty: FREQUENCY_PENALTY,
        }),
      });
      clearTimeout(timeoutId);

      if (!response.ok) {
        const errorText = await response.text();
        console.error(`OpenRouter error: ${response.status} - ${errorText}`);
        return res.status(502).send('LLM service error');
      }

      const data = await response.json() as OpenRouterResponse;
      const reply = data.choices?.[0]?.message?.content?.trim();

      if (!reply) {
        console.error('No reply from LLM:', JSON.stringify(data));
        return res.status(502).send('Empty response from LLM');
      }

      if (data.usage) {
        console.log(`  → Tokens: ${data.usage.total_tokens} (prompt: ${data.usage.prompt_tokens}, completion: ${data.usage.completion_tokens})`);
      }

      sendReply(reply);

    } catch (fetchError: unknown) {
      clearTimeout(timeoutId);
      if (fetchError instanceof Error && fetchError.name === 'AbortError') {
        console.error('OpenRouter API timeout');
        return res.status(504).send('LLM service timeout');
      }
      throw fetchError;
    }

  } catch (error) {
    console.error('Gateway error:', error);
    res.status(500).send('Internal gateway error');
  }
});

// Initialize memory system and start server
(async () => {
  try {
    // Initialize vector memory (loads embedding model)
    await memory.initialize();

    app.listen(PORT, '127.0.0.1', () => {
      console.log(`Eggdrop AI gateway listening on 127.0.0.1:${PORT}`);
      console.log(`Chat provider: ${CHAT_PROVIDER}${CHAT_PROVIDER === 'openrouter' ? ` (${MODEL})` : ''}`);
      if (memory.isReady()) {
        const stats = memory.getStats();
        console.log(`Vector memory: ${stats.totalMessages} messages stored`);
      }
    });

    // Graceful shutdown
    process.on('SIGINT', async () => {
      console.log('\nShutting down gracefully...');
      await memory.close();
      process.exit(0);
    });

    process.on('SIGTERM', async () => {
      console.log('\nShutting down gracefully...');
      await memory.close();
      process.exit(0);
    });
  } catch (err) {
    console.error('Failed to start server:', err);
    process.exit(1);
  }
})();
