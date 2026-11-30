/** @jsxImportSource hono/jsx */
// Growth Results — for a period: how many inquiries came in, how many became opportunities, how many
// were won, and how many of those wins have money we can actually see in the bank.
import type { FC } from 'hono/jsx';
import type { App, Ctx } from '../http.ts';
import { allowed } from '../http.ts';
import { Layout, Forbidden } from '../ui/layout.tsx';
import { Card, Kpi, Badge, Status, Person, Empty, Tabs, Bar } from '../ui/components.tsx';
import { all } from '../db/db.ts';
import { now, addDays, fmtDate, nowIso } from '../lib/time.ts';
import { money, pct, round2, truncate } from '../lib/format.ts';
import { orderMoney, type BankState } from '../domain/orders.ts';
import { source, problemSources } from '../domain/dataHealth.ts';

const AFTER_SALES = ['after_sales', 'warranty', 'price_match'];
type Cash = 'confirmed' | 'awaiting' | 'missing' | 'unpaid' | 'no_order';
const CASH_LABEL: Record<Cash, string> = { confirmed: 'Cash in bank', awaiting: 'Awaiting bank feed', missing: 'Money not found', unpaid: 'Not paid', no_order: 'No order linked' };
const CASH_TONE: Record<Cash, 'ok' | 'warn' | 'bad' | 'muted'> = { confirmed: 'ok', awaiting: 'warn', missing: 'bad', unpaid: 'bad', no_order: 'muted' };

function oppOrders(oppId: number) {
  return all<any>(`SELECT o.* FROM orders o WHERE o.opportunity_id = ? OR o.quote_id IN (SELECT id FROM quotes WHERE opportunity_id = ?)`, oppId, oppId);
}

function cashFor(oppId: number): { cash: Cash; net: number; orders: any[] } {
  const orders = oppOrders(oppId);
  if (!orders.length) return { cash: 'no_order', net: 0, orders };
  const ms = orders.map((o) => orderMoney(o.id));
  const net = round2(ms.reduce((s, m) => s + m.net, 0));
  const banks = ms.map((m) => m.bank);
  const cash: Cash = banks.includes('missing') ? 'missing' : ms.every((m) => m.paid === 0) ? 'unpaid' : banks.includes('awaiting_feed') ? 'awaiting' : banks.includes('matched') ? 'confirmed' : 'unpaid';
  return { cash, net, orders };
}

const FunnelRow: FC<{ label: string; n: number; max: number; hint: string; tone?: string; conv?: string }> = ({ label, n, max, hint, tone = 'var(--accent)', conv }) => (
  <div class="funnel-row">
    <div><strong>{label}</strong><div class="small muted">{hint}</div></div>
    <div><div class="funnel-bar" style={`width:${max ? Math.max(4, Math.round((n / max) * 100)) : 4}%;background:${tone}`}>{n}</div></div>
    <div class="num small muted">{conv ?? ''}</div>
  </div>
);

