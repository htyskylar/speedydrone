import '../env.ts';
// Runs the AI layer: scheduled sends, follow-up decisions, insights and content opportunities.
// Called on server start, every HQ_ENGINE_MINUTES (default 15), from the UI, or `npm run engine`.
import { processOutbox } from './outbox.ts';
import { runFollowups } from './followups.ts';
import { refreshInsights } from './insights.ts';
import { refreshOpportunities } from './content.ts';
import { setMeta, closeDb } from '../db/db.ts';
import { nowIso } from '../lib/time.ts';

export async function runEngines(_opts: { actorId: number | null } = { actorId: null }) {
  const outbox = processOutbox();
  const followups = await runFollowups();
  const insights = refreshInsights();
  const content = refreshOpportunities();
  setMeta('engine_last_run', nowIso());
  return { outbox, followups, insights, content };
}

const isMain = process.argv[1]?.endsWith('run.ts');
if (isMain) {
  const r = await runEngines();
  console.log(JSON.stringify(r, null, 2));
  closeDb();
}
