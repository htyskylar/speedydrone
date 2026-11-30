/** @jsxImportSource hono/jsx */
// CRM & Work Boards — contacts, inquiries, quotes, opportunities, orders and owners strung together.
// Three views: the deal board, "who owns what", and the chain view that shows where a deal's links are missing.
import type { FC } from 'hono/jsx';
import type { App, Ctx } from '../http.ts';
import { allowed, act, formData, num, atLocal } from '../http.ts';
import { Layout, Forbidden } from '../ui/layout.tsx';
import { Card, Kpi, Badge, Status, Due, When, Person, Empty, Tabs, UserSelect } from '../ui/components.tsx';
import { NewTaskForm } from '../ui/taskform.tsx';
import { all, get, update, tx } from '../db/db.ts';
import { listUsers, getUser } from '../lib/auth.ts';
import { logActivity, activityFor } from '../lib/activity.ts';
import { now, nowIso, addDays, fmtDate, fmtDateTime, inputDate, dayDiff } from '../lib/time.ts';
import { money, moneyShort, truncate, titleCase } from '../lib/format.ts';
import { orderMoney } from '../domain/orders.ts';
import { STATUS_LABEL } from '../domain/tasks.ts';

const STAGES = ['new', 'qualified', 'quoted', 'negotiating', 'won', 'lost'] as const;
type Stage = (typeof STAGES)[number];
const STAGE_LABEL: Record<Stage, string> = { new: 'New', qualified: 'Qualified', quoted: 'Quoted', negotiating: 'Negotiating', won: 'Won (30 days)', lost: 'Lost (30 days)' };

/** Orders that belong to an opportunity: linked directly or through one of its quotes. */
function oppOrders(oppId: number) {
  return all<any>(`SELECT o.* FROM orders o WHERE o.opportunity_id = ? OR o.quote_id IN (SELECT id FROM quotes WHERE opportunity_id = ?) ORDER BY o.placed_at`, oppId, oppId);
}

function oppRows(f: { owner?: number | null; segment?: string }) {
  const w = [`(o.stage NOT IN ('won','lost') OR o.closed_at >= ?)`];
  const p: unknown[] = [addDays(now(), -30).toISOString()];
  if (f.owner === -1) w.push('o.owner_id IS NULL');
  else if (f.owner) { w.push('o.owner_id = ?'); p.push(f.owner); }
  if (f.segment) { w.push('c.segment = ?'); p.push(f.segment); }
  return all<any>(
    `SELECT o.*, c.name AS customer, c.company, c.segment, c.email_consent, c.do_not_contact, u.name AS owner_name,
       (SELECT q.id FROM quotes q WHERE q.opportunity_id = o.id ORDER BY q.created_at DESC LIMIT 1) AS quote_id,
       (SELECT q.number FROM quotes q WHERE q.opportunity_id = o.id ORDER BY q.created_at DESC LIMIT 1) AS quote_number,
       (SELECT q.status FROM quotes q WHERE q.opportunity_id = o.id ORDER BY q.created_at DESC LIMIT 1) AS quote_status,
       (SELECT q.valid_until FROM quotes q WHERE q.opportunity_id = o.id ORDER BY q.created_at DESC LIMIT 1) AS quote_valid,
       (SELECT cv.id FROM conversations cv WHERE cv.opportunity_id = o.id ORDER BY cv.created_at LIMIT 1) AS conv_id,
       (SELECT cv.waiting_on || '|' || cv.status FROM conversations cv WHERE cv.opportunity_id = o.id ORDER BY cv.created_at DESC LIMIT 1) AS conv_state
     FROM opportunities o JOIN customers c ON c.id = o.customer_id LEFT JOIN users u ON u.id = o.owner_id
     WHERE ${w.join(' AND ')} ORDER BY o.value DESC`,
    ...p,
  );
}