function growthPage(c: Ctx) {
  const user = c.get('user');
  const days = [7, 30, 90].includes(Number(c.req.query('days'))) ? Number(c.req.query('days')) : 30;
  const start = addDays(now(), -days).toISOString();
  const end = nowIso();

  const convs = all<any>(`SELECT cv.id, cv.topic, cv.assigned_to, c.source FROM conversations cv JOIN customers c ON c.id = cv.customer_id WHERE cv.created_at >= ? AND cv.created_at <= ?`, start, end);
  const inquiries = convs.filter((x) => !AFTER_SALES.includes(x.topic ?? ''));
  const opps = all<any>(`SELECT o.*, c.source AS cust_source FROM opportunities o JOIN customers c ON c.id = o.customer_id WHERE o.created_at >= ? AND o.created_at <= ?`, start, end);
  const won = all<any>(`SELECT o.*, c.name AS customer, c.source AS cust_source, u.name AS owner_name FROM opportunities o JOIN customers c ON c.id = o.customer_id LEFT JOIN users u ON u.id = o.owner_id WHERE o.stage = 'won' AND o.closed_at >= ? AND o.closed_at <= ? ORDER BY o.closed_at DESC`, start, end)
    .map((o) => ({ ...o, ...cashFor(o.id) }));
  const lost = all<any>(`SELECT lost_reason, COUNT(*) n, SUM(value) v FROM opportunities WHERE stage = 'lost' AND closed_at >= ? AND closed_at <= ? GROUP BY lost_reason ORDER BY n DESC`, start, end);
  const wonCash = won.filter((w) => w.cash === 'confirmed');

  // revenue view: every order placed in the period (most retail sales never had a sales conversation)
  const orders = all<any>(`SELECT o.id, o.total, o.channel, o.source_key FROM orders o WHERE o.placed_at >= ? AND o.placed_at <= ?`, start, end).map((o) => ({ ...o, m: orderMoney(o.id) }));
  const sum = (xs: any[], f: (x: any) => number) => round2(xs.reduce((s, x) => s + f(x), 0));
  const booked = sum(orders, (o) => o.total);
  const net = sum(orders, (o) => o.m.net);
  const byBank = (b: BankState) => sum(orders.filter((o) => o.m.bank === b), (o) => o.m.net);
  const confirmed = byBank('matched');
  const awaiting = byBank('awaiting_feed');
  const missing = byBank('missing');
  const refunded = sum(orders, (o) => o.m.refunded);

  // by source
  const sources = new Map<string, { inq: number; opps: number; won: number; wonValue: number; cash: number }>();
  const S = (k?: string | null) => {
    const key = k || 'Unknown';
    if (!sources.has(key)) sources.set(key, { inq: 0, opps: 0, won: 0, wonValue: 0, cash: 0 });
    return sources.get(key)!;
  };
  for (const x of inquiries) S(x.source).inq++;
  for (const o of opps) S(o.cust_source).opps++;
  for (const w of won) { const s = S(w.cust_source); s.won++; s.wonValue += w.value ?? 0; if (w.cash === 'confirmed') s.cash += w.net; }
  const sourceRows = [...sources.entries()].sort((a, b) => b[1].inq - a[1].inq || b[1].wonValue - a[1].wonValue);

  // by owner
  const owners = all<any>(`SELECT id, name, title FROM users WHERE role IN ('owner','manager','sales') AND active = 1 ORDER BY name`);
  const ownerRows = owners.map((u) => {
    const w = won.filter((x) => x.owner_id === u.id);
    return { u, inq: inquiries.filter((x) => x.assigned_to === u.id).length, opps: opps.filter((o) => o.owner_id === u.id).length, won: w.length, wonValue: sum(w, (x) => x.value ?? 0), cash: sum(w.filter((x) => x.cash === 'confirmed'), (x) => x.net) };
  }).filter((r) => r.inq || r.opps || r.won);
  const maxSrc = Math.max(1, ...sourceRows.map(([, v]) => v.inq));

  const bank = source('bank_feed');
  const stale = problemSources().filter((s) => s.key === 'bank_feed' || s.key === 'gmail_sales' || s.key === 'shopify_online' || s.key.startsWith('shopify_pos_'));
  const tabs = [7, 30, 90].map((d) => ({ key: String(d), label: `Last ${d} days`, href: `/growth?days=${d}` }));

  return (
    <Layout title="Growth Results" user={user} active="growth" flash={c.get('flash')}
      subtitle={`From inquiry to cash: what happened between ${fmtDate(start)} and today. Counts are events inside the period, not a cohort — an inquiry from last month can be won this week.`}>
      <Tabs tabs={tabs} active={String(days)} />
      {stale.length ? (
        <div class="callout warn">
          <strong>Read these numbers with the data freshness in mind</strong>
          {stale.map((s) => <div>{s.name}: {s.fresh.label}{s.key === 'bank_feed' ? ' — payments after that show as “awaiting bank feed”, not as missing.' : s.key.startsWith('shopify_pos') ? ' — sales from this store since then are not counted yet.' : ''}</div>)}
          <a href="/data-health">Data Health →</a>
        </div>
      ) : null}

      <div class="kpis">
        <Kpi label="Sales inquiries" value={inquiries.length} hint={`${convs.length - inquiries.length} after-sales conversations not counted`} />
        <Kpi label="New opportunities" value={opps.length} hint={pct(opps.length, inquiries.length) + ' of inquiries'} tone="info" />
        <Kpi label="Won" value={won.length} hint={money(sum(won, (w) => w.value ?? 0))} tone="ok" />
        <Kpi label="Won with cash in bank" value={wonCash.length} hint={`${money(sum(wonCash, (w) => w.net))} confirmed`} tone={wonCash.length < won.length ? 'warn' : 'ok'} />
      </div>

      <div class="split">
        <div style="min-width:0">
          <Card title="Funnel" sub="Each bar is a count in the period; percentages compare with the row above.">
            <div class="funnel">
              <FunnelRow label="Inquiries" n={inquiries.length} max={inquiries.length} hint="Emails, forms, calls, walk-ins about buying" />
              <FunnelRow label="Opportunities" n={opps.length} max={inquiries.length} hint="Deals opened" conv={pct(opps.length, inquiries.length)} tone="var(--info)" />
              <FunnelRow label="Won" n={won.length} max={inquiries.length} hint="Deals closed won" conv={pct(won.length, opps.length)} tone="var(--ok)" />
              <FunnelRow label="Won + cash in bank" n={wonCash.length} max={inquiries.length} hint="A matched bank line proves the money arrived" conv={pct(wonCash.length, won.length)} tone="#0f5132" />
            </div>
            <div class="legend" style="margin-top:12px">
              {(['confirmed', 'awaiting', 'missing', 'unpaid', 'no_order'] as Cash[]).map((k) => <span><span class={`dot ${CASH_TONE[k] === 'muted' ? '' : CASH_TONE[k]}`} />{CASH_LABEL[k]}: {won.filter((w) => w.cash === k).length}</span>)}
            </div>
          </Card>

          <Card title={`Won deals (${won.length})`} class="flush" sub="Is the money really in? Wins without a linked order or with money not found in the bank need a look.">
            {won.length ? (
              <div class="table-wrap">
                <table class="table">
                  <thead><tr><th>Deal</th><th>Owner</th><th class="num">Deal value</th><th>Order</th><th class="num">Net received</th><th>Cash</th></tr></thead>
                  <tbody>
                    {won.map((w) => (
                      <tr class={w.cash === 'missing' || w.cash === 'unpaid' ? 'row-bad' : w.cash !== 'confirmed' ? 'row-warn' : ''}>
                        <td style="min-width:220px"><a href={`/crm/opportunities/${w.id}`}>{truncate(w.title, 60)}</a><span class="sub">{w.customer} · won {fmtDate(w.closed_at)} · {w.cust_source ?? 'unknown source'}</span></td>
                        <td><Person name={w.owner_name} /></td>
                        <td class="num">{money(w.value)}</td>
                        <td class="small">{w.orders.length ? w.orders.map((o: any) => <div><a href={`/orders/${o.id}`}>{o.number}</a></div>) : <span class="muted">—</span>}</td>
                        <td class="num">{w.orders.length ? money(w.net) : '—'}</td>
                        <td><Badge tone={CASH_TONE[w.cash as Cash]}>{CASH_LABEL[w.cash as Cash]}</Badge></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : <Empty>No deals won in this period.</Empty>}
          </Card>

          <Card title="By source" class="flush" sub="Where the customer first came from (customer record source).">
            {sourceRows.length ? (
              <div class="table-wrap">
                <table class="table">
                  <thead><tr><th>Source</th><th>Inquiries</th><th class="num">Opportunities</th><th class="num">Won</th><th class="num">Won value</th><th class="num">Cash confirmed</th></tr></thead>
                  <tbody>
                    {sourceRows.map(([k, v]) => (
                      <tr>
                        <td><strong>{k}</strong></td>
                        <td style="min-width:160px"><div class="row" style="gap:8px;flex-wrap:nowrap"><span class="num" style="width:28px">{v.inq}</span><Bar value={v.inq} max={maxSrc} /></div></td>
                        <td class="num">{v.opps}</td>
                        <td class="num">{v.won}</td>
                        <td class="num">{money(v.wonValue)}</td>
                        <td class="num">{money(round2(v.cash))}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : <Empty />}
          </Card>
        </div>

        <div style="min-width:0">
          <Card title="Sales vs money in the bank" sub={`All ${orders.length} orders placed in the period (store, online and B2B).`}>
            <table class="table compact">
              <tbody>
                <tr><td>Booked (order totals)</td><td class="num"><strong>{money(booked)}</strong></td></tr>
                <tr><td class="muted">− Refunded</td><td class="num">{money(refunded)}</td></tr>
                <tr><td>Net received (payments − refunds)</td><td class="num"><strong>{money(net)}</strong></td></tr>
                <tr><td><span class="dot ok" />Confirmed in bank</td><td class="num">{money(confirmed)}</td></tr>
                <tr><td><span class="dot warn" />Awaiting bank feed</td><td class="num">{money(awaiting)}</td></tr>
                <tr><td><span class="dot bad" />Expected but not found</td><td class="num" style={missing ? 'color:var(--bad);font-weight:700' : ''}>{money(missing)}</td></tr>
              </tbody>
            </table>
            <div style="margin-top:8px"><Bar value={confirmed} max={net || 1} tone="ok" label="Share of net received confirmed in bank" /></div>
            <div class="small muted" style="margin-top:4px">{pct(confirmed, net)} of net received is confirmed by the bank. Bank feed: {bank?.fresh.label ?? 'unknown'}.</div>
            {missing ? <a href="/orders?filter=finance" class="small">See orders needing a finance check →</a> : null}
          </Card>

          <Card title="By owner" class="flush">
            {ownerRows.length ? (
              <div class="table-wrap"><table class="table compact">
                <thead><tr><th>Owner</th><th class="num">Inq.</th><th class="num">Opps</th><th class="num">Won</th><th class="num">Cash in bank</th></tr></thead>
                <tbody>
                  {ownerRows.map((r) => (
                    <tr><td>{r.u.name.split(' ')[0]}</td><td class="num">{r.inq}</td><td class="num">{r.opps}</td><td class="num">{r.won}<span class="sub">{money(r.wonValue)}</span></td><td class="num">{money(r.cash)}</td></tr>
                  ))}
                </tbody>
              </table></div>
            ) : <Empty />}
          </Card>

          <Card title="Why deals were lost">
            {lost.length ? (
              <ul class="list">
                {lost.map((l) => <li><div class="row between"><span>{l.lost_reason ?? 'No reason recorded'}</span><span class="num">{l.n} · {money(l.v)}</span></div></li>)}
              </ul>
            ) : <p class="muted small">No lost deals in this period.</p>}
          </Card>

          <Card title="Orders by channel">
            <ul class="list">
              {['store', 'online', 'b2b', 'phone'].map((ch) => {
                const xs = orders.filter((o) => o.channel === ch);
                return xs.length ? <li><div class="row between"><span>{ch === 'b2b' ? 'B2B' : ch[0].toUpperCase() + ch.slice(1)}</span><span class="num">{xs.length} · {money(sum(xs, (o) => o.total))}</span></div></li> : null;
              })}
            </ul>
          </Card>
        </div>
      </div>
    </Layout>
  );
}

export function register(app: App) {
  app.get('/growth', (c) => {
    if (!allowed(c, 'growth')) return c.html(<Forbidden user={c.get('user')} module="growth" />, 403);
    return c.html(growthPage(c));
  });
}

export { Status };
