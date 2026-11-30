/** @jsxImportSource hono/jsx */
// Customer Analysis: verified customer journeys (discover → inquire → quote → purchase → after-sales),
// which first touches lead to revenue, and who is worth contacting next — with the reason.
import type { App } from '../http.ts';
import { allowed } from '../http.ts';
import { Layout, Forbidden } from '../ui/layout.tsx';
import { Card, Kpi, Badge, Empty, Bar, Person } from '../ui/components.tsx';
import { journey, STAGE_LABEL, type Stage } from '../ai/journey.ts';
import { SEGMENTS, candidates } from '../ai/outreach.ts';
import { all, get } from '../db/db.ts';
import { fmtDate } from '../lib/time.ts';
import { money, moneyShort, pct, titleCase } from '../lib/format.ts';

const STAGES: Stage[] = ['discover', 'inquire', 'quote', 'purchase', 'after_sales'];

export function register(app: App) {
  app.get('/ai/customers', (c) => {
    const user = c.get('user');
    if (!allowed(c, 'analysis')) return c.html(<Forbidden user={user} module="analysis" />, 403);
    const focus = Number(c.req.query('c') ?? 0);

    // customers with a multi-step, verifiable journey
    const ids = all<{ id: number }>(`SELECT DISTINCT c.id FROM customers c WHERE EXISTS (SELECT 1 FROM conversations cv WHERE cv.customer_id = c.id) AND (EXISTS (SELECT 1 FROM orders o WHERE o.customer_id = c.id) OR EXISTS (SELECT 1 FROM quotes q WHERE q.customer_id = c.id AND q.sent_at IS NOT NULL) OR EXISTS (SELECT 1 FROM web_sessions s WHERE s.customer_id = c.id))`).map((r) => r.id);
    const journeys = ids.map((id) => {
      const steps = journey(id);
      const stages = new Set(steps.map((s) => s.stage));
      const cust = get<any>(`SELECT c.id, c.name, c.segment, c.source, u.name AS owner FROM customers c LEFT JOIN users u ON u.id = c.owner_id WHERE c.id = ?`, id);
      return { cust, steps, stages, web: steps.some((s) => s.stage === 'discover') };
    }).filter((j) => j.stages.size >= 3).sort((a, b) => Number(b.web) - Number(a.web) || b.stages.size - a.stages.size || b.steps.length - a.steps.length);
    const focused = journeys.find((j) => j.cust.id === focus) ?? journeys[0];

    // source → outcome, using the customer's recorded first source
    const bySource = all<any>(`SELECT COALESCE(c.source, 'Unknown') AS source, COUNT(*) AS customers,
        SUM((SELECT COUNT(*) FROM conversations cv WHERE cv.customer_id = c.id)) AS inquiries,
        SUM((SELECT COUNT(*) FROM orders o WHERE o.customer_id = c.id)) AS orders,
        SUM((SELECT COALESCE(SUM(o.total), 0) FROM orders o WHERE o.customer_id = c.id)) AS revenue
      FROM customers c GROUP BY 1 ORDER BY revenue DESC`);
    const maxRev = Math.max(1, ...bySource.map((s) => s.revenue));

    // segment value (net of refunds)
    const segs = all<any>(`SELECT COALESCE(c.segment, 'unknown') AS segment, COUNT(DISTINCT c.id) AS customers,
        COALESCE((SELECT SUM(o.total) FROM orders o JOIN customers c2 ON c2.id = o.customer_id WHERE COALESCE(c2.segment,'unknown') = COALESCE(c.segment,'unknown')), 0) AS booked,
        COALESCE((SELECT SUM(r.amount) FROM refunds r JOIN orders o ON o.id = r.order_id JOIN customers c2 ON c2.id = o.customer_id WHERE r.status = 'processed' AND COALESCE(c2.segment,'unknown') = COALESCE(c.segment,'unknown')), 0) AS refunded,
        (SELECT COALESCE(SUM(op.value),0) FROM opportunities op JOIN customers c2 ON c2.id = op.customer_id WHERE op.stage NOT IN ('won','lost') AND COALESCE(c2.segment,'unknown') = COALESCE(c.segment,'unknown')) AS pipeline
      FROM customers c GROUP BY 1 ORDER BY booked DESC`);

    const top = all<any>(`SELECT c.id, c.name, c.segment, COUNT(o.id) AS orders, SUM(o.total) AS spend, MAX(o.placed_at) AS last_order FROM customers c JOIN orders o ON o.customer_id = c.id GROUP BY c.id ORDER BY spend DESC LIMIT 8`);
    const recs = SEGMENTS.map((s) => ({ s, cs: candidates(s.key).filter((x) => !x.excluded) }));
    const verifiedSessions = get<{ n: number }>(`SELECT COUNT(*) n FROM web_sessions WHERE customer_id IS NOT NULL`)!.n;
    const allSessions = get<{ n: number }>(`SELECT COUNT(*) n FROM web_sessions`)!.n;

    return c.html(
      <Layout title="Customer Analysis" user={user} active="analysis" flash={c.get('flash')}
        subtitle="How customers find us, ask, get quoted, buy and come back — joined only where the records prove the link (same session, same email, a quote referenced on an order). Then: who is worth contacting next, and why.">
        <div class="kpis">
          <Kpi label="Customers with a traceable journey" value={journeys.length} hint="3+ linked stages" tone="info" />
          <Kpi label="Website visits linked to a person" value={verifiedSessions} hint={`of ${allSessions.toLocaleString()} sessions — the rest stay anonymous`} />
          <Kpi label="Worth contacting now" value={recs.reduce((s, r) => s + r.cs.length, 0)} tone="ok" hint="Across the outreach segments" href="/ai/outreach" />
          <Kpi label="Open pipeline" value={moneyShort(segs.reduce((s, x) => s + x.pipeline, 0))} hint="Opportunities not yet won or lost" />
        </div>
        <div class="split">
          <div>
            {focused ? (
              <Card title={<>Journey: <a href={`/customers/${focused.cust.id}`}>{focused.cust.name}</a></>} sub={`${titleCase(focused.cust.segment)} · first source: ${focused.cust.source ?? 'unknown'} · owner ${focused.cust.owner ?? '—'}`} class="ai">
                <div class="row" style="margin-bottom:12px">{STAGES.map((st) => <Badge tone={focused.stages.has(st) ? 'ok' : 'muted'}>{STAGE_LABEL[st]}</Badge>)}</div>
                <ul class="timeline">
                  {focused.steps.map((s) => (
                    <li class={s.stage === 'purchase' ? '' : s.stage === 'discover' ? 'out' : s.stage === 'after_sales' ? 'note' : 'ai'}>
                      <div><Badge>{STAGE_LABEL[s.stage]}</Badge> {s.href ? <a href={s.href}><strong>{s.title}</strong></a> : <strong>{s.title}</strong>} <span class="when">· {fmtDate(s.at)}</span></div>
                      <div class="small">{s.detail}</div>
                      <div class="small muted">Linked by: {s.link}{s.strength === 'inferred' ? ' (inferred)' : ''}</div>
                    </li>
                  ))}
                </ul>
              </Card>
            ) : <Card title="Journeys"><Empty>No multi-step journeys yet.</Empty></Card>}

            <Card title="Who to contact next" sub="From Outreach — each person has a reason drawn from their records." class="flush">
              {recs.map(({ s, cs }) => (
                <div style="padding:0 18px">
                  <div class="row between"><div class="section-title">{s.name} ({cs.length})</div><a class="small" href={`/ai/outreach/segments/${s.key}`}>Open segment →</a></div>
                  {cs.length ? (
                    <ul class="list">
                      {cs.slice(0, 3).map((x) => <li><a href={`/customers/${x.customerId}`}><strong>{x.name}</strong></a> — {x.reason}<div class="muted small">{x.talkingPoints[0]}</div></li>)}
                    </ul>
                  ) : <p class="muted small">Nobody right now.</p>}
                </div>
              ))}
            </Card>

            <Card title="First source → outcome" sub="Customer’s recorded first source. Revenue is booked order value." class="flush">
              <table class="table">
                <thead><tr><th>Source</th><th class="num">Customers</th><th class="num">Inquiries</th><th class="num">Orders</th><th>Revenue</th></tr></thead>
                <tbody>
                  {bySource.map((s) => (
                    <tr><td>{s.source}</td><td class="num">{s.customers}</td><td class="num">{s.inquiries}</td><td class="num">{s.orders}</td><td><div class="row" style="flex-wrap:nowrap"><Bar value={s.revenue} max={maxRev} /><span class="num" style="min-width:90px">{moneyShort(s.revenue)}</span></div></td></tr>
                  ))}
                </tbody>
              </table>
            </Card>
          </div>
          <div>
            <Card title={`Traceable journeys (${journeys.length})`}>
              <ul class="list">
                {journeys.slice(0, 14).map((j) => (
                  <li>
                    <a href={`/ai/customers?c=${j.cust.id}`} class="item-title">{j.cust.name}</a>{j.web ? <> <Badge tone="ai">web-verified</Badge></> : null}
                    <div class="row" style="gap:4px;margin-top:4px">{STAGES.map((st) => <span class={`dot ${j.stages.has(st) ? 'ok' : ''}`} title={STAGE_LABEL[st]} />)}<span class="muted small">{j.steps.length} steps</span></div>
                  </li>
                ))}
              </ul>
            </Card>
            <Card title="Value by segment" class="flush">
              <table class="table compact">
                <thead><tr><th>Segment</th><th class="num">Customers</th><th class="num">Net spend</th><th class="num">Pipeline</th></tr></thead>
                <tbody>{segs.map((s) => <tr><td>{titleCase(s.segment)}</td><td class="num">{s.customers}</td><td class="num">{moneyShort(s.booked - s.refunded)}</td><td class="num">{moneyShort(s.pipeline)}</td></tr>)}</tbody>
              </table>
            </Card>
            <Card title="Top customers" class="flush">
              <table class="table compact">
                <tbody>{top.map((t) => <tr><td><a href={`/customers/${t.id}`}>{t.name}</a><span class="sub">{titleCase(t.segment)} · last order {fmtDate(t.last_order)}</span></td><td class="num">{money(t.spend)}<span class="sub">{t.orders} orders</span></td></tr>)}</tbody>
              </table>
            </Card>
          </div>
        </div>
      </Layout>,
    );
  });
}

export { pct, Person };
