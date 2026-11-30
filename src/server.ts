// SpeedyDrone Retail Operations HQ — web server.
import './env.ts'; // must be first: loads .env and picks demo vs live database
import { Hono } from 'hono';
import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { getCookie, setCookie } from 'hono/cookie';
import { initSchema, isSeeded, DB_PATH } from './db/db.ts';
import { getUser, MODULES, can, type User } from './lib/auth.ts';
import { type Env, takeFlash, formData } from './http.ts';
import { seed } from './db/seed.ts';
import { runEngines } from './ai/run.ts';
import { ensureRules } from './ai/followups.ts';
import { migrate } from './db/migrate.ts';
import { bootstrapLive } from './db/bootstrap.ts';
import { syncAll, anyIntegration } from './integrations/sync.ts';
import { register as connections } from './pages/connections.tsx';

import { register as today } from './pages/today.tsx';
import { register as tasks } from './pages/tasks.tsx';
import { register as orders } from './pages/orders.tsx';
import { register as inventory } from './pages/inventory.tsx';
import { register as purchasing } from './pages/purchasing.tsx';
import { register as inbox } from './pages/inbox.tsx';
import { register as customers } from './pages/customers.tsx';
import { register as crm } from './pages/crm.tsx';
import { register as growth } from './pages/growth.tsx';
import { register as visitors } from './pages/visitors.tsx';
import { register as seo } from './pages/seo.tsx';
import { register as cms } from './pages/cms.tsx';
import { register as handbook } from './pages/handbook.tsx';
import { register as dataHealth } from './pages/datahealth.tsx';
import { register as access } from './pages/access.tsx';
import { register as followups } from './pages/ai-followups.tsx';
import { register as analysis } from './pages/ai-customers.tsx';
import { register as outreach } from './pages/ai-outreach.tsx';
import { register as insights } from './pages/ai-insights.tsx';
import { register as searchAi } from './pages/ai-search.tsx';

initSchema();
migrate();
ensureRules();
const LIVE = process.env.HQ_MODE === 'live';
if (LIVE) {
  bootstrapLive();
  console.log('Live mode — data comes from Shopify and Gmail (Connections page shows status).');
} else if (!isSeeded()) {
  console.log('No data yet — loading SpeedyDrone demo data…');
  seed();
}
// catch up on anything that became due while the server was off (follow-up dates, scheduled sends)
await runEngines({ actorId: null });

const app = new Hono<Env>();

app.use('/static/*', serveStatic({ root: './public', rewriteRequestPath: (p) => p.replace(/^\/static/, '') }));

// Demo session: pick a staff member. Replace with SSO (Google Workspace) in production.
app.use('*', async (c, next) => {
  if (c.req.path.startsWith('/static/')) return next();
  let user: User | undefined = getUser(getCookie(c, 'hq_uid'));
  if (!user) user = getUser(1)!;
  c.set('user', user);
  c.set('flash', takeFlash(c));
  await next();
});

app.post('/session/switch', async (c) => {
  const f = await formData(c);
  const u = getUser(f.user_id);
  if (u) setCookie(c, 'hq_uid', String(u.id), { path: '/', httpOnly: true, sameSite: 'Lax', maxAge: 60 * 60 * 24 * 30 });
  // land somewhere the new user is allowed to see
  const ref = c.req.header('referer');
  const path = ref ? new URL(ref).pathname : '/';
  const mod = MODULES.filter((m) => path === m.path || (m.path !== '/' && path.startsWith(m.path))).sort((a, b) => b.path.length - a.path.length)[0];
  return c.redirect(u && mod && can(u, mod.key) ? path : u && can(u, 'today') ? '/' : '/my-work', 303);
});

app.post('/ai/run', async (c) => {
  const r = await runEngines({ actorId: c.get('user').id });
  const { setFlash } = await import('./http.ts');
  setFlash(c, 'ok', `AI layer ran: ${r.followups.created} new follow-up decisions (${r.followups.autoSent} auto-sent, ${r.followups.queued} queued, ${r.followups.applied} applied), ${r.insights.created} new insights, ${r.outbox.sent} scheduled emails sent.`);
  const ref = c.req.header('referer');
  return c.redirect(ref ? new URL(ref).pathname + new URL(ref).search : '/', 303);
});

for (const register of [connections, today, tasks, orders, inventory, purchasing, inbox, customers, crm, growth, visitors, seo, cms, handbook, dataHealth, access, followups, analysis, outreach, insights, searchAi]) register(app);

app.notFound((c) => c.html('<p style="font-family:sans-serif;padding:2rem">Not found. <a href="/">Back to Today</a></p>', 404));
app.onError((err, c) => {
  console.error(err);
  return c.html(`<div style="font-family:sans-serif;padding:2rem"><h1>Something went wrong</h1><pre>${String(err?.message ?? err).replace(/</g, '&lt;')}</pre><a href="/">Back to Today</a></div>`, 500);
});

// keep the AI layer current: scheduled sends, follow-up dates passing, new insights
const every = Number(process.env.HQ_ENGINE_MINUTES ?? 15);
if (every > 0) setInterval(() => runEngines({ actorId: null }).catch((e) => console.error('engine', e)), every * 60_000).unref();

// pull new orders, stock, customers and email; then let the AI layer react to them
const syncEvery = Number(process.env.HQ_SYNC_MINUTES ?? 10);
async function syncThenThink() {
  if (!anyIntegration()) return;
  const r = await syncAll();
  for (const x of r) if (!x.ok) console.error(`sync ${x.source}: ${x.detail}`);
  await runEngines({ actorId: null });
}
if (syncEvery > 0) {
  setTimeout(() => syncThenThink().catch((e) => console.error('sync', e)), 2_000).unref();
  setInterval(() => syncThenThink().catch((e) => console.error('sync', e)), syncEvery * 60_000).unref();
}

const port = Number(process.env.PORT ?? 3000);
serve({ fetch: app.fetch, port }, () => console.log(`SpeedyDrone HQ → http://localhost:${port}  (db: ${DB_PATH})`));

export { app };