const Tile: FC<{ o: any; canEdit: boolean }> = ({ o, canEdit }) => {
  const age = dayDiff(o.created_at, now());
  const orders = o.stage === 'won' ? oppOrders(o.id) : [];
  return (
    <div class="tile">
      <div class="tile-title"><a href={`/crm/opportunities/${o.id}`}>{truncate(o.title, 70)}</a></div>
      <div class="small muted">{o.customer}{o.company ? ` · ${o.company}` : ''}</div>
      <div class="row between small" style="margin-top:4px">
        <strong class="num">{money(o.value)}</strong>
        <span class="muted">{age}d old</span>
      </div>
      <div class="row small" style="gap:4px;margin-top:4px">
        <Person name={o.owner_name} empty="No owner" />
        {o.quote_number ? <a href={`/inbox/quotes/${o.quote_id}`}><Badge tone={o.quote_status === 'sent' ? 'info' : o.quote_status === 'accepted' ? 'ok' : 'muted'}>{o.quote_number}</Badge></a> : null}
        {orders[0] ? <a href={`/orders/${orders[0].id}`}><Badge tone="ok">{orders[0].number}</Badge></a> : null}
        {o.conv_state?.startsWith('us|open') ? <Badge tone="bad">Customer waiting</Badge> : null}
      </div>
      {o.next_step && o.stage !== 'won' && o.stage !== 'lost' ? <div class="small" style="margin-top:4px">Next: {truncate(o.next_step, 70)}</div> : null}
      {o.lost_reason ? <div class="small muted" style="margin-top:4px">{o.lost_reason}</div> : null}
      {canEdit && o.stage !== 'won' && o.stage !== 'lost' ? (
        <form method="post" action={`/crm/opportunities/${o.id}/stage`} class="row" style="gap:4px;margin-top:6px">
          <select name="stage" style="flex:1;padding:3px 6px;font-size:12px">
            {STAGES.filter((s) => s !== 'lost').map((s) => <option value={s} selected={s === o.stage}>{titleCase(s)}</option>)}
          </select>
          <button class="btn small">Move</button>
        </form>
      ) : null}
    </div>
  );
};

function boardView(rows: any[], canEdit: boolean) {
  return (
    <div class="board">
      {STAGES.map((s) => {
        const items = rows.filter((r) => r.stage === s);
        return (
          <div class="col">
            <div class="col-head"><span>{STAGE_LABEL[s]}</span><span class="muted">{items.length} · {moneyShort(items.reduce((a, r) => a + (r.value ?? 0), 0))}</span></div>
            {items.map((o) => <Tile o={o} canEdit={canEdit} />)}
            {!items.length ? <div class="small muted">—</div> : null}
          </div>
        );
      })}
    </div>
  );
}

