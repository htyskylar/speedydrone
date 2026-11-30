// npm run setup — asks for the Shopify and Google values and writes .env (secrets typed hidden).
import { createInterface } from 'node:readline';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, dirname } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const envPath = join(root, '.env');
const current = Object.fromEntries(
  (existsSync(envPath) ? readFileSync(envPath, 'utf8') : '').split('\n').filter((l) => /^[A-Z_]+=/.test(l)).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]),
);

const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: !!process.stdin.isTTY });
let muted = false;
rl._writeToOutput = (s) => { if (!muted) rl.output.write(s); };
// answers are read from a queue so pasted or piped input isn't lost
const lines = [];
const waiting = [];
rl.on('line', (l) => (waiting.length ? waiting.shift()(l) : lines.push(l)));
const nextLine = () => (lines.length ? Promise.resolve(lines.shift()) : new Promise((r) => waiting.push(r)));
const ask = async (q, def = '', secret = false) => {
  process.stdout.write(`${q}${def ? (secret ? ' [keep current]' : ` [${def}]`) : ''}: `);
  muted = secret;
  const a = await nextLine();
  muted = false;
  if (secret) process.stdout.write('\n');
  return a.trim() || def;
};

console.log('\nSpeedyDrone HQ setup — press Enter to keep a value. Secrets are not shown while typing.\n');
console.log('Shopify (Dev Dashboard app → Settings → Credentials)');
const v = { ...current };
v.SHOPIFY_STORE = await ask('  Store address (xxxx.myshopify.com)', current.SHOPIFY_STORE);
v.SHOPIFY_CLIENT_ID = await ask('  Client ID', current.SHOPIFY_CLIENT_ID);
v.SHOPIFY_CLIENT_SECRET = await ask('  Client secret', current.SHOPIFY_CLIENT_SECRET, true);
console.log('\nGmail (Google Cloud → Credentials → OAuth client ID, Web application)');
v.GOOGLE_CLIENT_ID = await ask('  Client ID', current.GOOGLE_CLIENT_ID);
v.GOOGLE_CLIENT_SECRET = await ask('  Client secret', current.GOOGLE_CLIENT_SECRET, true);
v.GMAIL_SALES_ADDRESSES = await ask('  Sales address(es)', current.GMAIL_SALES_ADDRESSES ?? 'sales@speedydrone.ca');
v.HQ_BASE_URL = await ask('  Address you open HQ at', current.HQ_BASE_URL ?? 'http://localhost:3000');
v.HQ_MAIL_TRANSPORT = current.HQ_MAIL_TRANSPORT ?? 'log';
rl.close();

const out = Object.entries(v).filter(([, val]) => val !== undefined && val !== '').map(([k, val]) => `${k}=${val}`).join('\n') + '\n';
writeFileSync(envPath, out, { mode: 0o600 });
console.log(`\nSaved ${envPath} (only readable by you).`);
console.log(`Google redirect URI to register: ${v.HQ_BASE_URL.replace(/\/$/, '')}/connections/gmail/callback`);
console.log('Sending stays a dry run (HQ_MAIL_TRANSPORT=log) until you change it.');
console.log('Next: npm run dev → open Connections → Connect with Google (sign in as the sales mailbox).\n');
