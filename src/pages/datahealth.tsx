/** @jsxImportSource hono/jsx */
// Data Health — how fresh each feed is, so "no orders today" can be told apart from "orders not synced yet".
import type { App, Ctx } from '../http.ts';
import { allowed, act, setFlash, back } from '../http.ts';
import { Layout, Forbidden } from '../ui/layout.tsx';
import { Card, Kpi, Badge, Status, Empty, When } from '../ui/components.tsx';
import { all, get, update } from '../db/db.ts';
import { fmtDateTime, nowIso, rel } from '../lib/time.ts';
import { logActivity } from '../lib/activity.ts';
import { isManager } from '../lib/auth.ts';
import { listSources } from '../domain/dataHealth.ts';
import { channelsToday } from '../domain/orders.ts';

function deny(c: Ctx, msg = 'Only a manager can do that.') {
  setFlash(c, 'error', msg);
  return back(c);
}

function cadence(min: number) {
  if (min < 60) return `every ${min} min`;
  if (min < 1440) return `every ${Math.round(min / 60)} h`;
  if (min === 1440) return 'daily';
  if (min === 10080) return 'weekly';
  return `every ${Math.round(min / 1440)} days`;
}

const FRESH_LABEL: Record<string, string> = { fresh: 'Current', late: 'Late', stale: 'Stale', error: 'Failing' };

