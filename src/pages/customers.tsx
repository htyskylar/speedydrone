/** @jsxImportSource hono/jsx */
// Customer 360 — what a customer bought, what they asked, how they found us (only provable links),
// and whether we are allowed to contact them.
import type { FC } from 'hono/jsx';
import type { App, Ctx } from '../http.ts';
import { allowed, act, formData, num } from '../http.ts';
import { Layout, Forbidden } from '../ui/layout.tsx';
import { Card, Kpi, Badge, Status, Due, When, Person, Empty, UserSelect } from '../ui/components.tsx';
import { NewTaskForm } from '../ui/taskform.tsx';
import { all, get, update } from '../db/db.ts';
import { listUsers, getUser } from '../lib/auth.ts';
import { logActivity, activityForCustomer } from '../lib/activity.ts';
import { fmtDate, fmtDateTime, rel } from '../lib/time.ts';
import { money, truncate, titleCase, round2 } from '../lib/format.ts';
import { orderMoney } from '../domain/orders.ts';
import { journey, journeySummary, STAGE_LABEL, type Stage } from '../ai/journey.ts';
import { meaningful } from '../ai/followups.ts';
import { STATUS_LABEL } from '../domain/tasks.ts';

const CONSENT_TONE: Record<string, 'ok' | 'warn' | 'bad'> = { granted: 'ok', transactional_only: 'warn', unknown: 'warn', revoked: 'bad' };
const CONSENT_LABEL: Record<string, string> = { granted: 'Marketing OK', transactional_only: 'Transactional only', unknown: 'Unknown', revoked: 'Unsubscribed' };
const STAGE_TONE: Record<Stage, 'info' | 'neutral' | 'warn' | 'ok' | 'ai'> = { discover: 'neutral', inquire: 'info', quote: 'warn', purchase: 'ok', after_sales: 'ai' };

/** Plain-language summary of what each kind of contact is allowed — mirrors the rules in ai/outbox.ts and ai/outreach.ts. */
function contactRules(c: any): Array<{ what: string; ok: boolean; why: string }> {
  const dnc = !!c.do_not_contact;
  const noEmail = !c.email;
  const openRefund = get<{ n: number }>(`SELECT COUNT(*) n FROM refunds r JOIN orders o ON o.id = r.order_id WHERE o.customer_id = ? AND r.status IN ('requested','verified')`, c.id)!.n > 0;
  const blockAll = dnc ? 'Do-not-contact is set' : noEmail ? 'No email address' : null;
  return [
    { what: 'Reply to their own messages', ok: !blockAll, why: blockAll ?? 'Always allowed — they wrote to us' },
    { what: 'Sales follow-ups by a person', ok: !blockAll && c.email_consent !== 'revoked', why: blockAll ?? (c.email_consent === 'revoked' ? 'They unsubscribed' : 'Allowed on an open inquiry/quote') },
    { what: 'Automated Autopilot emails', ok: !blockAll && !['revoked', 'unknown'].includes(c.email_consent) && !openRefund, why: blockAll ?? (c.email_consent === 'revoked' ? 'They unsubscribed' : c.email_consent === 'unknown' ? 'No recorded consent basis' : openRefund ? 'Open refund/complaint' : 'Allowed within Autopilot rules') },
    { what: 'Marketing outreach', ok: !blockAll && c.email_consent === 'granted', why: blockAll ?? (c.email_consent === 'granted' ? `Opted in${c.consent_source ? ` (${c.consent_source})` : ''}` : 'Needs an explicit marketing opt-in') },
  ];
}

// ───────────────────────── list

