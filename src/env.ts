// Loaded first by every entry point: reads .env and decides demo vs live mode before the database opens.
// Live mode (real Shopify/Gmail data) uses its own database file so demo data and real data never mix.
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const envFile = join(root, '.env');
if (existsSync(envFile) && typeof (process as any).loadEnvFile === 'function') (process as any).loadEnvFile(envFile);

const wantsLive = process.env.HQ_MODE === 'live' || (!process.env.HQ_MODE && !!(process.env.SHOPIFY_STORE || process.env.GOOGLE_CLIENT_ID));
process.env.HQ_MODE = wantsLive ? 'live' : 'demo';
if (wantsLive && !process.env.HQ_DB) process.env.HQ_DB = join(root, 'data', 'hq-live.db');

export const MODE = process.env.HQ_MODE as 'live' | 'demo';
