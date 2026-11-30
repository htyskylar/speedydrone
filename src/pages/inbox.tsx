/** @jsxImportSource hono/jsx */
// Sales Inbox & Quotes — every customer inquiry as a trackable sales record: the customer's own
// words, whose turn it is, who owns it, the quote/opportunity/order it led to, and the next step.
import type { FC } from 'hono/jsx';
import type { App, Ctx } from '../http.ts';
import { allowed, act, formData, num, atLocal } from '../http.ts';
import { Layout, Forbidden } from '../ui/layout.tsx';
import { Card, Kpi, Badge, Status, Due, When, Person, Empty, Tabs, Evidence, UserSelect } from '../ui/components.tsx';
import { NewTaskForm } from '../ui/taskform.tsx';
import { all, get, insert, update, run, tx } from '../db/db.ts';
import { isManager, listUsers, can, getUser, type User } from '../lib/auth.ts';
import { logActivity, activityFor } from '../lib/activity.ts';
import { now, nowIso, addDays, fmtDate, fmtDateTime, fmtLong, rel, inputDate, localDate } from '../lib/time.ts';
import { money, truncate, round2, titleCase } from '../lib/format.ts';
import { listTasks, STATUS_LABEL } from '../domain/tasks.ts';
import { canPickupToday, supplyStates } from '../domain/inventory.ts';
import { orderMoney } from '../domain/orders.ts';
import { decisionsList, runFollowups, DECISION_LABEL, meaningful, type Decision } from '../ai/followups.ts';
import { queueEmail, contactGuard, transport } from '../ai/outbox.ts';
import { journeySummary } from '../ai/journey.ts';

// ───────────────────────── helpers

const TAX_GUESS: Array<[RegExp, number, string]> = [
  [/vancouver|burnaby|surrey|richmond|victoria|kelowna/i, 0.12, 'BC 12% (GST+PST)'],
  [/montr[ée]al|laval|qu[ée]bec/i, 0.14975, 'QC 14.975%'],
  [/calgary|edmonton|rosetown/i, 0.05, 'GST 5%'],
  [/winnipeg/i, 0.12, 'MB 12%'],
  [/saskatoon|regina/i, 0.11, 'SK 11%'],
  [/halifax/i, 0.14, 'NS 14%'],
];
const TAX_OPTIONS: Array<[number, string]> = [[0.13, 'ON HST 13%'], [0.12, 'BC / MB 12%'], [0.14975, 'QC 14.975%'], [0.11, 'SK 11%'], [0.14, 'NS 14%'], [0.05, 'GST only 5% (AB, ag exempt)'], [0, 'No tax (export)']];
function guessTax(city?: string | null): number {
  for (const [re, rate] of TAX_GUESS) if (re.test(city ?? '')) return rate;
  return 0.13;
}
const isWest = (city?: string | null) => /vancouver|burnaby|surrey|richmond|victoria|kelowna|calgary|edmonton/i.test(city ?? '');
const first = (name?: string | null) => (name ?? '').split(' ')[0];

function canAssignAny(user: User) {
  return isManager(user) || can(user, 'inbox', 'manage');
}

/** Close any open Autopilot proposals once a person has acted on the thread. */
function supersedeProposals(convId: number) {
  run(`UPDATE followup_decisions SET status = 'superseded' WHERE conversation_id = ? AND status = 'proposed'`, convId);
}

function nextQuoteNumber(): string {
  const r = get<{ n: number | null }>(`SELECT MAX(CAST(SUBSTR(number, 3) AS INTEGER)) n FROM quotes WHERE number LIKE 'Q-%'`);
  return `Q-${(r?.n ?? 2000) + 1}`;
}

function quoteEmailBody(q: any, lines: any[], staff: User | undefined, customerName: string): string {
  const rate = q.subtotal ? q.tax / q.subtotal : 0;
  return [
    `Hi ${first(customerName)},`,
    '',
    `Here is your quote ${q.number}:`,
    '',
    ...lines.map((l) => `- ${l.qty}× ${l.description} — ${money(l.qty * l.unit_price)}`),
    '',
    `Subtotal: ${money(q.subtotal)}`,
    `Tax (${(rate * 100).toFixed(rate * 100 % 1 ? 3 : 0)}%): ${money(q.tax)}`,
    `Total: ${money(q.total)}`,
    '',
    `This quote is valid until ${fmtLong(q.valid_until)}. Just reply to this email if you'd like to go ahead or have any questions.`,
    '',
    first(staff?.name) || 'The SpeedyDrone team',
  ].join('\n');
}

type Tab = 'us' | 'due' | 'customer' | 'unassigned' | 'closed' | 'all';
const TAB_WHERE: Record<Tab, string> = {
  us: `cv.status = 'open' AND cv.waiting_on = 'us'`,
  due: `cv.status = 'open' AND cv.waiting_on = 'customer' AND cv.next_follow_up_at IS NOT NULL AND cv.next_follow_up_at <= ?`,
  customer: `cv.status = 'open' AND cv.waiting_on = 'customer'`,
  unassigned: `cv.status = 'open' AND cv.assigned_to IS NULL`,
  closed: `cv.status = 'closed'`,
  all: `1 = 1`,
};
const TAB_ORDER: Record<Tab, string> = {
  us: `cv.last_inbound_at ASC`,
  due: `cv.next_follow_up_at ASC`,
  customer: `COALESCE(cv.next_follow_up_at, '9999') ASC`,
  unassigned: `COALESCE(cv.last_inbound_at, cv.created_at) ASC`,
  closed: `COALESCE(cv.last_outbound_at, cv.last_inbound_at, cv.created_at) DESC`,
  all: `COALESCE(cv.last_inbound_at, cv.created_at) DESC`,
};
const tabParams = (t: Tab) => (t === 'due' ? [nowIso()] : []);

function convList(tab: Tab, f: { owner?: number | null; q?: string }) {
  const w = [TAB_WHERE[tab]];
  const p: unknown[] = [...tabParams(tab)];
  if (f.owner) { w.push('cv.assigned_to = ?'); p.push(f.owner); }
  if (f.q) { w.push('(c.name LIKE ? OR c.email LIKE ? OR c.company LIKE ? OR cv.subject LIKE ?)'); p.push(...Array(4).fill(`%${f.q}%`)); }
  return all<any>(
    `SELECT cv.*, c.name AS customer, c.company, c.email, c.segment, u.name AS owner_name, s.sku AS sku_code, s.name AS sku_name,
       (SELECT body FROM messages m WHERE m.conversation_id = cv.id AND m.direction = 'in' ORDER BY m.sent_at DESC LIMIT 1) AS last_in_body,
       (SELECT q.id FROM quotes q WHERE q.conversation_id = cv.id ORDER BY q.created_at DESC LIMIT 1) AS quote_id,
       (SELECT q.number FROM quotes q WHERE q.conversation_id = cv.id ORDER BY q.created_at DESC LIMIT 1) AS quote_number,
       (SELECT q.status FROM quotes q WHERE q.conversation_id = cv.id ORDER BY q.created_at DESC LIMIT 1) AS quote_status,
       o.stage AS opp_stage, o.id AS opp_id,
       (SELECT od.id FROM orders od WHERE (cv.opportunity_id IS NOT NULL AND od.opportunity_id = cv.opportunity_id) OR od.quote_id IN (SELECT id FROM quotes WHERE conversation_id = cv.id) ORDER BY od.placed_at LIMIT 1) AS order_id,
       (SELECT od.number FROM orders od WHERE (cv.opportunity_id IS NOT NULL AND od.opportunity_id = cv.opportunity_id) OR od.quote_id IN (SELECT id FROM quotes WHERE conversation_id = cv.id) ORDER BY od.placed_at LIMIT 1) AS order_number,
       (SELECT COUNT(*) FROM followup_decisions d WHERE d.conversation_id = cv.id AND d.status = 'proposed') AS proposals,
       (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = cv.id AND m.status = 'draft') AS drafts
     FROM conversations cv JOIN customers c ON c.id = cv.customer_id LEFT JOIN users u ON u.id = cv.assigned_to
     LEFT JOIN skus s ON s.id = cv.product_sku_id LEFT JOIN opportunities o ON o.id = cv.opportunity_id
     WHERE ${w.join(' AND ')} ORDER BY ${TAB_ORDER[tab]} LIMIT 250`,
    ...p,
  );
}

function tabCount(tab: Tab): number {
  return get<{ n: number }>(`SELECT COUNT(*) n FROM conversations cv WHERE ${TAB_WHERE[tab]}`, ...tabParams(tab))!.n;
}

const Turn: FC<{ cv: any }> = ({ cv }) => {
  if (cv.status === 'closed') return <span class="muted small">Closed{cv.closed_reason ? ` — ${cv.closed_reason}` : ''}</span>;
  if (cv.waiting_on === 'us') return (<span><Badge tone="bad">Our turn</Badge><span class="sub">customer wrote <When d={cv.last_inbound_at ?? cv.created_at} /></span></span>);
  if (cv.waiting_on === 'customer') return (<span><Badge tone="info">Customer’s turn</Badge><span class="sub">{cv.next_follow_up_at ? <>follow up <Due d={cv.next_follow_up_at} /></> : <span style="color:var(--warn)">no follow-up date</span>}</span></span>);
  return <Badge tone="muted">No one waiting</Badge>;
};