function customersPage(c: Ctx) {
  const user = c.get('user');
  const q = c.req.query('q') ?? '';
  const segment = c.req.query('segment') ?? '';
  const owner = c.req.query('owner') ?? '';
  const consent = c.req.query('consent') ?? '';
  const view = c.req.query('view') ?? '';
  const w: string[] = [];
  const p: unknown[] = [];
  if (q) { w.push('(c.name LIKE ? OR c.email LIKE ? OR c.company LIKE ? OR c.phone LIKE ?)'); p.push(...Array(4).fill(`%${q}%`)); }
  if (segment) { w.push('c.segment = ?'); p.push(segment); }
  if (owner === 'none') w.push('c.owner_id IS NULL');
  else if (owner) { w.push('c.owner_id = ?'); p.push(Number(owner)); }
  if (consent === 'dnc') w.push('c.do_not_contact = 1');
  else if (consent) { w.push('c.email_consent = ?'); p.push(consent); }
  if (view === 'waiting') w.push(`EXISTS (SELECT 1 FROM conversations cv WHERE cv.customer_id = c.id AND cv.status = 'open' AND cv.waiting_on = 'us')`);
  if (view === 'quoted') w.push(`EXISTS (SELECT 1 FROM quotes qq WHERE qq.customer_id = c.id AND qq.status = 'sent')`);
  const rows = all<any>(
    `SELECT c.*, u.name AS owner_name,
       (SELECT COUNT(*) FROM orders o WHERE o.customer_id = c.id) AS orders_n,
       (SELECT COALESCE(SUM(pm.amount),0) FROM payments pm JOIN orders o ON o.id = pm.order_id WHERE o.customer_id = c.id AND pm.status = 'captured')
         - (SELECT COALESCE(SUM(r.amount),0) FROM refunds r JOIN orders o ON o.id = r.order_id WHERE o.customer_id = c.id AND r.status = 'processed') AS net,
       (SELECT MAX(t) FROM (SELECT MAX(placed_at) t FROM orders WHERE customer_id = c.id UNION ALL SELECT MAX(COALESCE(last_inbound_at, created_at)) FROM conversations WHERE customer_id = c.id)) AS last_activity,
       (SELECT COUNT(*) FROM conversations cv WHERE cv.customer_id = c.id AND cv.status = 'open' AND cv.waiting_on = 'us') AS waiting,
       (SELECT COUNT(*) FROM quotes qq WHERE qq.customer_id = c.id AND qq.status = 'sent') AS open_quotes
     FROM customers c LEFT JOIN users u ON u.id = c.owner_id
     ${w.length ? 'WHERE ' + w.join(' AND ') : ''}
     ORDER BY last_activity IS NULL, last_activity DESC LIMIT 300`,
    ...p,
  );
  const users = listUsers().filter((u) => ['owner', 'manager', 'sales'].includes(u.role));
  const totals = get<any>(`SELECT COUNT(*) n, SUM(email_consent = 'granted' AND do_not_contact = 0) mkt, SUM(do_not_contact) dnc, SUM(owner_id IS NULL) unowned FROM customers`);
  const waitingCust = get<{ n: number }>(`SELECT COUNT(DISTINCT customer_id) n FROM conversations WHERE status = 'open' AND waiting_on = 'us'`)!.n;

  return (
    <Layout title="Customer 360" user={user} active="customers" flash={c.get('flash')}
      subtitle="Find a customer and see everything: what they bought, what they asked, how they found us, and whether we may contact them.">
      <div class="kpis">
        <Kpi label="Customers" value={totals.n} hint={`${totals.unowned} without an account owner`} />
        <Kpi label="Waiting on us" value={waitingCust} tone={waitingCust ? 'warn' : 'ok'} hint="Customers with an unanswered message" href="/customers?view=waiting" />
        <Kpi label="Marketing allowed" value={totals.mkt} hint="Explicit opt-in, not do-not-contact" href="/customers?consent=granted" />
        <Kpi label="Do not contact" value={totals.dnc} tone={totals.dnc ? 'warn' : 'neutral'} href="/customers?consent=dnc" />
      </div>
      <form class="filters" method="get" action="/customers">
        <input type="search" name="q" value={q} placeholder="Name, email, company or phone" style="min-width:260px" />
        <select name="segment">
          <option value="">All segments</option>
          {['consumer', 'prosumer', 'enterprise', 'agriculture', 'public_safety'].map((s) => <option value={s} selected={segment === s}>{titleCase(s)}</option>)}
        </select>
        <select name="owner">
          <option value="">Any owner</option>
          <option value="none" selected={owner === 'none'}>No owner</option>
          {users.map((u) => <option value={u.id} selected={owner === String(u.id)}>{u.name}</option>)}
        </select>
        <select name="consent">
          <option value="">Any contact status</option>
          {Object.entries(CONSENT_LABEL).map(([k, l]) => <option value={k} selected={consent === k}>{l}</option>)}
          <option value="dnc" selected={consent === 'dnc'}>Do not contact</option>
        </select>
        <select name="view">
          <option value="">Everyone</option>
          <option value="waiting" selected={view === 'waiting'}>Waiting on us</option>
          <option value="quoted" selected={view === 'quoted'}>Has an open quote</option>
        </select>
        <button class="btn">Filter</button>
        {q || segment || owner || consent || view ? <a class="small" href="/customers">Clear</a> : null}
      </form>
      <Card class="flush">
        {rows.length ? (
          <div class="table-wrap">
            <table class="table">
              <thead><tr><th>Customer</th><th>Segment</th><th>Owner</th><th>Contact</th><th class="num">Orders</th><th class="num">Lifetime (net)</th><th>Open items</th><th>Last activity</th></tr></thead>
              <tbody>
                {rows.map((r) => (
                  <tr class={r.waiting ? 'row-warn' : ''}>
                    <td><a href={`/customers/${r.id}`}><strong>{r.name}</strong></a><span class="sub">{[r.company, r.city].filter(Boolean).join(' · ') || r.email}</span></td>
                    <td class="small">{titleCase(r.segment)}<span class="sub">{r.source ?? ''}</span></td>
                    <td><Person name={r.owner_name} empty="No owner" /></td>
                    <td>
                      <Badge tone={CONSENT_TONE[r.email_consent] ?? 'warn'}>{CONSENT_LABEL[r.email_consent] ?? r.email_consent}</Badge>
                      {r.do_not_contact ? <> <Badge tone="bad">Do not contact</Badge></> : null}
                    </td>
                    <td class="num">{r.orders_n}</td>
                    <td class="num">{money(round2(r.net))}</td>
                    <td class="small">
                      {r.waiting ? <div style="color:var(--bad);font-weight:600">{r.waiting} waiting on us</div> : null}
                      {r.open_quotes ? <div>{r.open_quotes} open quote{r.open_quotes > 1 ? 's' : ''}</div> : null}
                      {!r.waiting && !r.open_quotes ? <span class="muted">—</span> : null}
                    </td>
                    <td class="small"><When d={r.last_activity} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : <Empty>No customers match.</Empty>}
      </Card>
    </Layout>
  );
}

// ───────────────────────── detail

const JourneyList: FC<{ customerId: number }> = ({ customerId }) => {
  const steps = journey(customerId);
  if (!steps.length) return <Empty>No linked activity yet.</Empty>;
  return (
    <ul class="timeline">
      {steps.map((s) => (
        <li class={s.stage === 'after_sales' ? 'ai' : s.stage === 'quote' ? 'note' : s.stage === 'purchase' ? '' : 'out'}>
          <div class="row" style="gap:6px">
            <Badge tone={STAGE_TONE[s.stage]}>{STAGE_LABEL[s.stage]}</Badge>
            {s.href ? <a href={s.href}><strong>{s.title}</strong></a> : <strong>{s.title}</strong>}
          </div>
          <div class="small" style="overflow-wrap:anywhere">{truncate(s.detail, 220)}</div>
          <div class="small muted">How we know: {s.link} {s.strength === 'inferred' ? <Badge tone="warn">inferred</Badge> : <Badge tone="ok">verified</Badge>}</div>
          <div class="when">{fmtDateTime(s.at)}</div>
        </li>
      ))}
    </ul>
  );
};

function customerPage(c: Ctx, id: number) {
  const user = c.get('user');
  const cust = get<any>(`SELECT c.*, u.name AS owner_name FROM customers c LEFT JOIN users u ON u.id = c.owner_id WHERE c.id = ?`, id);
  if (!cust) return null;
  const orders = all<any>(`SELECT o.*, l.code AS loc, (SELECT GROUP_CONCAT(s.name, ', ') FROM order_lines ol JOIN skus s ON s.id = ol.sku_id WHERE ol.order_id = o.id) AS items FROM orders o LEFT JOIN locations l ON l.id = o.location_id WHERE o.customer_id = ? ORDER BY o.placed_at DESC`, id)
    .map((o) => ({ ...o, m: orderMoney(o.id) }));
  const convs = all<any>(`SELECT cv.*, u.name AS owner_name FROM conversations cv LEFT JOIN users u ON u.id = cv.assigned_to WHERE cv.customer_id = ? ORDER BY COALESCE(cv.last_inbound_at, cv.created_at) DESC`, id);
  const asked = all<any>(`SELECT m.body, m.sent_at, m.conversation_id, cv.subject FROM messages m JOIN conversations cv ON cv.id = m.conversation_id WHERE cv.customer_id = ? AND m.direction = 'in' AND m.status = 'sent' ORDER BY m.sent_at DESC LIMIT 12`, id);
  const forms = all<any>(`SELECT * FROM form_submissions WHERE customer_id = ? ORDER BY submitted_at DESC`, id);
  const quotes = all<any>(`SELECT q.*, (SELECT GROUP_CONCAT(ql.qty || '× ' || ql.description, '; ') FROM quote_lines ql WHERE ql.quote_id = q.id) AS items, (SELECT o.number FROM orders o WHERE o.quote_id = q.id LIMIT 1) AS order_number FROM quotes q WHERE q.customer_id = ? ORDER BY q.created_at DESC`, id);
  const opps = all<any>(`SELECT o.*, u.name AS owner_name FROM opportunities o LEFT JOIN users u ON u.id = o.owner_id WHERE o.customer_id = ? ORDER BY o.created_at DESC`, id);
  const tasks = all<any>(
    `SELECT t.*, u.name AS owner_name FROM tasks t LEFT JOIN users u ON u.id = t.owner_id WHERE
       (t.entity_type = 'customer' AND t.entity_id = ?)
       OR (t.entity_type = 'conversation' AND t.entity_id IN (SELECT id FROM conversations WHERE customer_id = ?))
       OR (t.entity_type = 'order' AND t.entity_id IN (SELECT id FROM orders WHERE customer_id = ?))
       OR (t.entity_type = 'quote' AND t.entity_id IN (SELECT id FROM quotes WHERE customer_id = ?))
       OR (t.entity_type = 'opportunity' AND t.entity_id IN (SELECT id FROM opportunities WHERE customer_id = ?))
     ORDER BY CASE WHEN t.status IN ('done','cancelled') THEN 1 ELSE 0 END, t.due_at`,
    id, id, id, id, id,
  );
  const outreach = all<any>(`SELECT m.*, l.name AS list_name, l.id AS list_id, u.name AS assignee FROM outreach_members m JOIN outreach_lists l ON l.id = m.list_id LEFT JOIN users u ON u.id = m.assigned_to WHERE m.customer_id = ?`, id);
  const activity = activityForCustomer(id, 40);
  const lifetime = round2(orders.reduce((s, o) => s + o.m.net, 0));
  const refunded = round2(orders.reduce((s, o) => s + o.m.refunded, 0));
  const booked = round2(orders.reduce((s, o) => s + o.total, 0));
  const openQuotes = quotes.filter((q) => q.status === 'sent');
  const waiting = convs.filter((cv) => cv.status === 'open' && cv.waiting_on === 'us');
  const canEdit = allowed(c, 'customers', 'edit');
  const users = listUsers().filter((u) => ['owner', 'manager', 'sales'].includes(u.role));
  const rules = contactRules(cust);

  return (
    <Layout title={cust.name} user={user} active="customers" flash={c.get('flash')}
      subtitle={<>{[cust.company, cust.city, titleCase(cust.segment)].filter(Boolean).join(' · ')} · customer since {fmtDate(cust.created_at)} · <a href="/customers">← Customers</a></>}
      actions={<>
        <Badge tone={CONSENT_TONE[cust.email_consent] ?? 'warn'}>{CONSENT_LABEL[cust.email_consent] ?? cust.email_consent}</Badge>
        {cust.do_not_contact ? <Badge tone="bad">Do not contact</Badge> : null}
      </>}>
      <div class="kpis">
        <Kpi label="Lifetime spend (net)" value={money(lifetime)} hint={refunded ? `${money(booked)} ordered − ${money(refunded)} refunded` : `${orders.length} order${orders.length === 1 ? '' : 's'}`} tone={lifetime > 0 ? 'ok' : 'neutral'} />
        <Kpi label="Orders" value={orders.length} hint={orders[0] ? `Last ${fmtDate(orders[0].placed_at)}` : 'None yet'} />
        <Kpi label="Open quotes" value={openQuotes.length} hint={openQuotes.length ? money(openQuotes.reduce((s, q) => s + q.total, 0)) : '—'} tone={openQuotes.length ? 'info' : 'neutral'} />
        <Kpi label="Waiting on us" value={waiting.length} tone={waiting.length ? 'bad' : 'ok'} hint={waiting[0] ? `Since ${rel(waiting[0].last_inbound_at ?? waiting[0].created_at)}` : 'Nothing unanswered'} href={waiting[0] ? `/inbox/${waiting[0].id}` : undefined} />
      </div>

      {waiting.map((cv) => (
        <div class="callout bad"><strong>{cust.name} is waiting on us</strong><a href={`/inbox/${cv.id}`}>“{cv.subject}”</a> — customer wrote {rel(cv.last_inbound_at ?? cv.created_at)}; owner: {cv.owner_name ?? 'nobody'}.</div>
      ))}

      <div class="split">
        <div style="min-width:0">
          <Card title="Journey" sub={`Built only from links we can prove. ${journeySummary(id)}`}>
            <JourneyList customerId={id} />
          </Card>

          <Card title={`What they asked (${asked.length + forms.filter((f) => !f.conversation_id).length})`} sub="Their own words, newest first.">
            {asked.length ? (
              <ul class="list">
                {asked.map((m) => (
                  <li>
                    <div>“{truncate(meaningful(m.body), 260)}”</div>
                    <div class="item-meta"><a href={`/inbox/${m.conversation_id}`}>{m.subject}</a><span>{fmtDateTime(m.sent_at)}</span></div>
                  </li>
                ))}
              </ul>
            ) : <p class="muted small">No emails from this customer.</p>}
            {forms.filter((f) => !f.conversation_id).map((f) => <div class="small">Form “{f.form}” on {f.path}: “{f.message}” ({fmtDate(f.submitted_at)})</div>)}
          </Card>

          <Card title={`Purchases (${orders.length})`} class="flush">
            {orders.length ? (
              <div class="table-wrap">
                <table class="table">
                  <thead><tr><th>Order</th><th>Items</th><th class="num">Total</th><th class="num">Refunded</th><th class="num">Net received</th><th>Bank</th><th>Fulfilment</th></tr></thead>
                  <tbody>
                    {orders.map((o) => (
                      <tr class={o.m.flags.length ? 'row-warn' : ''}>
                        <td><a href={`/orders/${o.id}`}><strong>{o.number}</strong></a><span class="sub">{fmtDate(o.placed_at)} · {o.channel}{o.loc ? ` (${o.loc})` : ''}</span></td>
                        <td class="small" style="max-width:280px">{truncate(o.items, 120)}</td>
                        <td class="num">{money(o.total)}</td>
                        <td class="num">{o.m.refunded ? money(o.m.refunded) : <span class="muted">—</span>}{o.m.refundPending ? <span class="sub" style="color:var(--warn)">{money(o.m.refundPending)} pending</span> : null}</td>
                        <td class="num"><strong>{money(o.m.net)}</strong></td>
                        <td>{o.m.bank === 'n/a' ? <span class="muted small">—</span> : <Status s={o.m.bank} label={o.m.bank === 'awaiting_feed' ? 'Awaiting bank feed' : undefined} />}</td>
                        <td><Status s={o.fulfillment_status} /></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : <Empty>No purchases yet.</Empty>}
          </Card>

          <div class="split-even">
            <Card title={`Quotes (${quotes.length})`}>
              {quotes.length ? (
                <ul class="list">
                  {quotes.map((q) => (
                    <li>
                      <div class="row between"><a href={`/inbox/quotes/${q.id}`}><strong>{q.number}</strong></a><span><Status s={q.status} /> <span class="num small">{money(q.total)}</span></span></div>
                      <div class="small muted">{truncate(q.items, 100)}</div>
                      <div class="small muted">{q.sent_at ? `Sent ${fmtDate(q.sent_at)}` : 'Draft'}{q.order_number ? ` · became ${q.order_number}` : ''}{q.chase_stopped_reason ? ` · ${q.chase_stopped_reason}` : ''}</div>
                    </li>
                  ))}
                </ul>
              ) : <p class="muted small">No quotes.</p>}
            </Card>
            <Card title={`Opportunities (${opps.length})`}>
              {opps.length ? (
                <ul class="list">
                  {opps.map((o) => (
                    <li>
                      <div class="row between"><a href={`/crm/opportunities/${o.id}`}><strong>{truncate(o.title, 60)}</strong></a><Status s={o.stage} /></div>
                      <div class="small muted">{money(o.value)} · {o.owner_name ?? 'no owner'}{o.closed_at ? ` · closed ${fmtDate(o.closed_at)}` : o.next_step ? ` · next: ${o.next_step}` : ''}{o.lost_reason ? ` · ${o.lost_reason}` : ''}</div>
                    </li>
                  ))}
                </ul>
              ) : <p class="muted small">No opportunities.</p>}
            </Card>
          </div>

          <Card title={`Conversations (${convs.length})`} class="flush">
            {convs.length ? (
              <div class="table-wrap">
                <table class="table compact">
                  <thead><tr><th>Subject</th><th>Channel</th><th>Owner</th><th>Status</th><th>Last</th></tr></thead>
                  <tbody>
                    {convs.map((cv) => (
                      <tr>
                        <td><a href={`/inbox/${cv.id}`}>{cv.subject}</a></td>
                        <td class="small">{titleCase(cv.channel)}</td>
                        <td><Person name={cv.owner_name} /></td>
                        <td>{cv.status === 'open' ? (cv.waiting_on === 'us' ? <Badge tone="bad">Our turn</Badge> : cv.waiting_on === 'customer' ? <Badge tone="info">Customer’s turn</Badge> : <Status s="open" />) : <span class="small muted">Closed{cv.closed_reason ? ` — ${cv.closed_reason}` : ''}</span>}</td>
                        <td class="small"><When d={cv.last_inbound_at ?? cv.created_at} /></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : <Empty>No conversations.</Empty>}
          </Card>

          <Card title="Activity">
            {activity.length ? (
              <ul class="timeline">
                {activity.map((a) => <li><div><strong>{a.user_name ?? 'System'}</strong> — {a.detail ?? a.action}</div><div class="when">{fmtDateTime(a.at)}</div></li>)}
              </ul>
            ) : <Empty />}
          </Card>
        </div>

        <div style="min-width:0">
          <Card title="Profile">
            <table class="table compact">
              <tbody>
                <tr><td class="muted">Email</td><td>{cust.email ?? '—'}</td></tr>
                <tr><td class="muted">Phone</td><td>{cust.phone ?? '—'}</td></tr>
                <tr><td class="muted">Company</td><td>{cust.company ?? '—'}</td></tr>
                <tr><td class="muted">City</td><td>{cust.city ?? '—'}</td></tr>
                <tr><td class="muted">Segment</td><td>{titleCase(cust.segment) || '—'}</td></tr>
                <tr><td class="muted">Source</td><td>{cust.source ?? '—'}</td></tr>
                <tr><td class="muted">Owner</td><td><Person name={cust.owner_name} empty="No owner" /></td></tr>
              </tbody>
            </table>
            {cust.notes ? <div class="callout" style="margin-top:8px"><strong>Notes</strong>{cust.notes}</div> : null}
            {canEdit ? (
              <form method="post" action={`/customers/${id}/owner`} class="row" style="margin-top:8px">
                <div style="flex:1"><UserSelect name="owner_id" users={users} value={cust.owner_id} noneLabel="— No owner —" /></div>
                <button class="btn small">Set owner</button>
              </form>
            ) : null}
          </Card>

          <Card title="May we contact them?" sub="Applied automatically when anyone sends email from HQ.">
            <table class="table compact">
              <tbody>
                {rules.map((r) => (
                  <tr><td>{r.ok ? <Badge tone="ok">Yes</Badge> : <Badge tone="bad">No</Badge>}</td><td><strong>{r.what}</strong><span class="sub">{r.why}</span></td></tr>
                ))}
              </tbody>
            </table>
            <div class="small muted" style="margin-top:6px">Basis on file: {CONSENT_LABEL[cust.email_consent] ?? cust.email_consent}{cust.consent_source ? ` — ${cust.consent_source}` : ''}{cust.consent_at ? ` (${fmtDate(cust.consent_at)})` : ''}</div>
            {canEdit ? (
              <details style="margin-top:8px">
                <summary>Change contact permissions</summary>
                <form method="post" action={`/customers/${id}/consent`} class="stack-form">
                  <label class="field">Email basis
                    <select name="email_consent">
                      {Object.entries(CONSENT_LABEL).map(([k, l]) => <option value={k} selected={cust.email_consent === k}>{l}</option>)}
                    </select>
                  </label>
                  <label class="field">Where did this come from? <span class="hint">required — e.g. “Customer asked by phone 30 Nov”</span><input type="text" name="consent_source" required value="" /></label>
                  <label class="row small"><input type="checkbox" name="do_not_contact" value="1" checked={!!cust.do_not_contact} /> Do not contact (blocks all email from HQ)</label>
                  <div><button class="btn">Save</button></div>
                </form>
              </details>
            ) : null}
          </Card>

          <Card title={`Tasks (${tasks.length})`}>
            {tasks.length ? (
              <ul class="list">
                {tasks.map((t) => (
                  <li>
                    <a href={`/tasks/${t.id}`} class="item-title">{t.title}</a>
                    <div class="item-meta"><Status s={t.status} label={STATUS_LABEL[t.status as keyof typeof STATUS_LABEL]} /><Person name={t.owner_name} /><Due d={t.due_at} done={t.status === 'done' || t.status === 'cancelled'} /></div>
                  </li>
                ))}
              </ul>
            ) : <p class="muted small">No tasks about this customer.</p>}
            <NewTaskForm entityType="customer" entityId={id} returnTo={`/customers/${id}`} title={`${cust.name}: `} ownerId={cust.owner_id} />
          </Card>

          <Card title={`Outreach (${outreach.length})`}>
            {outreach.length ? (
              <ul class="list">
                {outreach.map((m) => (
                  <li>
                    <div class="row between"><a href={`/ai/outreach/${m.list_id}`}><strong>{m.list_name}</strong></a><Status s={m.status} /></div>
                    <div class="small muted">{m.reason}</div>
                    <div class="small muted">Assigned: {m.assignee ?? '—'}{m.outcome ? ` · Outcome: ${m.outcome}` : ''}</div>
                  </li>
                ))}
              </ul>
            ) : <p class="muted small">Not on any outreach list.</p>}
          </Card>
        </div>
      </div>
    </Layout>
  );
}

// ───────────────────────── routes

export function register(app: App) {
  app.get('/customers', (c) => {
    if (!allowed(c, 'customers')) return c.html(<Forbidden user={c.get('user')} module="customers" />, 403);
    return c.html(customersPage(c));
  });

  app.get('/customers/:id{[0-9]+}', (c) => {
    if (!allowed(c, 'customers')) return c.html(<Forbidden user={c.get('user')} module="customers" />, 403);
    const page = customerPage(c, Number(c.req.param('id')));
    return page ? c.html(page) : c.notFound();
  });

  app.post('/customers/:id{[0-9]+}/consent', async (c) => {
    const id = Number(c.req.param('id'));
    const f = await formData(c);
    return act(c, () => {
      if (!allowed(c, 'customers', 'edit')) throw new Error('Your role cannot change customer records.');
      const cust = get<any>(`SELECT * FROM customers WHERE id = ?`, id);
      if (!cust) throw new Error('Customer not found');
      const consent = Object.keys(CONSENT_LABEL).includes(f.email_consent) ? f.email_consent : cust.email_consent;
      const dnc = f.do_not_contact === '1' ? 1 : 0;
      const source = f.consent_source?.trim();
      if (!source) throw new Error('Record where this permission came from.');
      if (consent === cust.email_consent && dnc === cust.do_not_contact) return 'No change.';
      update('customers', id, { email_consent: consent, consent_source: source, consent_at: new Date().toISOString(), do_not_contact: dnc });
      const changes = [consent !== cust.email_consent ? `email: ${CONSENT_LABEL[cust.email_consent] ?? cust.email_consent} → ${CONSENT_LABEL[consent]}` : null, dnc !== cust.do_not_contact ? `do-not-contact: ${cust.do_not_contact ? 'on' : 'off'} → ${dnc ? 'on' : 'off'}` : null].filter(Boolean).join('; ');
      logActivity({ userId: c.get('user').id, entityType: 'customer', entityId: id, action: 'consent_changed', detail: `Contact permissions changed (${changes}) — source: ${source}`, customerId: id });
      return `Contact permissions updated (${changes}).`;
    });
  });

  app.post('/customers/:id{[0-9]+}/owner', async (c) => {
    const id = Number(c.req.param('id'));
    const f = await formData(c);
    return act(c, () => {
      if (!allowed(c, 'customers', 'edit')) throw new Error('Your role cannot change customer records.');
      const ownerId = num(f.owner_id);
      update('customers', id, { owner_id: ownerId });
      const name = ownerId ? getUser(ownerId)?.name : null;
      logActivity({ userId: c.get('user').id, entityType: 'customer', entityId: id, action: 'owner_changed', detail: name ? `Account owner set to ${name}` : 'Account owner removed', customerId: id });
      return name ? `Account owner set to ${name}.` : 'Account owner removed.';
    });
  });
}