export function register(app: App) {
  app.get('/data-health', (c) => {
    const user = c.get('user');
    if (!allowed(c, 'data_health')) return c.html(<Forbidden user={user} module="data_health" />, 403);
    const sources = listSources();
    const counts = { fresh: 0, late: 0, stale: 0, error: 0 } as Record<string, number>;
    for (const s of sources) counts[s.fresh.state]++;
    const problems = sources.filter((s) => s.fresh.state !== 'fresh');
    const channels = channelsToday();
    const canFix = isManager(user) || allowed(c, 'data_health', 'manage');

    const latest = (sql: string, ...p: unknown[]) => get<{ v: string | null; n: number }>(sql, ...p) ?? { v: null, n: 0 };
    const areas: Array<{ area: string; feed: string; row: { v: string | null; n: number }; note?: string }> = [
      { area: 'Online orders', feed: 'shopify_online', row: latest(`SELECT MAX(placed_at) v, COUNT(*) n FROM orders WHERE source_key = 'shopify_online'`) },
      { area: 'Toronto store sales', feed: 'shopify_pos_tor', row: latest(`SELECT MAX(placed_at) v, COUNT(*) n FROM orders WHERE source_key = 'shopify_pos_tor'`) },
      { area: 'Vancouver store sales', feed: 'shopify_pos_van', row: latest(`SELECT MAX(placed_at) v, COUNT(*) n FROM orders WHERE source_key = 'shopify_pos_van'`) },
      { area: 'Customer emails (inbound)', feed: 'gmail_sales', row: latest(`SELECT MAX(sent_at) v, COUNT(*) n FROM messages WHERE direction = 'in'`) },
      { area: 'Website sessions', feed: 'ga4', row: latest(`SELECT MAX(started_at) v, COUNT(*) n FROM web_sessions`) },
      { area: 'Search queries', feed: 'gsc', row: latest(`SELECT MAX(period_end) v, COUNT(*) n FROM search_queries WHERE source <> 'site_search'`), note: 'Google reports with a 2–3 day delay — normal.' },
      { area: 'Bank lines', feed: 'bank_feed', row: latest(`SELECT MAX(posted_at) v, COUNT(*) n FROM bank_transactions`) },
      { area: 'Supplier availability', feed: 'supplier_northern', row: latest(`SELECT MAX(checked_at) v, COUNT(*) n FROM supplier_stock`) },
      { area: 'AI answer checks', feed: 'ai_visibility', row: latest(`SELECT MAX(checked_at) v, COUNT(*) n FROM ai_visibility`) },
    ];
    const srcByKey = Object.fromEntries(sources.map((s) => [s.key, s]));

    return c.html(
      <Layout
        title="Data Health"
        user={user}
        active="data_health"
        flash={c.get('flash')}
        subtitle="Every number in HQ comes from a feed. Before trusting a zero, check that the feed behind it is current."
      >
        <div class="kpis">
          <Kpi label="Current" value={counts.fresh} tone="ok" hint={`of ${sources.length} feeds`} />
          <Kpi label="Late" value={counts.late} tone={counts.late ? 'warn' : 'neutral'} hint="Behind schedule, still usable" />
          <Kpi label="Stale" value={counts.stale} tone={counts.stale ? 'bad' : 'neutral'} hint="Too old to trust" />
          <Kpi label="Failing" value={counts.error} tone={counts.error ? 'bad' : 'neutral'} hint="Sync is erroring" />
        </div>

        <div class="callout info">
          <strong>“No orders today” or “orders not synced”?</strong>
          A count of zero only means “nothing happened” if the feed has synced recently. If the feed is late, stale or failing, the honest answer is “we don’t know yet”.
          Each feed has an expected cadence; HQ marks it <Badge tone="ok">Current</Badge> within 1.5× that cadence, <Badge tone="warn">Late</Badge> up to 3×, and <Badge tone="bad">Stale</Badge> beyond that.
        </div>

        <Card title="Today’s orders — can we trust the count?" class="flush">
          <table class="table">
            <thead><tr><th>Channel</th><th class="num">Orders shown</th><th>Verdict</th></tr></thead>
            <tbody>
              {channels.map((ch) => (
                <tr class={ch.trustworthy ? '' : 'row-warn'}>
                  <td><strong>{ch.label}</strong></td>
                  <td class="num">{ch.orders}</td>
                  <td>{ch.trustworthy ? <Badge tone="ok">Trustworthy</Badge> : <Badge tone="warn">Not current</Badge>} <span class="small">{ch.verdict}</span></td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>

        {problems.length ? (
          <Card title="What is affected right now">
            <ul class="list">
              {problems.map((p) => (
                <li>
                  <div class="item-title">{p.name} — {FRESH_LABEL[p.fresh.state]}</div>
                  <div class="small">{p.fresh.label}{p.last_error ? ` · Error: ${p.last_error}` : ''}</div>
                  <div class="small muted">Screens that may be incomplete: {p.feeds}</div>
                </li>
              ))}
            </ul>
          </Card>
        ) : null}

        <Card title="Feeds" class="flush">
          <div class="table-wrap">
            <table class="table">
              <thead><tr><th>Feed</th><th>Feeds into</th><th>Expected</th><th>Last attempt</th><th>Last good data</th><th>Status</th><th class="num">Records</th><th></th></tr></thead>
              <tbody>
                {sources.map((s) => (
                  <tr class={s.fresh.state === 'error' || s.fresh.state === 'stale' ? 'row-bad' : s.fresh.state === 'late' ? 'row-warn' : ''}>
                    <td><strong>{s.name}</strong><span class="sub">{s.system}</span></td>
                    <td class="small">{s.feeds}</td>
                    <td class="nowrap">{cadence(s.expected_every_minutes)}</td>
                    <td class="nowrap"><When d={s.last_sync_at} /></td>
                    <td class="nowrap"><When d={s.last_success_at} /><span class="sub">{fmtDateTime(s.last_success_at)}</span></td>
                    <td><Status s={s.fresh.state} label={FRESH_LABEL[s.fresh.state]} />{s.last_error ? <span class="sub" style="color:var(--bad)">{s.last_error}</span> : null}</td>
                    <td class="num">{s.records_last_sync ?? '—'}</td>
                    <td class="nowrap">
                      {canFix && s.fresh.state !== 'fresh' ? (
                        <form method="post" action={`/data-health/${s.id}/mark-ok`} class="inline" onsubmit="return confirm('Demo only: mark this feed as synced just now?')">
                          <button class="btn small" title="In production this button would trigger a re-sync">Mark sync OK (demo)</button>
                        </form>
                      ) : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>

        <Card title="Newest record HQ holds, by area" class="flush" sub="If the newest record is much older than the feed's last good sync, the source itself may have gone quiet.">
          <table class="table">
            <thead><tr><th>Area</th><th>Newest record</th><th class="num">Rows</th><th>Feed status</th></tr></thead>
            <tbody>
              {areas.map((a) => {
                const s = srcByKey[a.feed];
                return (
                  <tr>
                    <td><strong>{a.area}</strong>{a.note ? <span class="sub">{a.note}</span> : null}</td>
                    <td class="nowrap">{a.row.v ? <>{rel(a.row.v)}<span class="sub">{fmtDateTime(a.row.v)}</span></> : <span class="muted">None</span>}</td>
                    <td class="num">{a.row.n.toLocaleString()}</td>
                    <td>{s ? <Status s={s.fresh.state} label={FRESH_LABEL[s.fresh.state]} /> : <span class="muted">—</span>}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </Card>
        {!sources.length ? <Empty>No feeds configured.</Empty> : null}
      </Layout>,
    );
  });

  app.post('/data-health/:id/mark-ok', (c) => {
    const user = c.get('user');
    if (!(isManager(user) || allowed(c, 'data_health', 'manage'))) return deny(c);
    const id = Number(c.req.param('id'));
    return act(c, () => {
      const s = get<any>(`SELECT * FROM data_sources WHERE id = ?`, id);
      if (!s) throw new Error('Feed not found.');
      update('data_sources', id, { last_status: 'ok', last_error: null, last_sync_at: nowIso(), last_success_at: nowIso(), last_record_at: nowIso() });
      logActivity({ userId: user.id, entityType: 'data_source', entityId: id, action: 'marked_ok', detail: `${s.name} marked as synced (demo)` });
      return `${s.name} marked as synced. In production this would re-run the sync and back-fill missing records.`;
    }, '/data-health');
  });
}

export { all };
