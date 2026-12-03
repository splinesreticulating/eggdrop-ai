import { parseArgs } from 'node:util';
import { randomBytes } from 'node:crypto';
import { readFileSync, existsSync, writeFileSync, chmodSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const { values } = parseArgs({ options: {
  'bot-name': { type: 'string' },
  'gateway-dir': { type: 'string' },
} });
if (!values['bot-name']?.trim()) throw new Error('Pass --bot-name with the configured IRC nickname');
const root = fileURLToPath(new URL('../', import.meta.url));
const gateway = resolve(values['gateway-dir'] ?? resolve(root, '../gateway'));
const local = resolve(gateway, 'system-prompt.local.txt');
// Match the gateway's exact loading/substitution order, including private additions.
const prompt = [readFileSync(resolve(gateway, 'system-prompt.txt'), 'utf8').trim(),
  existsSync(local) ? readFileSync(local, 'utf8').trim() : ''].filter(Boolean).join('\n')
  .replace(/\{\{BOT_NAME\}\}/g, values['bot-name']);
const target = resolve(root, '.dev.vars');
const previous = existsSync(target) ? readFileSync(target, 'utf8') : '';
const tokenLine = previous.match(/^API_TOKEN=([A-Za-z0-9_-]{32,})$/m);
if (previous && !tokenLine) throw new Error('Existing .dev.vars has no compatible API_TOKEN; refusing to overwrite it');
// Preserve the deployed application credential; do not rotate it when updating personality.
const token = tokenLine?.[1] ?? randomBytes(32).toString('base64url');
if (previous) chmodSync(target, 0o600);
// Drop the old SYSTEM_PROMPT whole: it may be a quoted value spanning several lines.
const retained = previous.replace(/^SYSTEM_PROMPT=(['`"])[\s\S]*?\1[ \t]*$|^SYSTEM_PROMPT=.*$/m, '')
  .split(/\r?\n/).filter(line => line && !line.startsWith('API_TOKEN='));
// .dev.vars is parsed by dotenv: double quotes only expand \n and \r, so JSON escapes like \" or \\
// would survive literally. Single quotes and backticks are taken verbatim (multiline allowed), so use
// whichever the prompt doesn't contain. A trailing backslash would escape the closing quote.
const quote = ["'", '`'].find(q => !prompt.includes(q));
if (!quote || prompt.endsWith('\\')) {
  throw new Error("Prompt contains both ' and ` (or ends in a backslash); dotenv cannot store it verbatim");
}
writeFileSync(target, [...retained, `API_TOKEN=${token}`, `SYSTEM_PROMPT=${quote}${prompt}${quote}`, ''].join('\n'),
  { mode: 0o600 });
console.log('Prepared application token and rendered gateway personality in private .dev.vars');
console.log(`Private prompt additions included: ${existsSync(local) ? 'yes' : 'no'}`);
