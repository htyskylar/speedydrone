// npm run sync [-- --full] [-- --only=shopify|gmail]
import '../env.ts';
import { initSchema, closeDb } from '../db/db.ts';
import { migrate } from '../db/migrate.ts';
import { bootstrapLive } from '../db/bootstrap.ts';
import { syncAll, anyIntegration } from './sync.ts';
import { runEngines } from '../ai/run.ts';

initSchema();
migrate();
if (process.env.HQ_MODE === 'live') bootstrapLive();
if (!anyIntegration()) {
  console.log('No integration configured. Copy .env.example to .env and fill in Shopify and/or Google settings (see README → Connecting Shopify and Gmail).');
  process.exit(1);
}
const only = process.argv.find((a) => a.startsWith('--only='))?.split('=')[1] as 'shopify' | 'gmail' | undefined;
const results = await syncAll({ full: process.argv.includes('--full'), only });
for (const r of results) console.log(`${r.ok ? '✓' : '✗'} ${r.source}: ${r.detail}`);
const e = await runEngines({ actorId: null });
console.log(`AI layer: ${e.followups.created} follow-up decisions, ${e.insights.created} insights.`);
closeDb();
process.exit(results.every((r) => r.ok) ? 0 : 1);