function ownersView() {
  const n = nowIso();
  const users = listUsers().filter((u) => ['owner', 'manager', 'sales'].includes(u.role));
  const row = (uid: number | null) => {
    const eq = uid === null ? 'IS NULL' : '= ?';
    const p = uid === null ? [] : [uid];
    const one = (sql: string, ...extra: unknown[]) => get<any>(sql, ...extra);
    return {
      waiting: one(`SELECT COUNT(*) n FROM conversations WHERE status = 'open' AND waiting_on = 'us' AND assigned_to ${eq}`, ...p).n,
      due: one(`SELECT COUNT(*) n FROM conversations WHERE status = 'open' AND waiting_on = 'customer' AND next_follow_up_at <= ? AND assigned_to ${eq}`, n, ...p).n,
      undated: one(`SELECT COUNT(*) n FROM conversations WHERE status = 'open' AND waiting_on = 'customer' AND next_follow_up_at IS NULL AND assigned_to ${eq}`, ...p).n,
      quotes: one(`SELECT COUNT(*) n, COALESCE(SUM(q.total),0) v FROM quotes q LEFT JOIN conversations cv ON cv.id = q.conversation_id WHERE q.status = 'sent' AND COALESCE(cv.assigned_to, q.created_by) ${eq}`, ...p),
      opps: one(`SELECT COUNT(*) n, COALESCE(SUM(value),0) v FROM opportunities WHERE stage NOT IN ('won','lost') AND owner_id ${eq}`, ...p),
      won: one(`SELECT COUNT(*) n, COALESCE(SUM(value),0) v FROM opportunities WHERE stage = 'won' AND closed_at >= ? AND owner_id ${eq}`, addDays(now(), -30).toISOString(), ...p),
      overdue: uid === null ? one(`SELECT COUNT(*) n FROM tasks WHERE owner_id IS NULL AND status IN ('todo','in_progress','blocked','returned')`).n : one(`SELECT COUNT(*) n FROM tasks WHERE owner_id = ? AND status IN ('todo','in_progress','blocked','returned') AND due_at < ?`, uid, n).n,
    };
  };
  const rows = [...users.map((u) => ({ u, r: row(u.id) })), { u: null as any, r: row(null) }];
  return (
    <Card class="flush" title="Who owns what" sub="Each number links to the work behind it. The last row is work nobody owns.">
      <div class="table-wrap">
        <table class="table">
          <thead><tr><th>Person</th><th class="num">Customers waiting on them</th><th class="num">Follow-ups due</th><th class="num">No follow-up date</th><th class="num">Open quotes</th><th class="num">Open deals</th><th class="num">Won (30d)</th><th class="num">{'Overdue tasks'}</th></tr></thead>
          <tbody>
            {rows.map(({ u, r }) => (
              <tr class={!u && (r.waiting || r.opps.n) ? 'row-bad' : r.waiting ? 'row-warn' : ''}>
                <td>{u ? <><Person name={u.name} /><span class="sub">{u.title}</span></> : <strong style="color:var(--bad)">Nobody (unassigned)</strong>}</td>
                <td class="num"><a href={u ? `/inbox?tab=us&owner=${u.id}` : '/inbox?tab=unassigned'} style={r.waiting ? 'color:var(--bad);font-weight:700' : ''}>{r.waiting}</a></td>
                <td class="num">{u ? <a href={`/inbox?tab=due&owner=${u.id}`}>{r.due}</a> : r.due}</td>
                <td class="num" style={r.undated ? 'color:var(--warn);font-weight:600' : ''}>{r.undated}</td>
                <td class="num">{r.quotes.n}<span class="sub">{money(r.quotes.v)}</span></td>
                <td class="num">{r.opps.n}<span class="sub">{money(r.opps.v)}</span></td>
                <td class="num">{r.won.n}<span class="sub">{money(r.won.v)}</span></td>
                <td class="num">{u ? <a href={`/tasks?owner=${u.id}`} style={r.overdue ? 'color:var(--bad);font-weight:700' : ''}>{r.overdue}</a> : <a href="/tasks?owner=none">{r.overdue} unowned</a>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Card>
  );
}

/** For each deal: contact → inquiry → quote → deal → order → cash, and the first missing link. */
function chainView(rows: any[]) {
  const cells = rows.map((o) => {
    const orders = oppOrders(o.id);
    const order = orders[orders.length - 1];
    const m = order ? orderMoney(order.id) : null;
    const [waiting, convStatus] = (o.conv_state ?? '').split('|');
    let gap: { text: string; tone: 'bad' | 'warn' | 'ok' | 'muted' } = { text: 'Complete', tone: 'ok' };
    if (o.stage === 'lost') gap = { text: `Lost — ${o.lost_reason ?? 'no reason recorded'}`, tone: 'muted' };
    else if (!o.owner_id) gap = { text: 'No owner', tone: 'bad' };
    else if (waiting === 'us' && convStatus === 'open') gap = { text: 'Customer is waiting on us', tone: 'bad' };
    else if (o.stage === 'won' && !order) gap = { text: 'Won, but no order linked', tone: 'warn' };
    else if (order && m && m.bank === 'missing') gap = { text: 'Money not found in bank', tone: 'bad' };
    else if (order && m && m.bank === 'awaiting_feed') gap = { text: 'Waiting for bank feed', tone: 'warn' };
    else if (o.stage !== 'won' && (o.quote_status === 'expired' || (o.quote_status === 'sent' && o.quote_valid && o.quote_valid < nowIso()))) gap = { text: 'Quote expired — re-quote or close', tone: 'warn' };
    else if (['quoted', 'negotiating'].includes(o.stage) && !o.quote_number) gap = { text: 'No quote on record', tone: 'warn' };
    else if (!o.conv_id && o.stage !== 'won') gap = { text: 'No conversation linked', tone: 'warn' };
    else if (o.stage !== 'won' && o.stage !== 'lost') gap = { text: o.next_step ? `Next: ${o.next_step}` : 'No next step written', tone: o.next_step ? 'ok' : 'warn' };
    return { o, order, m, waiting, convStatus, gap };
  });
  const dash = <span class="muted">—</span>;
  return (
    <Card class="flush" title="Deal chains" sub="Follow one deal across systems. The last column names the first link that's missing or stuck.">
      <div class="table-wrap">
        <table class="table">
          <thead><tr><th>Contact</th><th>Inquiry</th><th>Quote</th><th>Deal</th><th>Order</th><th>Cash</th><th>Owner</th><th>Gap</th></tr></thead>
          <tbody>
            {cells.map(({ o, order, m, waiting, convStatus, gap }) => (
              <tr class={gap.tone === 'bad' ? 'row-bad' : gap.tone === 'warn' ? 'row-warn' : ''}>
                <td><a href={`/customers/${o.customer_id}`}>{o.customer}</a><span class="sub">{o.do_not_contact ? 'Do not contact' : titleCase(o.email_consent)}</span></td>
                <td>{o.conv_id ? <><a href={`/inbox/${o.conv_id}`}>Thread</a><span class="sub">{convStatus === 'closed' ? 'closed' : waiting === 'us' ? 'our turn' : waiting === 'customer' ? 'their turn' : '—'}</span></> : dash}</td>
                <td>{o.quote_number ? <><a href={`/inbox/quotes/${o.quote_id}`}>{o.quote_number}</a><span class="sub">{o.quote_status}</span></> : dash}</td>
                <td><a href={`/crm/opportunities/${o.id}`}>{truncate(o.title, 40)}</a><span class="sub"><Status s={o.stage} /> {money(o.value)}</span></td>
                <td>{order ? <><a href={`/orders/${order.id}`}>{order.number}</a><span class="sub">{money(order.total)}</span></> : dash}</td>
                <td>{m ? (m.bank === 'n/a' ? <span class="small muted">no payment</span> : <><Status s={m.bank} label={m.bank === 'awaiting_feed' ? 'Awaiting feed' : undefined} /><span class="sub">net {money(m.net)}</span></>) : dash}</td>
                <td><Person name={o.owner_name} empty="No owner" /></td>
                <td><Badge tone={gap.tone}>{truncate(gap.text, 50)}</Badge></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Card>
  );
}

function crmPage(c: Ctx) {
  const user = c.get('user');
  const view = ['board', 'owners', 'chain'].includes(c.req.query('view') ?? '') ? c.req.query('view')! : 'board';
  const ownerQ = c.req.query('owner') ?? '';
  const owner = ownerQ === 'none' ? -1 : ownerQ === 'me' ? user.id : num(ownerQ);
  const segment = c.req.query('segment') ?? '';
  const rows = oppRows({ owner, segment });
  const open = rows.filter((r) => !['won', 'lost'].includes(r.stage));
  const won = rows.filter((r) => r.stage === 'won');
  const closed90 = get<any>(`SELECT SUM(stage = 'won') w, COUNT(*) n, AVG(julianday(closed_at) - julianday(created_at)) days FROM opportunities WHERE stage IN ('won','lost') AND closed_at >= ?`, addDays(now(), -90).toISOString());
  const users = listUsers().filter((u) => ['owner', 'manager', 'sales'].includes(u.role));
  const canEdit = allowed(c, 'crm', 'edit');
  const qs = (v: string) => `/crm?view=${v}${ownerQ ? `&owner=${ownerQ}` : ''}${segment ? `&segment=${segment}` : ''}`;

  return (
    <Layout title="CRM & Work Boards" user={user} active="crm" flash={c.get('flash')} wide
      subtitle="Contacts, inquiries, quotes, opportunities, orders and owners in one place — so a deal can be followed end to end.">
      <div class="kpis">
        <Kpi label="Open pipeline" value={money(open.reduce((s, r) => s + (r.value ?? 0), 0))} hint={`${open.length} open deals`} />
        <Kpi label="Won (30 days)" value={money(won.reduce((s, r) => s + (r.value ?? 0), 0))} hint={`${won.length} deals`} tone="ok" />
        <Kpi label="Win rate (90 days)" value={closed90?.n ? `${Math.round(((closed90.w ?? 0) / closed90.n) * 100)}%` : '—'} hint={closed90?.n ? `${closed90.w ?? 0} won of ${closed90.n} closed` : ''} />
        <Kpi label="Avg. days to close" value={closed90?.days ? Math.round(closed90.days) : '—'} hint="Won or lost, last 90 days" />
        <Kpi label="Deals without an owner" value={open.filter((r) => !r.owner_id).length} tone={open.some((r) => !r.owner_id) ? 'bad' : 'ok'} href={`/crm?view=chain&owner=none`} />
      </div>
      <Tabs active={view} tabs={[
        { key: 'board', label: 'Deal board', href: qs('board') },
        { key: 'chain', label: 'Deal chains', href: qs('chain') },
        { key: 'owners', label: 'Who owns what', href: `/crm?view=owners` },
      ]} />
      {view !== 'owners' ? (
        <form class="filters" method="get" action="/crm">
          <input type="hidden" name="view" value={view} />
          <select name="owner">
            <option value="">Any owner</option>
            <option value="me" selected={ownerQ === 'me'}>Mine</option>
            <option value="none" selected={ownerQ === 'none'}>No owner</option>
            {users.map((u) => <option value={u.id} selected={ownerQ === String(u.id)}>{u.name}</option>)}
          </select>
          <select name="segment">
            <option value="">All segments</option>
            {['consumer', 'prosumer', 'enterprise', 'agriculture', 'public_safety'].map((s) => <option value={s} selected={segment === s}>{titleCase(s)}</option>)}
          </select>
          <button class="btn">Filter</button>
        </form>
      ) : null}
      {view === 'board' ? boardView(rows, canEdit) : view === 'owners' ? ownersView() : chainView(rows)}
    </Layout>
  );
}

// ───────────────────────── opportunity detail

function oppPage(c: Ctx, id: number) {
  const user = c.get('user');
  const o = get<any>(`SELECT o.*, u.name AS owner_name FROM opportunities o LEFT JOIN users u ON u.id = o.owner_id WHERE o.id = ?`, id);
  if (!o) return null;
  const cust = get<any>(`SELECT * FROM customers WHERE id = ?`, o.customer_id);
  const convs = all<any>(`SELECT cv.*, u.name AS owner_name FROM conversations cv LEFT JOIN users u ON u.id = cv.assigned_to WHERE cv.opportunity_id = ? ORDER BY cv.created_at`, id);
  const quotes = all<any>(`SELECT q.*, (SELECT GROUP_CONCAT(ql.qty || '× ' || ql.description, '; ') FROM quote_lines ql WHERE ql.quote_id = q.id) AS items FROM quotes q WHERE q.opportunity_id = ? ORDER BY q.created_at`, id);
  const orders = oppOrders(id).map((x) => ({ ...x, m: orderMoney(x.id) }));
  const tasks = all<any>(`SELECT t.*, u.name AS owner_name FROM tasks t LEFT JOIN users u ON u.id = t.owner_id WHERE (t.entity_type = 'opportunity' AND t.entity_id = ?) OR (t.entity_type = 'quote' AND t.entity_id IN (SELECT id FROM quotes WHERE opportunity_id = ?)) OR (t.entity_type = 'conversation' AND t.entity_id IN (SELECT id FROM conversations WHERE opportunity_id = ?)) ORDER BY t.status = 'done', t.due_at`, id, id, id);
  const activity = activityFor('opportunity', id, 20);
  const canEdit = allowed(c, 'crm', 'edit');
  const users = listUsers().filter((u) => ['owner', 'manager', 'sales'].includes(u.role));
  const cash = orders.reduce((s, x) => s + (x.m.bank === 'matched' ? x.m.net : 0), 0);

  const step = (label: string, done: boolean, body: any) => (
    <div class={`state ${done ? 'yes' : ''}`}><div class="state-k">{label}</div><div class="small" style="margin-top:4px">{body}</div></div>
  );

  return (
    <Layout title={o.title} user={user} active="crm" flash={c.get('flash')}
      subtitle={<><a href={`/customers/${cust.id}`}>{cust.name}</a>{cust.company ? ` · ${cust.company}` : ''} · {titleCase(cust.segment)} · opened {fmtDate(o.created_at)} · <a href="/crm">← CRM</a></>}
      actions={<><Status s={o.stage} /><strong class="num">{money(o.value)}</strong></>}>
      <Card title="The chain">
        <div class="grid-3" style="grid-template-columns:repeat(auto-fit,minmax(150px,1fr))">
          {step('Contact', true, <><a href={`/customers/${cust.id}`}>{cust.name}</a><div class="muted">{cust.do_not_contact ? 'Do not contact' : titleCase(cust.email_consent)}</div></>)}
          {step('Inquiry', convs.length > 0, convs.length ? convs.map((cv) => <div><a href={`/inbox/${cv.id}`}>{truncate(cv.subject, 40)}</a> <span class="muted">{cv.status === 'closed' ? 'closed' : cv.waiting_on === 'us' ? '— our turn' : '— their turn'}</span></div>) : <span class="muted">No conversation linked</span>)}
          {step('Quote', quotes.length > 0, quotes.length ? quotes.map((q) => <div><a href={`/inbox/quotes/${q.id}`}>{q.number}</a> <span class="muted">{q.status}</span></div>) : <span class="muted">No quote</span>)}
          {step('Deal', o.stage === 'won', <><Status s={o.stage} />{o.next_step ? <div class="muted">Next: {o.next_step}</div> : null}</>)}
          {step('Order', orders.length > 0, orders.length ? orders.map((x) => <div><a href={`/orders/${x.id}`}>{x.number}</a> {money(x.total)}</div>) : <span class="muted">No order</span>)}
          {step('Cash in bank', cash > 0, orders.length ? orders.map((x) => <div><Status s={x.m.bank === 'n/a' ? null : x.m.bank} label={x.m.bank === 'awaiting_feed' ? 'Awaiting feed' : undefined} /> net {money(x.m.net)}</div>) : <span class="muted">—</span>)}
        </div>
      </Card>

      <div class="split">
        <div style="min-width:0">
          <Card title={`Quotes (${quotes.length})`} class="flush">
            {quotes.length ? (
              <div class="table-wrap"><table class="table">
                <thead><tr><th>Quote</th><th>Items</th><th class="num">Total</th><th>Status</th><th>Follow-up</th></tr></thead>
                <tbody>
                  {quotes.map((q) => (
                    <tr>
                      <td><a href={`/inbox/quotes/${q.id}`}><strong>{q.number}</strong></a><span class="sub">{q.sent_at ? `Sent ${fmtDate(q.sent_at)}` : 'Draft'}</span></td>
                      <td class="small">{truncate(q.items, 120)}</td>
                      <td class="num">{money(q.total)}</td>
                      <td><Status s={q.status} />{q.chase_stopped_reason ? <span class="sub">{q.chase_stopped_reason}</span> : null}</td>
                      <td class="small">{q.status === 'sent' ? <><Due d={q.follow_up_at} /><span class="sub">{q.follow_up_count} sent</span></> : <span class="muted">—</span>}</td>
                    </tr>
                  ))}
                </tbody>
              </table></div>
            ) : <Empty>No quotes — create one from the conversation.</Empty>}
          </Card>

          <Card title={`Orders (${orders.length})`} class="flush">
            {orders.length ? (
              <div class="table-wrap"><table class="table">
                <thead><tr><th>Order</th><th class="num">Total</th><th class="num">Paid</th><th class="num">Refunded</th><th class="num">Net</th><th>Bank</th></tr></thead>
                <tbody>
                  {orders.map((x) => (
                    <tr><td><a href={`/orders/${x.id}`}><strong>{x.number}</strong></a><span class="sub">{fmtDate(x.placed_at)} · {x.channel}</span></td><td class="num">{money(x.total)}</td><td class="num">{money(x.m.paid)}</td><td class="num">{x.m.refunded ? money(x.m.refunded) : '—'}</td><td class="num"><strong>{money(x.m.net)}</strong></td><td><Status s={x.m.bank === 'n/a' ? null : x.m.bank} /></td></tr>
                  ))}
                </tbody>
              </table></div>
            ) : <Empty>No order linked yet.</Empty>}
          </Card>

          <Card title="Activity">
            {activity.length ? <ul class="timeline">{activity.map((a) => <li><div><strong>{a.user_name ?? 'System'}</strong> — {a.detail ?? a.action}</div><div class="when">{fmtDateTime(a.at)}</div></li>)}</ul> : <Empty />}
          </Card>
        </div>
        <div style="min-width:0">
          <Card title="Deal">
            <table class="table compact">
              <tbody>
                <tr><td class="muted">Owner</td><td><Person name={o.owner_name} empty="No owner" /></td></tr>
                <tr><td class="muted">Source</td><td>{o.source ?? '—'}</td></tr>
                <tr><td class="muted">Expected close</td><td>{o.stage === 'won' || o.stage === 'lost' ? fmtDate(o.expected_close_at) : <Due d={o.expected_close_at} />}</td></tr>
                {o.closed_at ? <tr><td class="muted">Closed</td><td>{fmtDate(o.closed_at)}</td></tr> : null}
                {o.lost_reason ? <tr><td class="muted">Lost because</td><td>{o.lost_reason}</td></tr> : null}
              </tbody>
            </table>
            {canEdit ? (
              <form method="post" action={`/crm/opportunities/${id}/update`} class="stack-form" style="margin-top:10px">
                <label class="field">Stage
                  <select name="stage">{STAGES.map((s) => <option value={s} selected={s === o.stage}>{titleCase(s)}</option>)}</select>
                </label>
                <label class="field">If lost, why? <span class="hint">required when marking lost</span><input type="text" name="lost_reason" value={o.lost_reason ?? ''} /></label>
                <label class="field">Owner<UserSelect name="owner_id" users={users} value={o.owner_id} noneLabel="— No owner —" /></label>
                <label class="field">Value (CAD)<input type="number" step="0.01" name="value" value={String(o.value ?? '')} /></label>
                <label class="field">Expected close<input type="date" name="expected_close" value={inputDate(o.expected_close_at)} /></label>
                <label class="field">Next step<input type="text" name="next_step" value={o.next_step ?? ''} placeholder="What happens next, and who does it" /></label>
                <div><button class="btn primary">Save</button></div>
              </form>
            ) : null}
          </Card>
          <Card title={`Tasks (${tasks.length})`}>
            {tasks.length ? (
              <ul class="list">
                {tasks.map((t) => <li><a href={`/tasks/${t.id}`} class="item-title">{t.title}</a><div class="item-meta"><Status s={t.status} label={STATUS_LABEL[t.status as keyof typeof STATUS_LABEL]} /><Person name={t.owner_name} /><Due d={t.due_at} done={t.status === 'done'} /></div></li>)}
              </ul>
            ) : <p class="muted small">No tasks.</p>}
            <NewTaskForm entityType="opportunity" entityId={id} returnTo={`/crm/opportunities/${id}`} ownerId={o.owner_id} />
          </Card>
        </div>
      </div>
    </Layout>
  );
}

function applyStage(c: Ctx, id: number, stage: string, lostReason?: string) {
  const o = get<any>(`SELECT * FROM opportunities WHERE id = ?`, id);
  if (!o) throw new Error('Opportunity not found');
  if (!STAGES.includes(stage as Stage)) throw new Error('Unknown stage');
  if (stage === o.stage) return false;
  if (stage === 'lost' && !lostReason?.trim()) throw new Error('Say why the deal was lost — it feeds Growth Results.');
  tx(() => {
    const patch: Record<string, unknown> = { stage };
    if (stage === 'won' || stage === 'lost') patch.closed_at = nowIso();
    else patch.closed_at = null;
    patch.lost_reason = stage === 'lost' ? lostReason!.trim() : null;
    update('opportunities', id, patch);
    if (stage === 'won' || stage === 'lost') {
      for (const q of all<any>(`SELECT id FROM quotes WHERE opportunity_id = ? AND status = 'sent'`, id)) {
        update('quotes', q.id, { status: stage === 'won' ? 'accepted' : 'declined', follow_up_at: null, chase_stopped_reason: stage === 'won' ? 'Deal won' : `Deal lost — ${lostReason}` });
      }
      for (const cv of all<any>(`SELECT id FROM conversations WHERE opportunity_id = ? AND status = 'open' AND waiting_on = 'customer'`, id)) update('conversations', cv.id, { next_follow_up_at: null });
    }
    logActivity({ userId: c.get('user').id, entityType: 'opportunity', entityId: id, action: 'stage_changed', detail: `${o.title}: ${o.stage} → ${stage}${stage === 'lost' ? ` (${lostReason})` : ''}`, customerId: o.customer_id });
  });
  return true;
}

export function register(app: App) {
  app.get('/crm', (c) => {
    if (!allowed(c, 'crm')) return c.html(<Forbidden user={c.get('user')} module="crm" />, 403);
    return c.html(crmPage(c));
  });

  app.get('/crm/opportunities/:id{[0-9]+}', (c) => {
    if (!allowed(c, 'crm')) return c.html(<Forbidden user={c.get('user')} module="crm" />, 403);
    const page = oppPage(c, Number(c.req.param('id')));
    return page ? c.html(page) : c.notFound();
  });

  app.post('/crm/opportunities/:id{[0-9]+}/stage', async (c) => {
    const id = Number(c.req.param('id'));
    const f = await formData(c);
    return act(c, () => {
      if (!allowed(c, 'crm', 'edit')) throw new Error('Your role cannot change deals.');
      if (f.stage === 'lost') throw new Error('Open the deal to mark it lost — a reason is required.');
      return applyStage(c, id, f.stage) ? `Moved to ${titleCase(f.stage)}.` : 'No change.';
    });
  });

  app.post('/crm/opportunities/:id{[0-9]+}/update', async (c) => {
    const id = Number(c.req.param('id'));
    const f = await formData(c);
    return act(c, () => {
      if (!allowed(c, 'crm', 'edit')) throw new Error('Your role cannot change deals.');
      const o = get<any>(`SELECT * FROM opportunities WHERE id = ?`, id);
      if (!o) throw new Error('Opportunity not found');
      const stageChanged = applyStage(c, id, f.stage, f.lost_reason);
      const patch: Record<string, unknown> = {};
      const ownerId = num(f.owner_id);
      if (ownerId !== o.owner_id) patch.owner_id = ownerId;
      const value = num(f.value);
      if (value !== null && !Number.isNaN(value) && value !== o.value) patch.value = value;
      const ec = f.expected_close ? atLocal(f.expected_close, 17).toISOString() : null;
      if (ec && ec !== o.expected_close_at) patch.expected_close_at = ec;
      const ns = f.next_step?.trim() || null;
      if (ns !== o.next_step) patch.next_step = ns;
      if (Object.keys(patch).length) {
        update('opportunities', id, patch);
        const parts = [patch.owner_id !== undefined ? `owner → ${ownerId ? getUser(ownerId)?.name : 'none'}` : null, patch.value !== undefined ? `value → ${money(value)}` : null, patch.expected_close_at ? `expected close → ${fmtDate(ec)}` : null, patch.next_step !== undefined ? `next step → ${ns ?? '—'}` : null].filter(Boolean);
        logActivity({ userId: c.get('user').id, entityType: 'opportunity', entityId: id, action: 'updated', detail: `${o.title}: ${parts.join('; ')}`, customerId: o.customer_id });
      }
      return stageChanged || Object.keys(patch).length ? 'Deal updated.' : 'No change.';
    });
  });
}

export { When };