// ───────────────────────── list page

function inboxPage(c: Ctx) {
  const user = c.get('user');
  const tab = (['us', 'due', 'customer', 'unassigned', 'closed', 'all'].includes(c.req.query('tab') ?? '') ? c.req.query('tab') : 'us') as Tab;
  const ownerQ = c.req.query('owner');
  const owner = ownerQ === 'me' ? user.id : num(ownerQ);
  const q = c.req.query('q') ?? '';
  const rows = convList(tab, { owner, q });
  const users = listUsers().filter((u) => ['owner', 'manager', 'sales'].includes(u.role));
  const oldest = get<{ t: string | null }>(`SELECT MIN(last_inbound_at) t FROM conversations WHERE status = 'open' AND waiting_on = 'us'`)!.t;
  const openQuotes = get<{ n: number; v: number }>(`SELECT COUNT(*) n, COALESCE(SUM(total),0) v FROM quotes WHERE status = 'sent'`)!;
  const qs = (t: string) => `/inbox?tab=${t}${ownerQ ? `&owner=${ownerQ}` : ''}${q ? `&q=${encodeURIComponent(q)}` : ''}`;
  const counts = { us: tabCount('us'), due: tabCount('due'), customer: tabCount('customer'), unassigned: tabCount('unassigned') };

  return (
    <Layout
      title="Sales Inbox & Quotes"
      user={user}
      active="inbox"
      flash={c.get('flash')}
      subtitle="Each inquiry is a sales record: the customer's words, whose turn it is, who replies, and whether it became a quote, a deal and an order."
      actions={<a class="btn" href="/inbox/quotes">Quotes</a>}
    >
      <div class="kpis">
        <Kpi label="Waiting on us" value={counts.us} tone={counts.us ? 'bad' : 'ok'} hint={oldest ? `Oldest since ${rel(oldest)}` : 'Nobody waiting'} href={qs('us')} />
        <Kpi label="Follow-ups due" value={counts.due} tone={counts.due ? 'warn' : 'neutral'} hint="Customer's turn, but our follow-up date passed" href={qs('due')} />
        <Kpi label="Unassigned" value={counts.unassigned} tone={counts.unassigned ? 'warn' : 'ok'} hint="Open conversations with no owner" href={qs('unassigned')} />
        <Kpi label="Open quotes" value={openQuotes.n} hint={money(openQuotes.v)} href="/inbox/quotes" />
      </div>

      <Tabs
        active={tab}
        tabs={[
          { key: 'us', label: 'Waiting on us', count: counts.us, href: qs('us') },
          { key: 'due', label: 'Follow-up due', count: counts.due, href: qs('due') },
          { key: 'customer', label: 'Waiting on customer', count: counts.customer, href: qs('customer') },
          { key: 'unassigned', label: 'Unassigned', count: counts.unassigned, href: qs('unassigned') },
          { key: 'closed', label: 'Closed', href: qs('closed') },
          { key: 'all', label: 'All', href: qs('all') },
        ]}
      />
      <form class="filters" method="get" action="/inbox">
        <input type="hidden" name="tab" value={tab} />
        <input type="search" name="q" value={q} placeholder="Customer, company, email or subject" style="min-width:280px" />
        <select name="owner">
          <option value="">Anyone</option>
          <option value="me" selected={ownerQ === 'me'}>Assigned to me</option>
          {users.map((u) => <option value={u.id} selected={owner === u.id && ownerQ !== 'me'}>{u.name}</option>)}
        </select>
        <button class="btn">Filter</button>
        {q || ownerQ ? <a href={`/inbox?tab=${tab}`} class="small">Clear</a> : null}
      </form>

      <Card class="flush">
        {rows.length ? (
          <div class="table-wrap">
            <table class="table">
              <thead><tr><th>Customer</th><th>Conversation</th><th>Product</th><th>Owner</th><th>Turn</th><th>Quote → deal → order</th></tr></thead>
              <tbody>
                {rows.map((cv) => (
                  <tr class={cv.status === 'open' && cv.waiting_on === 'us' && !cv.assigned_to ? 'row-bad' : cv.status === 'open' && cv.waiting_on === 'us' ? 'row-warn' : ''}>
                    <td>
                      <a href={`/customers/${cv.customer_id}`}><strong>{cv.customer}</strong></a>
                      <span class="sub">{cv.company ?? titleCase(cv.segment)}</span>
                    </td>
                    <td style="max-width:420px">
                      <a href={`/inbox/${cv.id}`}><strong>{cv.subject}</strong></a>
                      {cv.last_in_body ? <span class="sub">“{truncate(meaningful(cv.last_in_body), 130)}”</span> : <span class="sub">{titleCase(cv.channel)} — logged by staff</span>}
                      <span class="row" style="gap:4px;margin-top:3px">
                        <Badge>{titleCase(cv.channel)}</Badge>
                        {cv.proposals ? <Badge tone="ai">Autopilot: {cv.proposals} proposal{cv.proposals > 1 ? 's' : ''}</Badge> : null}
                        {cv.drafts ? <Badge tone="info">Draft reply</Badge> : null}
                      </span>
                    </td>
                    <td class="small">{cv.sku_code ? <a href={`/inventory/skus/${cv.product_sku_id}`} title={cv.sku_name}>{cv.sku_code}</a> : <span class="muted">—</span>}</td>
                    <td><Person name={cv.owner_name} /></td>
                    <td><Turn cv={cv} /></td>
                    <td class="small">
                      {cv.quote_number ? <div><a href={`/inbox/quotes/${cv.quote_id}`}>{cv.quote_number}</a> <Status s={cv.quote_status} /></div> : <div class="muted">No quote</div>}
                      {cv.opp_stage ? <div><a href={`/crm/opportunities/${cv.opp_id}`}>Deal</a> <Status s={cv.opp_stage} /></div> : null}
                      {cv.order_number ? <div><a href={`/orders/${cv.order_id}`}>{cv.order_number}</a> <Badge tone="ok">Ordered</Badge></div> : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : <Empty>No conversations in this view.</Empty>}
      </Card>
    </Layout>
  );
}

// ───────────────────────── conversation page

const APPROVE_LABEL: Record<Decision, string> = {
  send_follow_up: 'Approve & send',
  reply_needed: 'Put this draft in the conversation',
  stop_chasing: 'Stop chasing',
  blocked: 'Create a call task instead',
  remind_on_date: 'Set the reminder',
};

const AutopilotPanel: FC<{ convId: number; canEdit: boolean }> = ({ convId, canEdit }) => {
  const ds = decisionsList({ conversationId: convId });
  const open = ds.filter((d) => d.status === 'proposed');
  const past = ds.filter((d) => d.status !== 'proposed');
  return (
    <Card
      title="Follow-up Autopilot"
      class="ai"
      sub="What the rules (or Claude) think the next step is, with the evidence. Nothing customer-facing goes out without a rule that allows it."
      actions={canEdit ? <form method="post" action={`/inbox/${convId}/autopilot`} class="inline"><button class="btn small ai">Ask Autopilot</button></form> : null}
    >
      {open.length ? open.map((d) => (
        <div class="callout ai">
          <div class="row between">
            <strong>{DECISION_LABEL[d.decision as Decision] ?? d.decision}</strong>
            <span class="row" style="gap:4px"><Badge tone="ai">{d.engine === 'claude' ? 'Claude' : 'Rules'}</Badge><When d={d.created_at} /></span>
          </div>
          <p style="margin:4px 0">{d.reason}</p>
          {d.resume_at ? <p class="small">Resume on <strong>{fmtDateTime(d.resume_at)}</strong></p> : null}
          <details>
            <summary>Evidence ({d.evidence.length})</summary>
            <Evidence items={d.evidence} />
          </details>
          {canEdit ? (
            <>
              <form method="post" action={`/ai/followups/${d.id}/approve`} class="stack-form" style="margin-top:8px">
                {d.draft_body ? (
                  <>
                    <label class="field">Subject<input type="text" name="subject" value={d.draft_subject ?? ''} /></label>
                    <label class="field">Draft <span class="hint">edit before approving</span><textarea name="body" style="min-height:180px">{d.draft_body}</textarea></label>
                  </>
                ) : null}
                <div><button class="btn ai">{APPROVE_LABEL[d.decision as Decision] ?? 'Approve'}</button></div>
              </form>
              <form method="post" action={`/ai/followups/${d.id}/dismiss`} class="row" style="margin-top:6px">
                <input type="text" name="note" placeholder="Why not? (optional)" style="flex:1" />
                <button class="btn small">Dismiss</button>
              </form>
            </>
          ) : null}
        </div>
      )) : <p class="muted small">No open proposals for this conversation.</p>}
      {past.length ? (
        <details>
          <summary>History ({past.length})</summary>
          <ul class="list">
            {past.map((d) => (
              <li>
                <div class="row between"><span><strong>{DECISION_LABEL[d.decision as Decision] ?? d.decision}</strong> <Status s={d.status} /></span><When d={d.decided_at ?? d.created_at} /></div>
                <div class="small muted">{d.reason}</div>
                {d.decided_by_name ? <div class="small muted">By {d.decided_by_name}</div> : d.status === 'applied' || d.status === 'sent' || d.status === 'approved' ? <div class="small muted">Applied automatically by rule “{d.rule_key}”</div> : null}
                {d.outbox_status === 'queued' && d.scheduled_for ? <div class="small">Queued to send {fmtDateTime(d.scheduled_for)} (business hours only)</div> : null}
                {d.block_reason ? <div class="small" style="color:var(--bad)">{d.block_reason}</div> : null}
              </li>
            ))}
          </ul>
        </details>
      ) : null}
    </Card>
  );
};

const StockPanel: FC<{ skuId: number; city: string | null }> = ({ skuId, city }) => {
  const sku = get<any>(`SELECT s.*, p.category FROM skus s JOIN products p ON p.id = s.product_id WHERE s.id = ?`, skuId);
  if (!sku) return null;
  if (sku.kind === 'service') {
    return (
      <Card title="What they asked about">
        <p><a href={`/inventory/skus/${skuId}`}>{sku.name}</a> <span class="muted">({sku.sku})</span> — {money(sku.price)}</p>
        <p class="muted small">A service — no stock to check.</p>
      </Card>
    );
  }
  const stores = all<{ id: number; code: string; name: string; city: string | null }>(`SELECT id, code, name, city FROM locations WHERE pickup = 1 ORDER BY id`);
  if (!stores.length) return null;
  const near = stores.find((s) => isWest(city) === isWest(s.city ?? '')) ?? stores[0];
  const answers = stores.map((s) => ({ s, a: canPickupToday(skuId, s.id) }));
  const st = supplyStates(skuId, near.id);
  return (
    <Card title="Stock for what they asked about" sub={<><a href={`/inventory/skus/${skuId}`}>{sku.name}</a> · {sku.sku} · {money(sku.price)}</>}>
      <ul class="list">
        {answers.map(({ s, a }) => (
          <li>
            <div class="row between"><strong>{s.name}: pickup today?</strong><Badge tone={a.answer === 'yes' ? 'ok' : a.answer === 'no' ? 'bad' : 'warn'}>{a.answer === 'yes' ? 'Yes' : a.answer === 'no' ? 'No' : 'Verify'}</Badge></div>
            <div class="small">{a.headline}</div>
            {a.answer !== 'yes' && a.options.length ? (
              <details><summary class="small">Options to offer ({a.options.length})</summary><ul class="evidence">{a.options.map((o) => <li>{o.text}</li>)}</ul></details>
            ) : null}
          </li>
        ))}
      </ul>
      <div class="section-title">Three different things at {near.name}</div>
      <div class="states">
        <div class={`state ${st.supplier.available ? 'yes' : 'no'}`}><div class="state-k">Supplier has it</div><div class="state-v">{st.supplier.qty}</div><div class="small muted">{truncate(st.supplier.detail, 90)}</div></div>
        <div class="state"><div class="state-k">Ordered to store</div><div class="state-v">{st.ordered.qty}</div><div class="small muted">{truncate(st.ordered.detail, 90)}</div></div>
        <div class={`state ${st.received.qty > 0 ? 'yes' : 'no'}`}><div class="state-k">In store, unreserved</div><div class="state-v">{st.received.qty}</div><div class="small muted">{st.received.detail}</div></div>
      </div>
      <p class="small muted" style="margin-top:8px">Only the last box can be promised for pickup today.</p>
    </Card>
  );
};

function conversationPage(c: Ctx, id: number) {
  const user = c.get('user');
  const cv = get<any>(`SELECT cv.*, u.name AS owner_name FROM conversations cv LEFT JOIN users u ON u.id = cv.assigned_to WHERE cv.id = ?`, id);
  if (!cv) return null;
  const cust = get<any>(`SELECT c.*, u.name AS owner_name FROM customers c LEFT JOIN users u ON u.id = c.owner_id WHERE c.id = ?`, cv.customer_id);
  const msgs = all<any>(`SELECT m.*, u.name AS author FROM messages m LEFT JOIN users u ON u.id = m.author_user_id WHERE m.conversation_id = ? ORDER BY m.sent_at, m.id`, id);
  const sent = msgs.filter((m) => m.status === 'sent');
  const drafts = msgs.filter((m) => m.status === 'draft');
  const quotes = all<any>(`SELECT * FROM quotes WHERE conversation_id = ? OR (customer_id = ? AND conversation_id IS NULL AND status = 'sent') ORDER BY created_at DESC`, id, cv.customer_id);
  const opp = cv.opportunity_id ? get<any>(`SELECT o.*, u.name AS owner_name FROM opportunities o LEFT JOIN users u ON u.id = o.owner_id WHERE o.id = ?`, cv.opportunity_id) : null;
  const orders = all<any>(`SELECT o.*, l.code AS loc FROM orders o LEFT JOIN locations l ON l.id = o.location_id WHERE o.customer_id = ? ORDER BY o.placed_at DESC LIMIT 6`, cv.customer_id);
  const linkedOrderIds = new Set(all<{ id: number }>(`SELECT id FROM orders WHERE (? IS NOT NULL AND opportunity_id = ?) OR quote_id IN (SELECT id FROM quotes WHERE conversation_id = ?)`, cv.opportunity_id, cv.opportunity_id, id).map((r) => r.id));
  const tasks = listTasks({ entityType: 'conversation', entityId: id });
  const doneButWaiting = cv.status === 'open' && cv.waiting_on === 'us' ? tasks.filter((t) => t.status === 'done') : [];
  const inReview = tasks.filter((t) => t.status === 'in_review' && t.result_note);
  const canEdit = allowed(c, 'inbox', 'edit');
  const assignAny = canAssignAny(user);
  const users = listUsers();
  const salesUsers = users.filter((u) => ['owner', 'manager', 'sales'].includes(u.role));
  const replyGuard = contactGuard(cv.customer_id, { automated: false, commercial: false, conversationId: id });
  const skus = all<any>(`SELECT id, sku, name, price FROM skus WHERE active = 1 ORDER BY product_id, price`);
  const activity = activityFor('conversation', id, 30);
  const lastIn = [...sent].reverse().find((m) => m.direction === 'in');

  return (
    <Layout
      title={cv.subject}
      user={user}
      active="inbox"
      flash={c.get('flash')}
      subtitle={<><a href={`/customers/${cust.id}`}>{cust.name}</a>{cust.company ? ` · ${cust.company}` : ''} · {titleCase(cv.channel)} · started {fmtDate(cv.created_at)} · <a href="/inbox">← Inbox</a></>}
      actions={<><Status s={cv.status} />{cv.status === 'open' ? <Turn cv={cv} /> : null}</>}
    >
      {cv.status === 'open' && cv.waiting_on === 'us' ? (
        <div class={`callout ${cv.assigned_to ? 'warn' : 'bad'}`}>
          <strong>{cust.name} is waiting on us — since {rel(lastIn?.sent_at ?? cv.created_at)}</strong>
          {cv.assigned_to ? <>Owner: {cv.owner_name}. Reply below, or record why it needs more time.</> : <>Nobody owns this conversation yet. {assignAny ? 'Assign it on the right.' : canEdit ? 'Take it on the right.' : ''}</>}
        </div>
      ) : null}
      {doneButWaiting.map((t) => (
        <div class="callout bad">
          <strong>Internal task done — but the customer has NOT been answered</strong>
          “<a href={`/tasks/${t.id}`}>{t.title}</a>” was approved {rel(t.completed_at)}{t.owner_name ? ` (${t.owner_name})` : ''}. Result: {t.result_note ?? '—'}
          <div class="small" style="margin-top:4px">Use the result in your reply below. Approving the task did not close this conversation.</div>
        </div>
      ))}
      {inReview.map((t) => (
        <div class="callout info">
          <strong>Internal check submitted, waiting for review</strong>
          “<a href={`/tasks/${t.id}`}>{t.title}</a>” by {t.owner_name ?? '—'}: {t.result_note}
        </div>
      ))}

      <div class="split">
        <div style="min-width:0">
          <Card title={`Thread (${sent.length})`} sub="Customer messages are shown exactly as received.">
            <div class="thread">
              {sent.map((m) => (
                <div class={`msg ${m.direction}`}>
                  <div class="msg-head">
                    <span>
                      <strong>{m.direction === 'in' ? cust.name : m.direction === 'note' ? `Internal note — ${m.author ?? 'staff'}` : `${m.author ?? 'SpeedyDrone'}${m.body.includes('[Sent by Follow-up Autopilot]') ? ' (Autopilot)' : ''}`}</strong>
                      {m.direction === 'in' && m.from_addr ? <span class="muted"> &lt;{m.from_addr}&gt;</span> : null}
                    </span>
                    <span title={fmtDateTime(m.sent_at)}>{fmtDateTime(m.sent_at)} · {rel(m.sent_at)}</span>
                  </div>
                  <div class="msg-body">{m.body}</div>
                </div>
              ))}
              {!sent.length ? <Empty>No messages yet.</Empty> : null}
            </div>
          </Card>

          {drafts.map((m) => (
            <Card title="Draft reply (not sent)" sub={`Saved ${rel(m.sent_at)}${m.author ? ` · ${m.author}` : ''}`}>
              {canEdit ? (
                <form method="post" action={`/inbox/${id}/reply`} class="stack-form">
                  <input type="hidden" name="draft_id" value={String(m.id)} />
                  <label class="field">Subject<input type="text" name="subject" value={m.subject ?? `Re: ${cv.subject}`} /></label>
                  <label class="field">Message<textarea name="body" style="min-height:200px">{m.body}</textarea></label>
                  {m.body.includes('[') ? <div class="callout warn small">This draft still has [bracketed] notes for you — replace them before sending.</div> : null}
                  <div class="row">
                    <button class="btn primary" name="action" value="send" disabled={!replyGuard.ok}>Send email</button>
                    <button class="btn" name="action" value="draft">Save draft</button>
                    <button class="btn danger" name="action" value="discard" formnovalidate>Discard draft</button>
                  </div>
                </form>
              ) : <div class="msg-body pre">{m.body}</div>}
            </Card>
          ))}

          {canEdit && cv.status === 'open' ? (
            <Card title="Reply" sub={transport() === 'log' ? 'Mail transport is in dry-run mode: the email is recorded on the conversation, nothing leaves the system.' : undefined}>
              {!replyGuard.ok ? <div class="callout bad"><strong>Email blocked</strong>{replyGuard.reason}</div> : null}
              <form method="post" action={`/inbox/${id}/reply`} class="stack-form">
                <label class="field">Subject<input type="text" name="subject" value={`Re: ${cv.subject}`} /></label>
                <label class="field">Message<textarea name="body" style="min-height:150px" placeholder={`Hi ${first(cust.name)},`}></textarea></label>
                <div class="form-grid">
                  <label class="field">Then follow up on <span class="hint">optional — sets whose turn it is</span><input type="date" name="follow_up" /></label>
                </div>
                <div class="row">
                  <button class="btn primary" name="action" value="send" disabled={!replyGuard.ok}>Send email</button>
                  <button class="btn" name="action" value="draft">Save as draft</button>
                </div>
              </form>
              <details style="margin-top:10px">
                <summary>Add an internal note</summary>
                <form method="post" action={`/inbox/${id}/note`} class="stack-form">
                  <textarea name="body" placeholder="Visible to staff only — e.g. phone call summary, what you checked"></textarea>
                  <div><button class="btn">Add note</button></div>
                </form>
              </details>
            </Card>
          ) : null}

          <AutopilotPanel convId={id} canEdit={canEdit} />

          <Card title="Activity">
            {activity.length ? (
              <ul class="timeline">
                {activity.map((a) => (
                  <li class={a.action.includes('auto') || a.action.includes('chase') || a.action.includes('paused') ? 'ai' : ''}>
                    <div><strong>{a.user_name ?? 'System'}</strong> — {a.detail ?? a.action}</div>
                    <div class="when">{fmtDateTime(a.at)}</div>
                  </li>
                ))}
              </ul>
            ) : <Empty />}
          </Card>
        </div>

        <div style="min-width:0">
          <Card title="Customer" actions={<a class="btn small" href={`/customers/${cust.id}`}>Customer 360</a>}>
            <div class="stack-sm">
              <div><strong>{cust.name}</strong>{cust.company ? <span class="muted"> · {cust.company}</span> : null}</div>
              <div class="small">{cust.email ?? 'No email'}{cust.phone ? ` · ${cust.phone}` : ''}</div>
              <div class="small muted">{[cust.city, titleCase(cust.segment), cust.source].filter(Boolean).join(' · ')}</div>
              <div class="row" style="gap:4px">
                <Badge tone={cust.email_consent === 'granted' ? 'ok' : cust.email_consent === 'revoked' ? 'bad' : 'warn'} title={cust.consent_source ?? ''}>Email: {titleCase(cust.email_consent)}</Badge>
                {cust.do_not_contact ? <Badge tone="bad">Do not contact</Badge> : null}
              </div>
              <div class="small">Account owner: <Person name={cust.owner_name} /></div>
              <div class="small muted">Journey: {journeySummary(cust.id)}</div>
            </div>
          </Card>

          <Card title="Who and when">
            <div class="stack">
              <div>
                <div class="section-title" style="margin-top:0">Assigned to</div>
                {assignAny ? (
                  <form method="post" action={`/inbox/${id}/assign`} class="row">
                    <div style="flex:1"><UserSelect name="owner_id" users={salesUsers} value={cv.assigned_to} /></div>
                    <button class="btn small">Assign</button>
                  </form>
                ) : (
                  <div class="row"><Person name={cv.owner_name} />{canEdit && !cv.assigned_to ? <form method="post" action={`/inbox/${id}/assign`} class="inline"><input type="hidden" name="owner_id" value={String(user.id)} /><button class="btn small">Take it</button></form> : null}</div>
                )}
              </div>
              {canEdit ? (
                <>
                  <div>
                    <div class="section-title">Whose turn</div>
                    <form method="post" action={`/inbox/${id}/waiting`} class="row">
                      <select name="waiting_on" style="flex:1">
                        <option value="us" selected={cv.waiting_on === 'us'}>Ours — customer is waiting on us</option>
                        <option value="customer" selected={cv.waiting_on === 'customer'}>Customer’s — we’re waiting on them</option>
                        <option value="none" selected={cv.waiting_on === 'none'}>No one waiting</option>
                      </select>
                      <button class="btn small">Set</button>
                    </form>
                  </div>
                  <div>
                    <div class="section-title">Next follow-up</div>
                    <form method="post" action={`/inbox/${id}/follow-up`} class="stack-form">
                      <div class="row"><input type="date" name="date" value={inputDate(cv.next_follow_up_at)} style="flex:1" /><button class="btn small">Save</button></div>
                      <input type="text" name="note" value={cv.follow_up_note ?? ''} placeholder="Why / what to say" />
                    </form>
                    {cv.next_follow_up_at ? <div class="small" style="margin-top:4px">Due: <Due d={cv.next_follow_up_at} /></div> : cv.waiting_on === 'customer' && cv.status === 'open' ? <div class="small" style="color:var(--warn);margin-top:4px">No date — this will be forgotten.</div> : null}
                  </div>
                  <div>
                    <div class="section-title">Status</div>
                    {cv.status === 'open' ? (
                      <form method="post" action={`/inbox/${id}/close`} class="row">
                        <input type="text" name="reason" placeholder="Reason (e.g. answered, bought, not interested)" style="flex:1" />
                        <button class="btn small">Close</button>
                      </form>
                    ) : (
                      <form method="post" action={`/inbox/${id}/reopen`} class="row"><span class="small muted" style="flex:1">Closed: {cv.closed_reason ?? '—'}</span><button class="btn small">Reopen</button></form>
                    )}
                  </div>
                </>
              ) : null}
            </div>
          </Card>

          {cv.product_sku_id && !['after_sales', 'warranty', 'price_match'].includes(cv.topic ?? '') ? <StockPanel skuId={cv.product_sku_id} city={cust.city} /> : null}

          <Card title="Quote, deal and orders">
            <div class="section-title" style="margin-top:0">Quotes</div>
            {quotes.length ? (
              <ul class="list">
                {quotes.map((q) => (
                  <li>
                    <div class="row between"><a href={`/inbox/quotes/${q.id}`}><strong>{q.number}</strong></a><span><Status s={q.status} /> <span class="num">{money(q.total)}</span></span></div>
                    <div class="small muted">
                      {q.sent_at ? `Sent ${fmtDate(q.sent_at)} · valid until ${fmtDate(q.valid_until)}` : 'Draft — not sent'}
                      {q.status === 'sent' && q.follow_up_at ? <> · follow-up <Due d={q.follow_up_at} /> ({q.follow_up_count} so far)</> : null}
                      {q.chase_stopped_reason ? ` · ${q.chase_stopped_reason}` : ''}
                    </div>
                  </li>
                ))}
              </ul>
            ) : <p class="muted small">No quote yet.</p>}
            <div class="section-title">Deal</div>
            {opp ? (
              <p><a href={`/crm/opportunities/${opp.id}`}>{opp.title}</a> <Status s={opp.stage} /> <span class="num small">{money(opp.value)}</span>{opp.next_step ? <span class="sub small muted">Next: {opp.next_step}</span> : null}</p>
            ) : <p class="muted small">Not linked to an opportunity.</p>}
            <div class="section-title">Customer’s orders</div>
            {orders.length ? (
              <ul class="list">
                {orders.map((o) => {
                  const m = orderMoney(o.id);
                  return (
                    <li>
                      <div class="row between"><span><a href={`/orders/${o.id}`}><strong>{o.number}</strong></a> {linkedOrderIds.has(o.id) ? <Badge tone="ok">From this thread</Badge> : null}</span><span class="num">{money(o.total)}</span></div>
                      <div class="small muted">{fmtDate(o.placed_at)} · {o.channel}{o.loc ? ` (${o.loc})` : ''} · net received {money(m.net)} · bank <Status s={m.bank === 'n/a' ? null : m.bank} /></div>
                    </li>
                  );
                })}
              </ul>
            ) : <p class="muted small">No orders yet.</p>}
            {canEdit ? (
              <details style="margin-top:10px">
                <summary>Create a quote</summary>
                <form method="post" action={`/inbox/${id}/quote`} class="stack-form">
                  {[0, 1, 2, 3].map((i) => (
                    <div class="row" style="gap:6px">
                      <select name={`sku_${i}`} style="flex:3">
                        <option value="">{i === 0 ? '— Choose item —' : '— (optional) —'}</option>
                        {skus.map((s) => <option value={s.id} selected={i === 0 && s.id === cv.product_sku_id}>{`${s.sku} — ${s.name} (${money(s.price)})`}</option>)}
                      </select>
                      <input type="number" name={`qty_${i}`} min="1" value="1" style="width:64px" title="Qty" />
                      <input type="number" name={`price_${i}`} step="0.01" placeholder="List" style="width:96px" title="Unit price (blank = list price)" />
                    </div>
                  ))}
                  <div class="form-grid">
                    <label class="field">Tax<select name="tax_rate">{TAX_OPTIONS.map(([r, l]) => <option value={String(r)} selected={r === guessTax(cust.city)}>{l}</option>)}</select></label>
                    <label class="field">Valid for (days)<input type="number" name="valid_days" value="30" min="1" /></label>
                    <label class="field">Then
                      <select name="send_mode">
                        <option value="email">Email it in this conversation</option>
                        <option value="mark">Mark as sent (given by phone / in person)</option>
                        <option value="draft">Keep as draft</option>
                      </select>
                    </label>
                  </div>
                  <p class="small muted">Creates or updates the deal at “Quoted” and schedules a follow-up 7 days after sending.</p>
                  <div><button class="btn primary">Create quote</button></div>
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
                    <div class="item-meta"><Status s={t.status} label={STATUS_LABEL[t.status]} /><Person name={t.owner_name} /><Due d={t.due_at} done={t.status === 'done'} /></div>
                    {t.result_note ? <div class="small muted">Result: {truncate(t.result_note, 160)}</div> : null}
                  </li>
                ))}
              </ul>
            ) : <p class="muted small">No internal tasks for this conversation.</p>}
            <NewTaskForm entityType="conversation" entityId={id} returnTo={`/inbox/${id}`} title={`Check for ${cust.name}: `} ownerId={null} />
          </Card>
        </div>
      </div>
    </Layout>
  );
}

// ───────────────────────── quotes

type QTab = 'open' | 'draft' | 'accepted' | 'closed' | 'all';
const QTAB_WHERE: Record<QTab, string> = { open: `q.status = 'sent'`, draft: `q.status = 'draft'`, accepted: `q.status = 'accepted'`, closed: `q.status IN ('expired','declined')`, all: '1 = 1' };

function quotesPage(c: Ctx) {
  const user = c.get('user');
  const tab = (Object.keys(QTAB_WHERE).includes(c.req.query('tab') ?? '') ? c.req.query('tab') : 'open') as QTab;
  const rows = all<any>(
    `SELECT q.*, c.name AS customer, c.company, u.name AS owner_name, cv.subject,
       (SELECT GROUP_CONCAT(ql.qty || '× ' || ql.description, '; ') FROM quote_lines ql WHERE ql.quote_id = q.id) AS items,
       (SELECT o.id FROM orders o WHERE o.quote_id = q.id LIMIT 1) AS order_id,
       (SELECT o.number FROM orders o WHERE o.quote_id = q.id LIMIT 1) AS order_number
     FROM quotes q JOIN customers c ON c.id = q.customer_id LEFT JOIN users u ON u.id = q.created_by LEFT JOIN conversations cv ON cv.id = q.conversation_id
     WHERE ${QTAB_WHERE[tab]} ORDER BY ${tab === 'open' ? 'q.valid_until ASC' : 'COALESCE(q.sent_at, q.created_at) DESC'} LIMIT 300`,
  );
  const n = (t: QTab) => get<{ n: number }>(`SELECT COUNT(*) n FROM quotes q WHERE ${QTAB_WHERE[t]}`)!.n;
  const open = get<{ v: number }>(`SELECT COALESCE(SUM(total),0) v FROM quotes WHERE status = 'sent'`)!.v;
  const expiring = get<{ n: number }>(`SELECT COUNT(*) n FROM quotes WHERE status = 'sent' AND valid_until <= ?`, addDays(now(), 7).toISOString())!.n;
  const due = get<{ n: number }>(`SELECT COUNT(*) n FROM quotes WHERE status = 'sent' AND follow_up_at <= ?`, nowIso())!.n;
  const won90 = get<{ n: number; total: number }>(`SELECT SUM(status = 'accepted') n, COUNT(*) total FROM quotes WHERE sent_at >= ? AND status IN ('accepted','declined','expired')`, addDays(now(), -90).toISOString())!;

  return (
    <Layout title="Quotes" user={user} active="inbox" flash={c.get('flash')} subtitle={<>Every price we gave, whether we followed up, and whether it turned into an order. <a href="/inbox">← Inbox</a></>}>
      <div class="kpis">
        <Kpi label="Open quote value" value={money(open)} hint={`${n('open')} quotes awaiting a decision`} />
        <Kpi label="Follow-up due" value={due} tone={due ? 'warn' : 'neutral'} hint="Follow-up date passed" href="/ai/followups" />
        <Kpi label="Expiring in 7 days" value={expiring} tone={expiring ? 'warn' : 'neutral'} />
        <Kpi label="Win rate (90 days)" value={won90.total ? `${Math.round(((won90.n ?? 0) / won90.total) * 100)}%` : '—'} hint={`${won90.n ?? 0} accepted of ${won90.total} decided`} />
      </div>
      <Tabs active={tab} tabs={[
        { key: 'open', label: 'Open', count: n('open'), href: '/inbox/quotes?tab=open' },
        { key: 'draft', label: 'Drafts', count: n('draft'), href: '/inbox/quotes?tab=draft' },
        { key: 'accepted', label: 'Accepted', count: n('accepted'), href: '/inbox/quotes?tab=accepted' },
        { key: 'closed', label: 'Expired / declined', count: n('closed'), href: '/inbox/quotes?tab=closed' },
        { key: 'all', label: 'All', href: '/inbox/quotes?tab=all' },
      ]} />
      <Card class="flush">
        {rows.length ? (
          <div class="table-wrap">
            <table class="table">
              <thead><tr><th>Quote</th><th>Customer</th><th>Items</th><th class="num">Total</th><th>Status</th><th>Valid until</th><th>Follow-up</th><th>Outcome</th></tr></thead>
              <tbody>
                {rows.map((q) => (
                  <tr>
                    <td><a href={`/inbox/quotes/${q.id}`}><strong>{q.number}</strong></a><span class="sub">{q.sent_at ? `Sent ${fmtDate(q.sent_at)}` : 'Not sent'}</span></td>
                    <td><a href={`/customers/${q.customer_id}`}>{q.customer}</a><span class="sub">{q.company ?? ''}</span></td>
                    <td class="small" style="max-width:320px">{truncate(q.items, 110)}</td>
                    <td class="num">{money(q.total)}</td>
                    <td><Status s={q.status} /></td>
                    <td>{q.status === 'sent' ? <Due d={q.valid_until} /> : <span class="muted small">{fmtDate(q.valid_until)}</span>}</td>
                    <td class="small">{q.status === 'sent' ? (q.follow_up_at ? <><Due d={q.follow_up_at} /><span class="sub">{q.follow_up_count} sent</span></> : <span style="color:var(--warn)">No date</span>) : <span class="muted">{q.follow_up_count} sent</span>}</td>
                    <td class="small">
                      {q.order_number ? <a href={`/orders/${q.order_id}`}>{q.order_number}</a> : null}
                      {q.chase_stopped_reason ? <span class="sub">{q.chase_stopped_reason}</span> : null}
                      {q.conversation_id ? <span class="sub"><a href={`/inbox/${q.conversation_id}`}>Conversation</a></span> : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : <Empty>No quotes here.</Empty>}
      </Card>
    </Layout>
  );
}

function quotePage(c: Ctx, id: number) {
  const user = c.get('user');
  const q = get<any>(`SELECT q.*, u.name AS owner_name FROM quotes q LEFT JOIN users u ON u.id = q.created_by WHERE q.id = ?`, id);
  if (!q) return null;
  const cust = get<any>(`SELECT * FROM customers WHERE id = ?`, q.customer_id);
  const lines = all<any>(`SELECT ql.*, s.sku FROM quote_lines ql LEFT JOIN skus s ON s.id = ql.sku_id WHERE ql.quote_id = ?`, id);
  const opp = q.opportunity_id ? get<any>(`SELECT * FROM opportunities WHERE id = ?`, q.opportunity_id) : null;
  const orders = all<any>(`SELECT * FROM orders WHERE quote_id = ?`, id);
  // orders placed after the quote that contain quoted items but aren't linked (possible match)
  const possible = q.sent_at ? all<any>(
    `SELECT DISTINCT o.* FROM orders o JOIN order_lines l ON l.order_id = o.id WHERE o.customer_id = ? AND o.placed_at >= ? AND (o.quote_id IS NULL OR o.quote_id <> ?) AND l.sku_id IN (SELECT sku_id FROM quote_lines WHERE quote_id = ?)`,
    q.customer_id, q.sent_at, id, id,
  ) : [];
  const decisions = all<any>(`SELECT * FROM followup_decisions WHERE quote_id = ? ORDER BY created_at DESC`, id);
  const activity = activityFor('quote', id, 20);
  const canEdit = allowed(c, 'inbox', 'edit');
  const rate = q.subtotal ? q.tax / q.subtotal : 0;

  return (
    <Layout title={`Quote ${q.number}`} user={user} active="inbox" flash={c.get('flash')}
      subtitle={<><a href={`/customers/${cust.id}`}>{cust.name}</a>{cust.company ? ` · ${cust.company}` : ''} · prepared by {q.owner_name ?? '—'} · <a href="/inbox/quotes">← Quotes</a></>}
      actions={<Status s={q.status} />}>
      <div class="split">
        <div style="min-width:0">
          <Card title="Items" class="flush">
            <div class="table-wrap">
              <table class="table">
                <thead><tr><th>Item</th><th class="num">Qty</th><th class="num">Unit</th><th class="num">Line</th></tr></thead>
                <tbody>
                  {lines.map((l) => (
                    <tr><td>{l.sku_id ? <a href={`/inventory/skus/${l.sku_id}`}>{l.description}</a> : l.description}<span class="sub mono">{l.sku}</span></td><td class="num">{l.qty}</td><td class="num">{money(l.unit_price)}</td><td class="num">{money(l.qty * l.unit_price)}</td></tr>
                  ))}
                  <tr><td colspan={3} class="right muted">Subtotal</td><td class="num">{money(q.subtotal)}</td></tr>
                  <tr><td colspan={3} class="right muted">Tax ({(rate * 100).toFixed(rate * 100 % 1 ? 3 : 0)}%)</td><td class="num">{money(q.tax)}</td></tr>
                  <tr><td colspan={3} class="right"><strong>Total</strong></td><td class="num"><strong>{money(q.total)}</strong></td></tr>
                </tbody>
              </table>
            </div>
          </Card>

          <Card title="Did it turn into an order?">
            {orders.length ? (
              <ul class="list">{orders.map((o) => { const m = orderMoney(o.id); return <li><a href={`/orders/${o.id}`}><strong>{o.number}</strong></a> — {money(o.total)} on {fmtDate(o.placed_at)} · net received {money(m.net)} · bank <Status s={m.bank === 'n/a' ? null : m.bank} /></li>; })}</ul>
            ) : <p class="muted">No order references this quote.</p>}
            {possible.length ? (
              <div class="callout warn">
                <strong>Possible match not linked</strong>
                {possible.map((o) => <div><a href={`/orders/${o.id}`}>{o.number}</a> ({fmtDate(o.placed_at)}, {money(o.total)}) contains a quoted item. Follow-up Autopilot links these automatically when it runs.</div>)}
              </div>
            ) : null}
          </Card>

          <Card title="Follow-up history">
            {decisions.length ? (
              <ul class="list">{decisions.map((d) => <li><div class="row between"><strong>{DECISION_LABEL[d.decision as Decision] ?? d.decision}</strong><span><Status s={d.status} /> <When d={d.created_at} /></span></div><div class="small muted">{d.reason}</div></li>)}</ul>
            ) : <p class="muted small">No Autopilot decisions yet.</p>}
            {activity.length ? (
              <>
                <div class="section-title">Activity</div>
                <ul class="timeline">{activity.map((a) => <li><div>{a.user_name ?? 'System'} — {a.detail ?? a.action}</div><div class="when">{fmtDateTime(a.at)}</div></li>)}</ul>
              </>
            ) : null}
          </Card>
        </div>
        <div style="min-width:0">
          <Card title="Details">
            <table class="table compact">
              <tbody>
                <tr><td class="muted">Created</td><td>{fmtDateTime(q.created_at)}</td></tr>
                <tr><td class="muted">Sent</td><td>{q.sent_at ? fmtDateTime(q.sent_at) : 'Not sent'}</td></tr>
                <tr><td class="muted">Valid until</td><td>{q.valid_until ? <>{fmtDate(q.valid_until)} {q.status === 'sent' ? <Due d={q.valid_until} /> : null}</> : '—'}</td></tr>
                <tr><td class="muted">Follow-ups</td><td>{q.follow_up_count} sent{q.status === 'sent' && q.follow_up_at ? <> · next <Due d={q.follow_up_at} /></> : ''}</td></tr>
                {q.chase_stopped_reason ? <tr><td class="muted">Chase stopped</td><td>{q.chase_stopped_reason}</td></tr> : null}
                <tr><td class="muted">Conversation</td><td>{q.conversation_id ? <a href={`/inbox/${q.conversation_id}`}>Open thread</a> : '—'}</td></tr>
                <tr><td class="muted">Deal</td><td>{opp ? <><a href={`/crm/opportunities/${opp.id}`}>{opp.title}</a> <Status s={opp.stage} /></> : '—'}</td></tr>
              </tbody>
            </table>
          </Card>
          {canEdit ? (
            <Card title="Update">
              <div class="stack">
                {q.status === 'draft' ? (
                  <form method="post" action={`/inbox/quotes/${id}/send`} class="stack-form">
                    <select name="send_mode">
                      {q.conversation_id ? <option value="email">Email it in the conversation</option> : null}
                      <option value="mark">Mark as sent (phone / in person)</option>
                    </select>
                    <div><button class="btn primary">Send quote</button></div>
                  </form>
                ) : null}
                {q.status === 'sent' ? (
                  <>
                    <form method="post" action={`/inbox/quotes/${id}/follow-up`} class="row">
                      <input type="date" name="date" value={inputDate(q.follow_up_at)} style="flex:1" />
                      <button class="btn small">Set follow-up</button>
                    </form>
                    <form method="post" action={`/inbox/quotes/${id}/status`} class="stack-form">
                      <select name="status">
                        <option value="accepted">Accepted — customer is buying</option>
                        <option value="declined">Declined</option>
                        <option value="expired">Expired</option>
                      </select>
                      <input type="text" name="reason" placeholder="Reason / note (required for declined)" />
                      <div><button class="btn">Update status</button></div>
                    </form>
                  </>
                ) : null}
              </div>
            </Card>
          ) : null}
          <Card>
            <NewTaskForm entityType="quote" entityId={id} returnTo={`/inbox/quotes/${id}`} title={`${q.number}: `} />
          </Card>
        </div>
      </div>
    </Layout>
  );
}

// ───────────────────────── mutations

function mustEdit(c: Ctx) {
  if (!allowed(c, 'inbox', 'edit')) throw new Error('Your role can view the inbox but not change it.');
}
function loadConv(id: number) {
  const cv = get<any>(`SELECT * FROM conversations WHERE id = ?`, id);
  if (!cv) throw new Error('Conversation not found');
  return cv;
}

function createQuoteFromConversation(c: Ctx, convId: number, f: Record<string, string>): string {
  const user = c.get('user');
  const cv = loadConv(convId);
  const cust = get<any>(`SELECT * FROM customers WHERE id = ?`, cv.customer_id);
  const lines: Array<{ sku_id: number; description: string; qty: number; unit_price: number }> = [];
  for (let i = 0; i < 4; i++) {
    const skuId = num(f[`sku_${i}`]);
    if (!skuId) continue;
    const s = get<any>(`SELECT * FROM skus WHERE id = ?`, skuId);
    if (!s) continue;
    const qty = Math.max(1, Math.round(num(f[`qty_${i}`]) ?? 1));
    const price = num(f[`price_${i}`]);
    lines.push({ sku_id: s.id, description: s.name, qty, unit_price: price !== null && !Number.isNaN(price) ? price : s.price });
  }
  if (!lines.length) throw new Error('Choose at least one item for the quote.');
  const rate = Number(f.tax_rate ?? 0.13);
  const validDays = Math.max(1, Math.round(num(f.valid_days) ?? 30));
  const mode = f.send_mode === 'draft' || f.send_mode === 'mark' ? f.send_mode : 'email';
  const subtotal = round2(lines.reduce((s, l) => s + l.qty * l.unit_price, 0));
  const tax = round2(subtotal * rate);
  const total = round2(subtotal + tax);
  const number = nextQuoteNumber();
  const n = nowIso();
  const sending = mode !== 'draft';
  const followUp = atLocal(localDate(addDays(now(), 7)), 10).toISOString();

  // check email first so a blocked email doesn't leave a half-sent quote
  if (mode === 'email') {
    const g = contactGuard(cv.customer_id, { automated: false, commercial: false, conversationId: convId });
    if (!g.ok) throw new Error(`Can't email this quote: ${g.reason}. Choose “Mark as sent” if you gave it by phone.`);
  }

  let quoteId = 0;
  tx(() => {
    let oppId: number | null = cv.opportunity_id;
    if (oppId) {
      run(`UPDATE opportunities SET stage = CASE WHEN stage IN ('new','qualified') THEN 'quoted' ELSE stage END, value = ? WHERE id = ? AND stage NOT IN ('won','lost')`, subtotal, oppId);
    } else {
      oppId = insert('opportunities', {
        customer_id: cv.customer_id, title: `${first(cust.name)}${cust.company ? ` (${cust.company})` : ''} — ${lines[0].description}`, stage: sending ? 'quoted' : 'qualified', value: subtotal,
        owner_id: cv.assigned_to ?? user.id, source: titleCase(cv.channel), created_at: n, expected_close_at: addDays(now(), 14).toISOString(), next_step: `Decision on ${number}`,
      });
      update('conversations', convId, { opportunity_id: oppId });
      logActivity({ userId: user.id, entityType: 'opportunity', entityId: oppId, action: 'created', detail: `Opportunity created from conversation “${cv.subject}”`, customerId: cv.customer_id });
    }
    quoteId = insert('quotes', {
      number, customer_id: cv.customer_id, conversation_id: convId, opportunity_id: oppId, status: sending ? 'sent' : 'draft', subtotal, tax, total, created_by: user.id, created_at: n,
      sent_at: sending ? n : null, valid_until: addDays(now(), validDays).toISOString(), follow_up_at: sending ? followUp : null, follow_up_count: 0,
    });
    for (const l of lines) insert('quote_lines', { quote_id: quoteId, ...l });
    logActivity({ userId: user.id, entityType: 'quote', entityId: quoteId, action: sending ? 'sent' : 'created', detail: `${number} ${sending ? 'sent' : 'drafted'} — ${money(total)}`, customerId: cv.customer_id });
    if (sending) {
      update('conversations', convId, { next_follow_up_at: followUp, follow_up_note: `Check in on ${number}`, assigned_to: cv.assigned_to ?? user.id });
      if (mode === 'mark') update('conversations', convId, { waiting_on: 'customer' });
    }
  });
  if (mode === 'email') {
    const q = get<any>(`SELECT * FROM quotes WHERE id = ?`, quoteId);
    const qLines = all<any>(`SELECT * FROM quote_lines WHERE quote_id = ?`, quoteId);
    const res = queueEmail({ conversationId: convId, customerId: cv.customer_id, subject: `Your SpeedyDrone quote ${number}`, body: quoteEmailBody(q, qLines, getUser(cv.assigned_to) ?? user, cust.name), mode: 'manual', createdBy: user.id, commercial: false });
    if (res.status === 'blocked') return `Quote ${number} saved, but the email was blocked: ${res.reason}`;
    supersedeProposals(convId);
  }
  return `Quote ${number} ${mode === 'draft' ? 'saved as draft' : mode === 'mark' ? 'marked as sent' : 'emailed to the customer'} — ${money(total)}. Follow-up ${sending ? `scheduled for ${fmtDate(followUp)}` : 'will be scheduled when it is sent'}.`;
}

// ───────────────────────── routes

export function register(app: App) {
  app.get('/inbox', (c) => {
    if (!allowed(c, 'inbox')) return c.html(<Forbidden user={c.get('user')} module="inbox" />, 403);
    return c.html(inboxPage(c));
  });

  app.get('/inbox/quotes', (c) => {
    if (!allowed(c, 'inbox')) return c.html(<Forbidden user={c.get('user')} module="inbox" />, 403);
    return c.html(quotesPage(c));
  });

  app.get('/inbox/quotes/:id{[0-9]+}', (c) => {
    if (!allowed(c, 'inbox')) return c.html(<Forbidden user={c.get('user')} module="inbox" />, 403);
    const page = quotePage(c, Number(c.req.param('id')));
    return page ? c.html(page) : c.notFound();
  });

  app.get('/inbox/:id{[0-9]+}', (c) => {
    if (!allowed(c, 'inbox')) return c.html(<Forbidden user={c.get('user')} module="inbox" />, 403);
    const page = conversationPage(c, Number(c.req.param('id')));
    return page ? c.html(page) : c.notFound();
  });

  app.post('/inbox/:id{[0-9]+}/assign', async (c) => {
    const id = Number(c.req.param('id'));
    const f = await formData(c);
    return act(c, () => {
      const user = c.get('user');
      mustEdit(c);
      const cv = loadConv(id);
      const ownerId = num(f.owner_id);
      if (!canAssignAny(user) && !(ownerId === user.id && !cv.assigned_to)) throw new Error('Only a manager can assign conversations to other people.');
      update('conversations', id, { assigned_to: ownerId });
      const name = ownerId ? getUser(ownerId)?.name : null;
      logActivity({ userId: user.id, entityType: 'conversation', entityId: id, action: 'assigned', detail: name ? `Assigned to ${name}` : 'Unassigned', customerId: cv.customer_id });
      return name ? `Assigned to ${name}.` : 'Unassigned.';
    });
  });

  app.post('/inbox/:id{[0-9]+}/reply', async (c) => {
    const id = Number(c.req.param('id'));
    const f = await formData(c);
    return act(c, () => {
      const user = c.get('user');
      mustEdit(c);
      const cv = loadConv(id);
      const draftId = num(f.draft_id);
      const subject = (f.subject ?? '').trim() || `Re: ${cv.subject}`;
      const body = (f.body ?? '').trim();
      if (f.action === 'discard') {
        if (draftId) run(`DELETE FROM messages WHERE id = ? AND conversation_id = ? AND status = 'draft'`, draftId, id);
        return 'Draft discarded.';
      }
      if (!body) throw new Error('Write a message first.');
      const saveDraft = () => {
        if (draftId) update('messages', draftId, { subject, body, sent_at: nowIso(), author_user_id: user.id });
        else insert('messages', { conversation_id: id, direction: 'out', author_user_id: user.id, subject, body, sent_at: nowIso(), status: 'draft' });
      };
      if (f.action === 'draft') {
        saveDraft();
        return 'Draft saved — not sent.';
      }
      const res = queueEmail({ conversationId: id, customerId: cv.customer_id, subject, body, mode: 'manual', createdBy: user.id, commercial: false });
      if (res.status === 'blocked') {
        saveDraft();
        throw new Error(`Not sent: ${res.reason}. Your text was kept as a draft.`);
      }
      tx(() => {
        if (draftId) run(`DELETE FROM messages WHERE id = ? AND status = 'draft'`, draftId);
        if (!cv.assigned_to) {
          update('conversations', id, { assigned_to: user.id });
          logActivity({ userId: user.id, entityType: 'conversation', entityId: id, action: 'assigned', detail: `Assigned to ${user.name} (replied)`, customerId: cv.customer_id });
        }
        // a person just wrote to the customer: move the follow-up clock so Autopilot doesn't chase right behind them
        const nextAt = f.follow_up ? atLocal(f.follow_up, 10).toISOString() : !cv.next_follow_up_at || cv.next_follow_up_at < nowIso() ? atLocal(localDate(addDays(now(), 7)), 10).toISOString() : cv.next_follow_up_at;
        update('conversations', id, { next_follow_up_at: nextAt, waiting_on: 'customer' });
        run(`UPDATE quotes SET follow_up_at = ? WHERE conversation_id = ? AND status = 'sent' AND (follow_up_at IS NULL OR follow_up_at < ?)`, nextAt, id, nowIso());
        supersedeProposals(id);
      });
      const nf = get<{ next_follow_up_at: string | null }>(`SELECT next_follow_up_at FROM conversations WHERE id = ?`, id)?.next_follow_up_at;
      return `Reply sent to the customer${transport() === 'log' ? ' (dry run — recorded, not delivered)' : ''}. Next follow-up: ${fmtDate(nf)}.`;
    });
  });

  app.post('/inbox/:id{[0-9]+}/note', async (c) => {
    const id = Number(c.req.param('id'));
    const f = await formData(c);
    return act(c, () => {
      const user = c.get('user');
      mustEdit(c);
      const cv = loadConv(id);
      if (!f.body?.trim()) throw new Error('The note is empty.');
      insert('messages', { conversation_id: id, direction: 'note', author_user_id: user.id, body: f.body.trim(), sent_at: nowIso(), status: 'sent' });
      logActivity({ userId: user.id, entityType: 'conversation', entityId: id, action: 'note', detail: `Note: ${truncate(f.body.trim(), 80)}`, customerId: cv.customer_id });
      return 'Note added.';
    });
  });

  app.post('/inbox/:id{[0-9]+}/waiting', async (c) => {
    const id = Number(c.req.param('id'));
    const f = await formData(c);
    return act(c, () => {
      mustEdit(c);
      const cv = loadConv(id);
      const w = ['us', 'customer', 'none'].includes(f.waiting_on) ? f.waiting_on : 'us';
      update('conversations', id, { waiting_on: w });
      logActivity({ userId: c.get('user').id, entityType: 'conversation', entityId: id, action: 'waiting_changed', detail: `Turn set to: ${w === 'us' ? 'ours' : w === 'customer' ? 'customer' : 'no one'}`, customerId: cv.customer_id });
      return 'Updated whose turn it is.';
    });
  });

  app.post('/inbox/:id{[0-9]+}/follow-up', async (c) => {
    const id = Number(c.req.param('id'));
    const f = await formData(c);
    return act(c, () => {
      mustEdit(c);
      const cv = loadConv(id);
      const at = f.date ? atLocal(f.date, 10).toISOString() : null;
      update('conversations', id, { next_follow_up_at: at, follow_up_note: f.note?.trim() || null });
      const q = get<any>(`SELECT id FROM quotes WHERE conversation_id = ? AND status = 'sent' ORDER BY sent_at DESC LIMIT 1`, id);
      if (q) update('quotes', q.id, { follow_up_at: at });
      logActivity({ userId: c.get('user').id, entityType: 'conversation', entityId: id, action: 'follow_up_set', detail: at ? `Follow-up set for ${fmtDate(at)}${f.note ? ` — ${f.note}` : ''}` : 'Follow-up date cleared', customerId: cv.customer_id });
      return at ? `Follow-up set for ${fmtDate(at)}.` : 'Follow-up date cleared.';
    });
  });

  app.post('/inbox/:id{[0-9]+}/close', async (c) => {
    const id = Number(c.req.param('id'));
    const f = await formData(c);
    return act(c, () => {
      mustEdit(c);
      const cv = loadConv(id);
      const reason = f.reason?.trim() || 'Closed';
      update('conversations', id, { status: 'closed', waiting_on: 'none', next_follow_up_at: null, closed_reason: reason });
      supersedeProposals(id);
      run(`UPDATE outbox SET status = 'cancelled', block_reason = 'Conversation closed' WHERE conversation_id = ? AND status = 'queued'`, id);
      logActivity({ userId: c.get('user').id, entityType: 'conversation', entityId: id, action: 'closed', detail: `Closed — ${reason}`, customerId: cv.customer_id });
      return 'Conversation closed.';
    });
  });

  app.post('/inbox/:id{[0-9]+}/reopen', async (c) => {
    const id = Number(c.req.param('id'));
    return act(c, () => {
      mustEdit(c);
      const cv = loadConv(id);
      update('conversations', id, { status: 'open', waiting_on: 'us', closed_reason: null });
      logActivity({ userId: c.get('user').id, entityType: 'conversation', entityId: id, action: 'reopened', detail: 'Reopened', customerId: cv.customer_id });
      return 'Conversation reopened (set to “our turn”).';
    });
  });

  app.post('/inbox/:id{[0-9]+}/autopilot', async (c) => {
    const id = Number(c.req.param('id'));
    return act(c, async () => {
      mustEdit(c);
      loadConv(id);
      const r = await runFollowups({ conversationIds: [id] });
      if (!r.created) return 'Autopilot checked this conversation: no new step needed right now (or the same proposal is already open).';
      return `Autopilot: ${r.applied ? 'applied a change, ' : ''}${r.autoSent ? 'sent a follow-up, ' : ''}${r.queued ? 'queued a follow-up for business hours, ' : ''}${r.proposed ? 'made a proposal for you, ' : ''}${r.blocked ? 'flagged a contact-rule block, ' : ''}`.replace(/, $/, '.');
    });
  });

  app.post('/inbox/:id{[0-9]+}/quote', async (c) => {
    const id = Number(c.req.param('id'));
    const f = await formData(c);
    return act(c, () => {
      mustEdit(c);
      return createQuoteFromConversation(c, id, f);
    });
  });

  app.post('/inbox/quotes/:id{[0-9]+}/send', async (c) => {
    const id = Number(c.req.param('id'));
    const f = await formData(c);
    return act(c, () => {
      const user = c.get('user');
      mustEdit(c);
      const q = get<any>(`SELECT * FROM quotes WHERE id = ?`, id);
      if (!q || q.status !== 'draft') throw new Error('Only draft quotes can be sent.');
      const validDays = q.valid_until && q.created_at ? Math.max(1, Math.round((new Date(q.valid_until).getTime() - new Date(q.created_at).getTime()) / 86_400_000)) : 30;
      const followUp = atLocal(localDate(addDays(now(), 7)), 10).toISOString();
      const cust = get<any>(`SELECT * FROM customers WHERE id = ?`, q.customer_id);
      if (f.send_mode === 'email') {
        if (!q.conversation_id) throw new Error('This quote has no conversation to email it in.');
        const g = contactGuard(q.customer_id, { automated: false, commercial: false, conversationId: q.conversation_id });
        if (!g.ok) throw new Error(`Can't email: ${g.reason}`);
      }
      update('quotes', id, { status: 'sent', sent_at: nowIso(), valid_until: addDays(now(), validDays).toISOString(), follow_up_at: followUp });
      if (q.opportunity_id) run(`UPDATE opportunities SET stage = 'quoted' WHERE id = ? AND stage IN ('new','qualified')`, q.opportunity_id);
      if (q.conversation_id) update('conversations', q.conversation_id, { next_follow_up_at: followUp, follow_up_note: `Check in on ${q.number}`, waiting_on: 'customer' });
      logActivity({ userId: user.id, entityType: 'quote', entityId: id, action: 'sent', detail: `${q.number} sent — ${money(q.total)}`, customerId: q.customer_id });
      if (f.send_mode === 'email') {
        const fresh = get<any>(`SELECT * FROM quotes WHERE id = ?`, id);
        const lines = all<any>(`SELECT * FROM quote_lines WHERE quote_id = ?`, id);
        queueEmail({ conversationId: q.conversation_id, customerId: q.customer_id, subject: `Your SpeedyDrone quote ${q.number}`, body: quoteEmailBody(fresh, lines, user, cust.name), mode: 'manual', createdBy: user.id, commercial: false });
        supersedeProposals(q.conversation_id);
      }
      return `${q.number} sent. Follow-up scheduled for ${fmtDate(followUp)}.`;
    });
  });

  app.post('/inbox/quotes/:id{[0-9]+}/follow-up', async (c) => {
    const id = Number(c.req.param('id'));
    const f = await formData(c);
    return act(c, () => {
      mustEdit(c);
      const q = get<any>(`SELECT * FROM quotes WHERE id = ?`, id);
      if (!q) throw new Error('Quote not found');
      const at = f.date ? atLocal(f.date, 10).toISOString() : null;
      update('quotes', id, { follow_up_at: at });
      if (q.conversation_id) update('conversations', q.conversation_id, { next_follow_up_at: at });
      logActivity({ userId: c.get('user').id, entityType: 'quote', entityId: id, action: 'follow_up_set', detail: at ? `${q.number}: follow-up ${fmtDate(at)}` : `${q.number}: follow-up cleared`, customerId: q.customer_id });
      return at ? `Follow-up set for ${fmtDate(at)}.` : 'Follow-up cleared.';
    });
  });

  app.post('/inbox/quotes/:id{[0-9]+}/status', async (c) => {
    const id = Number(c.req.param('id'));
    const f = await formData(c);
    return act(c, () => {
      mustEdit(c);
      const q = get<any>(`SELECT * FROM quotes WHERE id = ?`, id);
      if (!q) throw new Error('Quote not found');
      const status = ['accepted', 'declined', 'expired'].includes(f.status) ? f.status : null;
      if (!status) throw new Error('Pick a status.');
      const reason = f.reason?.trim();
      if (status === 'declined' && !reason) throw new Error('Record why the customer declined — it feeds Growth Results.');
      tx(() => {
        update('quotes', id, { status, follow_up_at: null, chase_stopped_reason: reason || (status === 'accepted' ? 'Accepted' : status === 'expired' ? 'Expired' : null) });
        if (q.opportunity_id) {
          if (status === 'accepted') run(`UPDATE opportunities SET stage = 'won', closed_at = ? WHERE id = ? AND stage NOT IN ('won','lost')`, nowIso(), q.opportunity_id);
          const otherOpen = get<{ n: number }>(`SELECT COUNT(*) n FROM quotes WHERE opportunity_id = ? AND id <> ? AND status IN ('sent','draft')`, q.opportunity_id, id)!.n;
          if (status === 'declined' && !otherOpen) run(`UPDATE opportunities SET stage = 'lost', closed_at = ?, lost_reason = ? WHERE id = ? AND stage NOT IN ('won','lost')`, nowIso(), reason, q.opportunity_id);
        }
        const convOpen = q.conversation_id ? get<{ n: number }>(`SELECT COUNT(*) n FROM quotes WHERE conversation_id = ? AND id <> ? AND status = 'sent'`, q.conversation_id, id)!.n : 0;
        if (q.conversation_id && status !== 'accepted' && !convOpen) update('conversations', q.conversation_id, { next_follow_up_at: null });
        if (q.conversation_id) run(`UPDATE followup_decisions SET status = 'superseded' WHERE quote_id = ? AND status = 'proposed'`, id);
        logActivity({ userId: c.get('user').id, entityType: 'quote', entityId: id, action: status, detail: `${q.number} marked ${status}${reason ? ` — ${reason}` : ''}`, customerId: q.customer_id });
      });
      return `${q.number} marked ${status}.${status === 'accepted' ? ' Remember to create the order in Shopify — it will link here when it syncs.' : ''}`;
    });
  });
}

export { localDate };
