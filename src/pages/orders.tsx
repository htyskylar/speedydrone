/** @jsxImportSource hono/jsx */
// Orders & Cash — orders, payments, refunds, bank matching, shipping and after-sales notes in one place.
// Order amount, money received, refunds and "is it really in the bank?" are always shown separately.
import type { FC } from 'hono/jsx';
import type { App, Ctx } from '../http.ts';
import { allowed, act, formData, setFlash, back } from '../http.ts';
import { Layout, Forbidden } from '../ui/layout.tsx';
import { Card, Kpi, Badge, Status, Empty, When, Person, Tabs, Due, EntityLink } from '../ui/components.tsx';
import { NewTaskForm } from '../ui/taskform.tsx';
import { all, get, insert, update, run, tx } from '../db/db.ts';
import { money, truncate, titleCase, round2 } from '../lib/format.ts';
import { fmtDate, fmtDateTime, nowIso, now, addDays } from '../lib/time.ts';
import { logActivity } from '../lib/activity.ts';
import { listTasks, STATUS_LABEL } from '../domain/tasks.ts';
import { source } from '../domain/dataHealth.ts';
import {
  listOrders, orderMoney, channelsToday, financeQueue, unmatchedBankLines, paymentBankState, refundBankState,
  type BankState, type OrderMoney,
} from '../domain/orders.ts';

const BANK_LABEL: Record<BankState, string> = { matched: 'In bank', awaiting_feed: 'Awaiting bank feed', missing: 'Missing in bank', 'n/a': '—' };
const BANK_TONE: Record<BankState, 'ok' | 'warn' | 'bad' | 'muted'> = { matched: 'ok', awaiting_feed: 'warn', missing: 'bad', 'n/a': 'muted' };

const BankBadge: FC<{ s: BankState; note?: string }> = ({ s, note }) => <Badge tone={BANK_TONE[s]} title={note}>{BANK_LABEL[s]}</Badge>;

const CHANNEL_LABEL: Record<string, string> = { online: 'Online', store: 'Store', phone: 'Phone', b2b: 'B2B' };

function deny(c: Ctx, msg = 'Your role can’t do that here.') {
  setFlash(c, 'error', msg);
  return back(c);
}

const KM: FC<{ n: number }> = ({ n }) => <span style="font-size:19px;white-space:nowrap">{money(n)}</span>;

const MoneyCells: FC<{ m: OrderMoney }> = ({ m }) => (
  <>
    <td class="num">{money(m.total)}</td>
    <td class="num">{money(m.paid)}</td>
    <td class="num">{m.refunded ? <span style="color:var(--bad)">−{money(m.refunded).replace('CAD ', '')}</span> : <span class="muted">—</span>}</td>
    <td class="num"><strong>{money(m.net)}</strong></td>
  </>
);

export function register(app: App) {
  // ───────── list
  app.get('/orders', (c) => {
    const user = c.get('user');
    if (!allowed(c, 'orders')) return c.html(<Forbidden user={user} module="orders" />, 403);
    const tab = c.req.query('filter') ?? 'all';
    const q = c.req.query('q') ?? '';
    const channel = c.req.query('channel') ?? '';
    const channels = channelsToday();
    const bankSrc = source('bank_feed');
    const finance = financeQueue();
    const unmatched = unmatchedBankLines();
    const refundCount = get<{ n: number }>(`SELECT COUNT(*) n FROM refunds`)!.n;
    const refundOpen = get<{ n: number }>(`SELECT COUNT(*) n FROM refunds WHERE status IN ('requested','verified')`)!.n;
    const unfulfilled = get<{ n: number }>(`SELECT COUNT(*) n FROM orders WHERE fulfillment_status IN ('unfulfilled','ready_for_pickup')`)!.n;

    let rows = tab === 'refunds' ? [] : tab === 'finance' ? finance : listOrders({ q, filter: tab === 'unfulfilled' ? 'unfulfilled' : undefined, limit: 200 });
    if (q && tab === 'finance') rows = rows.filter((r) => `${r.number} ${r.customer_name ?? ''}`.toLowerCase().includes(q.toLowerCase()));
    if (channel) rows = rows.filter((r) => r.channel === channel);

    // 30-day totals
    const since = addDays(now(), -30).toISOString();
    const recent = listOrders({ limit: 2000 }).filter((r) => r.placed_at >= since);
    const booked = round2(recent.reduce((s, r) => s + r.money.total, 0));
    const refunded = round2(recent.reduce((s, r) => s + r.money.refunded, 0));
    const net = round2(recent.reduce((s, r) => s + r.money.net, 0));
    const inBank = round2(recent.filter((r) => r.money.bank === 'matched').reduce((s, r) => s + r.money.net, 0));

    const refunds = tab === 'refunds'
      ? all<any>(`SELECT r.*, o.number, o.id AS oid, c.name AS customer, rq.name AS requested_name, vb.name AS verified_name FROM refunds r JOIN orders o ON o.id = r.order_id LEFT JOIN customers c ON c.id = o.customer_id LEFT JOIN users rq ON rq.id = r.requested_by LEFT JOIN users vb ON vb.id = r.verified_by ORDER BY CASE r.status WHEN 'requested' THEN 0 WHEN 'verified' THEN 1 ELSE 2 END, r.requested_at DESC`)
      : [];
    const tabHref = (f: string) => `/orders?filter=${f}${q ? `&q=${encodeURIComponent(q)}` : ''}`;

    return c.html(
      <Layout
        title="Orders & Cash"
        user={user}
        active="orders"
        flash={c.get('flash')}
        subtitle="Orders, payments, refunds, bank matching and shipping. Order amount, money received, refunds and what the bank confirms are shown separately — so you can see exactly which step still needs finance."
      >
        <div class="kpis">
          {channels.map((ch) => (
            <Kpi label={`Today · ${ch.label}`} value={<span style="font-size:19px;white-space:nowrap">{`${ch.orders} · ${money(ch.revenue)}`}</span>} tone={ch.trustworthy ? 'neutral' : 'warn'} hint={ch.verdict} />
          ))}
        </div>
        <div class="kpis">
          <Kpi label="Booked (30 days)" value={<KM n={booked} />} hint={`${recent.length} orders`} />
          <Kpi label="Refunded (30 days)" value={<KM n={refunded} />} tone={refunded ? 'warn' : 'neutral'} />
          <Kpi label="Net received (30 days)" value={<KM n={net} />} hint="Payments minus processed refunds" />
          <Kpi label="Confirmed in bank" value={<KM n={inBank} />} tone="ok" hint={bankSrc ? `Bank feed: ${bankSrc.fresh.label.toLowerCase()}` : ''} />
          <Kpi label="Needs finance check" value={finance.length} tone={finance.length ? 'bad' : 'ok'} href="/orders?filter=finance" hint={`${unmatched.length} unmatched bank lines`} />
        </div>

        <Tabs
          active={tab}
          tabs={[
            { key: 'all', label: 'All orders', href: tabHref('all') },
            { key: 'finance', label: 'Needs finance check', count: finance.length, href: tabHref('finance') },
            { key: 'refunds', label: 'Refunds', count: refundOpen || refundCount, href: tabHref('refunds') },
            { key: 'unfulfilled', label: 'To fulfil', count: unfulfilled, href: tabHref('unfulfilled') },
          ]}
        />

        {tab === 'finance' && bankSrc && bankSrc.fresh.state !== 'fresh' ? (
          <div class="callout warn">
            <strong>Bank feed: {bankSrc.fresh.label}</strong>
            Payments captured after {fmtDateTime(bankSrc.last_success_at)} show as “Awaiting bank feed”, not missing — we simply can’t see them yet. Only “Missing in bank” means money that should be there isn’t.
          </div>
        ) : null}

        {tab !== 'refunds' ? (
          <form method="get" action="/orders" class="filters">
            <input type="hidden" name="filter" value={tab} />
            <input type="search" name="q" value={q} placeholder="Order #, customer name or email" style="min-width:260px" />
            <select name="channel">
              <option value="">All channels</option>
              {Object.entries(CHANNEL_LABEL).map(([k, v]) => <option value={k} selected={channel === k}>{v}</option>)}
            </select>
            <button class="btn">Filter</button>
          </form>
        ) : null}

        {tab === 'refunds' ? (
          <Card title="Refunds" class="flush" sub="Requested → verified (someone checked the reason, e.g. warehouse confirmed damage) → processed (money sent back) → seen in bank.">
            {refunds.length ? (
              <div class="table-wrap">
                <table class="table">
                  <thead><tr><th>Order</th><th>Customer</th><th>Reason</th><th class="num">Amount</th><th>Status</th><th>Bank</th><th>Requested</th><th></th></tr></thead>
                  <tbody>
                    {refunds.map((r) => {
                      const b = refundBankState(r);
                      return (
                        <tr class={r.status === 'requested' ? 'row-warn' : ''}>
                          <td><a href={`/orders/${r.oid}`}>{r.number}</a></td>
                          <td>{r.customer ?? <span class="muted">Walk-in</span>}</td>
                          <td>{r.reason}<span class="sub">{r.requested_name ? `Requested by ${r.requested_name}` : ''}{r.verified_name ? ` · verified by ${r.verified_name}` : ''}</span></td>
                          <td class="num">{money(r.amount)}</td>
                          <td><Status s={r.status} /></td>
                          <td><BankBadge s={b.state} note={b.note} /></td>
                          <td class="nowrap"><When d={r.requested_at} /></td>
                          <td class="nowrap"><RefundActions r={r} canEdit={allowed(c, 'orders', 'edit')} canManage={allowed(c, 'orders', 'manage')} /></td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            ) : <Empty>No refunds.</Empty>}
          </Card>
        ) : (
          <Card class="flush" title={tab === 'finance' ? `Orders needing a finance check (${rows.length})` : tab === 'unfulfilled' ? 'Orders still to fulfil' : `Orders (${rows.length}${rows.length >= 200 ? '+' : ''})`} sub={tab === 'finance' ? 'Any order where a payment is missing in the bank, a refund is waiting, or a balance is unpaid.' : undefined}>
            {rows.length ? (
              <div class="table-wrap">
                <table class="table">
                  <thead>
                    <tr><th>Order</th><th>Customer</th><th>Channel</th><th class="num">Order total</th><th class="num">Paid</th><th class="num">Refunded</th><th class="num">Net received</th><th>Bank</th><th>Fulfilment</th></tr>
                  </thead>
                  <tbody>
                    {rows.map((r) => (
                      <tr class={r.money.bank === 'missing' ? 'row-bad' : r.money.flags.length ? 'row-warn' : ''}>
                        <td class="nowrap">
                          <a href={`/orders/${r.id}`}><strong>{r.number}</strong></a>
                          <span class="sub">{fmtDate(r.placed_at)}</span>
                          {r.money.flags.length ? <span class="sub" style="color:var(--warn)">{truncate(r.money.flags[0], 60)}{r.money.flags.length > 1 ? ` +${r.money.flags.length - 1}` : ''}</span> : null}
                        </td>
                        <td>{r.customer_id ? <a href={`/customers/${r.customer_id}`}>{r.customer_name}</a> : <span class="muted">Walk-in</span>}</td>
                        <td class="nowrap">{CHANNEL_LABEL[r.channel] ?? r.channel}<span class="sub">{r.location_code}</span></td>
                        <MoneyCells m={r.money} />
                        <td><BankBadge s={r.money.bank} /></td>
                        <td><Status s={r.fulfillment_status} /></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : <Empty>{tab === 'finance' ? 'Nothing needs finance attention.' : 'No orders match.'}</Empty>}
          </Card>
        )}

        {tab === 'finance' ? (
          <Card title={`Bank lines with no matching order (${unmatched.length})`} class="flush" sub="Money moved in or out of the bank that HQ can’t tie to a payment or refund yet. Match it to an order, or note what it is.">
            {unmatched.length ? (
              <div class="table-wrap">
                <table class="table">
                  <thead><tr><th>Posted</th><th>Description</th><th>Reference</th><th class="num">Amount</th><th>Match to order</th></tr></thead>
                  <tbody>
                    {unmatched.map((b) => (
                      <tr>
                        <td class="nowrap">{fmtDate(b.posted_at)}</td>
                        <td>{b.description}</td>
                        <td class="mono">{b.reference}</td>
                        <td class="num">{money(b.amount)}</td>
                        <td>
                          {allowed(c, 'orders', 'manage') ? (
                            <form method="post" action={`/orders/bank/${b.id}/match`} class="row" style="gap:6px;flex-wrap:nowrap">
                              <input type="text" name="order_number" placeholder="SD-10419" style="width:120px" required />
                              <button class="btn small">Match</button>
                            </form>
                          ) : <span class="muted small">Finance only</span>}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : <Empty>Every bank line is matched.</Empty>}
          </Card>
        ) : null}
      </Layout>,
    );
  });

  // ───────── order detail
  app.get('/orders/refunds/:id', (c) => {
    const r = get<{ order_id: number }>(`SELECT order_id FROM refunds WHERE id = ?`, Number(c.req.param('id')));
    return r ? c.redirect(`/orders/${r.order_id}#refunds`) : c.notFound();
  });

  app.get('/orders/:id', (c) => {
    const user = c.get('user');
    if (!allowed(c, 'orders')) return c.html(<Forbidden user={user} module="orders" />, 403);
    const id = Number(c.req.param('id'));
    const o = get<any>(
      `SELECT o.*, c.name AS customer_name, c.email AS customer_email, c.phone AS customer_phone, l.name AS location_name, q.number AS quote_number, op.title AS opp_title, op.stage AS opp_stage
       FROM orders o LEFT JOIN customers c ON c.id = o.customer_id LEFT JOIN locations l ON l.id = o.location_id LEFT JOIN quotes q ON q.id = o.quote_id LEFT JOIN opportunities op ON op.id = o.opportunity_id WHERE o.id = ?`, id,
    );
    if (!o) return c.notFound();
    const m = orderMoney(id);
    const lines = all<any>(`SELECT l.*, s.sku, s.name, s.id AS sid, s.kind FROM order_lines l LEFT JOIN skus s ON s.id = l.sku_id WHERE l.order_id = ?`, id);
    const payments = all<any>(`SELECT * FROM payments WHERE order_id = ? ORDER BY captured_at`, id).map((p) => ({ ...p, bank: paymentBankState(p), line: get<any>(`SELECT * FROM bank_transactions WHERE matched_payment_id = ?`, p.id) }));
    const refunds = all<any>(`SELECT r.*, rq.name AS requested_name, vb.name AS verified_name FROM refunds r LEFT JOIN users rq ON rq.id = r.requested_by LEFT JOIN users vb ON vb.id = r.verified_by WHERE r.order_id = ? ORDER BY r.requested_at`, id).map((r) => ({ ...r, bank: refundBankState(r), line: get<any>(`SELECT * FROM bank_transactions WHERE matched_refund_id = ?`, r.id) }));
    const shipments = all<any>(`SELECT * FROM shipments WHERE order_id = ? ORDER BY shipped_at`, id);
    const notes = all<any>(`SELECT n.*, u.name AS user_name FROM order_notes n LEFT JOIN users u ON u.id = n.user_id WHERE n.order_id = ? ORDER BY n.created_at DESC`, id);
    const convs = o.customer_id ? all<any>(`SELECT id, subject, status, waiting_on, last_inbound_at FROM conversations WHERE customer_id = ? ORDER BY created_at DESC LIMIT 6`, o.customer_id) : [];
    const tasks = listTasks({ entityType: 'order', entityId: id });
    const activity = all<any>(
      `SELECT a.*, u.name AS user_name FROM activity a LEFT JOIN users u ON u.id = a.user_id
       WHERE (a.entity_type = 'order' AND a.entity_id = ?) OR (a.entity_type = 'refund' AND a.entity_id IN (SELECT id FROM refunds WHERE order_id = ?)) ORDER BY a.at DESC LIMIT 40`, id, id,
    );
    const unmatchedIn = unmatchedBankLines().filter((b) => b.amount > 0);
    const src = o.source_key ? source(o.source_key) : undefined;
    const canEdit = allowed(c, 'orders', 'edit');
    const canManage = allowed(c, 'orders', 'manage');

    return c.html(
      <Layout
        title={`Order ${o.number}`}
        user={user}
        active="orders"
        flash={c.get('flash')}
        subtitle={<>{CHANNEL_LABEL[o.channel] ?? o.channel} · {o.location_name} · placed {fmtDateTime(o.placed_at)}{src ? ` · from ${src.name}` : ''}</>}
        actions={<a class="btn" href="/orders">← All orders</a>}
      >
        <div class="kpis">
          <Kpi label="Order total" value={<KM n={m.total} />} hint={`Subtotal ${money(o.subtotal)} + tax ${money(o.tax)}${o.shipping ? ` + shipping ${money(o.shipping)}` : ''}`} />
          <Kpi label="Paid" value={<KM n={m.paid} />} tone={m.outstanding > 0 ? 'bad' : 'neutral'} hint={m.outstanding > 0 ? `Unpaid balance ${money(m.outstanding)}` : `${payments.length} payment${payments.length === 1 ? '' : 's'}`} />
          <Kpi label="Refunded" value={<KM n={m.refunded} />} tone={m.refunded ? 'warn' : 'neutral'} hint={m.refundPending ? `+ ${money(m.refundPending)} waiting` : 'Processed refunds'} />
          <Kpi label="Net received" value={<KM n={m.net} />} tone="info" hint="Paid minus processed refunds" />
          <Kpi label="Bank" value={<span style="font-size:18px">{BANK_LABEL[m.bank]}</span>} tone={m.bank === 'missing' ? 'bad' : m.bank === 'awaiting_feed' ? 'warn' : m.bank === 'matched' ? 'ok' : 'neutral'} hint={m.bank === 'awaiting_feed' ? 'Bank feed not synced past the expected date yet' : m.bank === 'missing' ? 'Finance check needed' : ''} />
        </div>

        <div class="callout info">
          <strong>In plain words</strong>
          {`The order was for ${money(m.total)}. The customer has paid ${money(m.paid)}`}
          {m.refunded ? `, and ${money(m.refunded)} was refunded, so we kept ${money(m.net)}.` : '.'}
          {m.refundPending ? ` A further ${money(m.refundPending)} refund is waiting for a decision.` : ''}
          {' '}{bankSentence(payments, refunds)}
        </div>

        {m.flags.length ? (
          <div class="callout bad">
            <strong>Needs attention</strong>
            <ul class="evidence">{m.flags.map((f) => <li>{f}</li>)}</ul>
          </div>
        ) : null}

        <div class="split">
          <div>
            <Card title="Items" class="flush">
              <table class="table">
                <thead><tr><th>SKU</th><th>Item</th><th class="num">Qty</th><th class="num">Unit</th><th class="num">Line</th></tr></thead>
                <tbody>
                  {lines.map((l) => (
                    <tr>
                      <td class="mono">{l.sid ? <a href={`/inventory/skus/${l.sid}`}>{l.sku}</a> : '—'}</td>
                      <td>{l.name}</td>
                      <td class="num">{l.qty}</td>
                      <td class="num">{money(l.unit_price)}</td>
                      <td class="num">{money(round2(l.qty * l.unit_price))}</td>
                    </tr>
                  ))}
                  <tr><td colSpan={4} class="right muted">Subtotal</td><td class="num">{money(o.subtotal)}</td></tr>
                  <tr><td colSpan={4} class="right muted">Tax</td><td class="num">{money(o.tax)}</td></tr>
                  <tr><td colSpan={4} class="right"><strong>Total</strong></td><td class="num"><strong>{money(o.total)}</strong></td></tr>
                </tbody>
              </table>
            </Card>

            <Card title="Payments" class="flush" sub="Each payment and whether the bank feed confirms it.">
              {payments.length ? (
                <table class="table">
                  <thead><tr><th>Captured</th><th>Method</th><th>Reference</th><th class="num">Amount</th><th>Bank</th></tr></thead>
                  <tbody>
                    {payments.map((p) => (
                      <tr class={p.bank.state === 'missing' ? 'row-bad' : ''}>
                        <td class="nowrap">{fmtDateTime(p.captured_at)}</td>
                        <td>{titleCase(p.method)}<span class="sub">{p.gateway}</span></td>
                        <td class="mono">{p.gateway_ref ?? '—'}</td>
                        <td class="num">{money(p.amount)}</td>
                        <td>
                          <BankBadge s={p.bank.state} note={p.bank.note} />
                          <span class="sub">{p.line ? `${fmtDate(p.line.posted_at)} · ${p.line.description}` : p.bank.note}</span>
                          {p.bank.state === 'missing' && canManage && unmatchedIn.some((b) => Math.abs(b.amount - p.amount) < 0.01) ? (
                            <form method="post" action={`/orders/${id}/payments/${p.id}/match`} class="row" style="gap:6px;margin-top:6px">
                              <select name="bank_id" style="width:auto">
                                {unmatchedIn.filter((b) => Math.abs(b.amount - p.amount) < 0.01).map((b) => <option value={b.id}>{`${fmtDate(b.posted_at)} · ${money(b.amount)} · ${b.description}`}</option>)}
                              </select>
                              <button class="btn small">Match bank line</button>
                            </form>
                          ) : null}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              ) : <Empty>No payment recorded.</Empty>}
            </Card>

            <Card title="Refunds" class="flush" id="refunds" sub="Requested → verified → processed → seen in bank.">
              {refunds.length ? (
                <table class="table">
                  <thead><tr><th>Requested</th><th>Reason</th><th class="num">Amount</th><th>Status</th><th>Bank</th><th></th></tr></thead>
                  <tbody>
                    {refunds.map((r) => (
                      <tr class={r.status === 'requested' ? 'row-warn' : ''}>
                        <td class="nowrap"><When d={r.requested_at} /><span class="sub">{r.requested_name ?? ''}</span></td>
                        <td>{r.reason}<span class="sub">{r.verified_name ? `Verified by ${r.verified_name}` : ''}{r.processed_at ? ` · processed ${fmtDate(r.processed_at)}` : ''}</span></td>
                        <td class="num">{money(r.amount)}</td>
                        <td><Status s={r.status} /></td>
                        <td><BankBadge s={r.bank.state} note={r.bank.note} /><span class="sub">{r.bank.state !== 'n/a' ? r.bank.note : ''}</span></td>
                        <td class="nowrap"><RefundActions r={r} canEdit={canEdit} canManage={canManage} /></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              ) : <Empty>No refunds on this order.</Empty>}
              {canEdit ? (
                <div style="padding:12px 18px">
                  <details>
                    <summary>Record a refund request</summary>
                    <form method="post" action={`/orders/${id}/refunds`} class="form-grid">
                      <label class="field">Amount (CAD)<input type="number" name="amount" step="0.01" min="0.01" max={String(m.net)} required /></label>
                      <label class="field full">Reason<input type="text" name="reason" required placeholder="e.g. Damaged on arrival, price match, changed mind (unopened)" /></label>
                      <div><button class="btn primary">Request refund</button></div>
                    </form>
                  </details>
                </div>
              ) : null}
            </Card>

            <Card title="Shipping & pickup">
              <div class="row" style="margin-bottom:8px">Fulfilment: <Status s={o.fulfillment_status} /></div>
              {shipments.length ? (
                <table class="table compact">
                  <thead><tr><th>Carrier</th><th>Tracking</th><th>Shipped</th><th>Delivered</th><th>Status</th></tr></thead>
                  <tbody>
                    {shipments.map((s) => (
                      <tr><td>{s.carrier}</td><td class="mono">{s.tracking}</td><td>{fmtDate(s.shipped_at)}</td><td>{fmtDate(s.delivered_at)}</td><td><Status s={s.status} /></td></tr>
                    ))}
                  </tbody>
                </table>
              ) : <p class="muted small">{o.channel === 'store' ? 'Store sale — handed over at the counter.' : 'No shipment recorded yet.'}</p>}
              {canEdit ? (
                <form method="post" action={`/orders/${id}/fulfillment`} class="row" style="margin-top:10px">
                  <select name="status" style="width:auto">
                    {['unfulfilled', 'ready_for_pickup', 'shipped', 'delivered', 'picked_up'].map((s) => <option value={s} selected={o.fulfillment_status === s}>{titleCase(s)}</option>)}
                  </select>
                  <input type="text" name="carrier" placeholder="Carrier (if shipped)" style="width:150px" />
                  <input type="text" name="tracking" placeholder="Tracking #" style="width:170px" />
                  <button class="btn small">Update</button>
                </form>
              ) : null}
            </Card>

            <Card title="After-sales notes">
              <form method="post" action={`/orders/${id}/notes`} class="stack-form" style="margin-bottom:12px">
                <div class="row" style="flex-wrap:nowrap">
                  <select name="kind" style="width:auto"><option value="note">Note</option><option value="after_sales">After-sales</option><option value="warranty">Warranty</option></select>
                  <input type="text" name="body" required placeholder="What happened, what was promised, what's next" />
                  <button class="btn">Add</button>
                </div>
              </form>
              {notes.length ? (
                <ul class="list">
                  {notes.map((n) => (
                    <li>
                      <div>{n.body}</div>
                      <div class="item-meta"><Badge>{titleCase(n.kind)}</Badge><span>{n.user_name ?? 'System'}</span><When d={n.created_at} /></div>
                    </li>
                  ))}
                </ul>
              ) : <p class="muted small">No notes yet.</p>}
            </Card>
          </div>

          <div>
            <Card title="Customer">
              {o.customer_id ? (
                <div class="stack-sm">
                  <a href={`/customers/${o.customer_id}`}><strong>{o.customer_name}</strong></a>
                  <span class="muted small">{o.customer_email}{o.customer_phone ? ` · ${o.customer_phone}` : ''}</span>
                </div>
              ) : <p class="muted">Walk-in / guest — no customer record.</p>}
              <div class="section-title">Linked sales records</div>
              <ul class="list">
                <li>Quote: {o.quote_id ? <a href={`/inbox/quotes/${o.quote_id}`}>{o.quote_number}</a> : <span class="muted">none linked</span>}</li>
                <li>Opportunity: {o.opportunity_id ? <><a href={`/crm/opportunities/${o.opportunity_id}`}>{o.opp_title}</a> <Status s={o.opp_stage} /></> : <span class="muted">none linked</span>}</li>
                {o.note ? <li class="small">Order note: {o.note}</li> : null}
              </ul>
              {convs.length ? (
                <>
                  <div class="section-title">Conversations with this customer</div>
                  <ul class="list">
                    {convs.map((cv) => (
                      <li>
                        <a href={`/inbox/${cv.id}`}>{cv.subject}</a>
                        <div class="item-meta"><Status s={cv.status} />{cv.status === 'open' && cv.waiting_on === 'us' ? <Badge tone="bad">Waiting on us</Badge> : null}</div>
                      </li>
                    ))}
                  </ul>
                </>
              ) : null}
            </Card>

            <Card title={`Tasks (${tasks.length})`}>
              {tasks.length ? (
                <ul class="list">
                  {tasks.map((t) => (
                    <li>
                      <a href={`/tasks/${t.id}`} class="item-title">{t.title}</a>
                      <div class="item-meta"><Status s={t.status} label={STATUS_LABEL[t.status]} /><Person name={t.owner_name} /><Due d={t.due_at} done={t.status === 'done'} /></div>
                    </li>
                  ))}
                </ul>
              ) : <p class="muted small">No tasks linked to this order.</p>}
              <NewTaskForm entityType="order" entityId={id} returnTo={`/orders/${id}`} title={m.flags[0] ? `${o.number}: ${m.flags[0]}` : ''} />
            </Card>

            <Card title="History">
              {activity.length ? (
                <ul class="timeline">
                  {activity.map((a) => (
                    <li><div>{a.detail ?? a.action}</div><div class="when">{a.user_name ?? 'System'} · {fmtDateTime(a.at)}</div></li>
                  ))}
                </ul>
              ) : <p class="muted small">No history yet.</p>}
            </Card>
          </div>
        </div>
      </Layout>,
    );
  });

  // ───────── actions
  app.post('/orders/:id/notes', async (c) => {
    if (!allowed(c, 'orders')) return deny(c);
    const id = Number(c.req.param('id'));
    const f = await formData(c);
    return act(c, () => {
      if (!f.body?.trim()) throw new Error('Write something first.');
      const o = get<any>(`SELECT number, customer_id FROM orders WHERE id = ?`, id);
      insert('order_notes', { order_id: id, user_id: c.get('user').id, kind: f.kind || 'note', body: f.body.trim(), created_at: nowIso() });
      logActivity({ userId: c.get('user').id, entityType: 'order', entityId: id, action: 'note', detail: `${o.number}: ${truncate(f.body.trim(), 120)}`, customerId: o.customer_id });
      return 'Note added.';
    }, `/orders/${id}`);
  });

  app.post('/orders/:id/fulfillment', async (c) => {
    if (!allowed(c, 'orders', 'edit')) return deny(c);
    const id = Number(c.req.param('id'));
    const f = await formData(c);
    return act(c, () => {
      const allowedStatus = ['unfulfilled', 'ready_for_pickup', 'shipped', 'delivered', 'picked_up'];
      if (!allowedStatus.includes(f.status)) throw new Error('Unknown status');
      const o = get<any>(`SELECT number, customer_id FROM orders WHERE id = ?`, id);
      tx(() => {
        update('orders', id, { fulfillment_status: f.status });
        if (f.status === 'shipped' && (f.carrier || f.tracking)) insert('shipments', { order_id: id, carrier: f.carrier || null, tracking: f.tracking || null, shipped_at: nowIso(), status: 'in_transit' });
        if (f.status === 'delivered') run(`UPDATE shipments SET delivered_at = COALESCE(delivered_at, ?), status = 'delivered' WHERE order_id = ?`, nowIso(), id);
        logActivity({ userId: c.get('user').id, entityType: 'order', entityId: id, action: 'fulfillment', detail: `${o.number} → ${titleCase(f.status)}`, customerId: o.customer_id });
      });
      return 'Fulfilment updated.';
    }, `/orders/${id}`);
  });

  app.post('/orders/:id/refunds', async (c) => {
    if (!allowed(c, 'orders', 'edit')) return deny(c);
    const id = Number(c.req.param('id'));
    const f = await formData(c);
    return act(c, () => {
      const amount = round2(Number(f.amount));
      const m = orderMoney(id);
      if (!(amount > 0)) throw new Error('Enter a refund amount.');
      if (amount > m.net - m.refundPending + 0.001) throw new Error(`Refund can’t exceed what we kept (${money(m.net - m.refundPending)} after pending refunds).`);
      if (!f.reason?.trim()) throw new Error('Give a reason.');
      const o = get<any>(`SELECT number, customer_id FROM orders WHERE id = ?`, id);
      const rid = insert('refunds', { order_id: id, amount, reason: f.reason.trim(), status: 'requested', requested_at: nowIso(), requested_by: c.get('user').id });
      logActivity({ userId: c.get('user').id, entityType: 'refund', entityId: rid, action: 'requested', detail: `Refund requested ${money(amount)} on ${o.number} — ${f.reason.trim()}`, customerId: o.customer_id });
      return 'Refund requested. Someone must verify it before finance processes it.';
    }, `/orders/${id}#refunds`);
  });

  app.post('/orders/refunds/:rid/:action', async (c) => {
    const rid = Number(c.req.param('rid'));
    const action = c.req.param('action');
    const r = get<any>(`SELECT r.*, o.number, o.customer_id FROM refunds r JOIN orders o ON o.id = r.order_id WHERE r.id = ?`, rid);
    if (!r) return c.notFound();
    const need = action === 'process' ? 'manage' : 'edit';
    if (!allowed(c, 'orders', need)) return deny(c, action === 'process' ? 'Only finance (or a manager) can send money back.' : 'Your role can’t change refunds.');
    const user = c.get('user');
    return act(c, () => {
      if (action === 'verify') {
        if (r.status !== 'requested') throw new Error('Only requested refunds can be verified.');
        update('refunds', rid, { status: 'verified', verified_by: user.id });
        logActivity({ userId: user.id, entityType: 'refund', entityId: rid, action: 'verified', detail: `Refund ${money(r.amount)} on ${r.number} verified`, customerId: r.customer_id });
        return 'Refund verified — finance can now process it.';
      }
      if (action === 'process') {
        if (r.status !== 'verified') throw new Error('Verify the refund before processing it.');
        update('refunds', rid, { status: 'processed', processed_at: nowIso(), gateway_ref: r.gateway_ref ?? `re_manual_${rid}` });
        logActivity({ userId: user.id, entityType: 'refund', entityId: rid, action: 'processed', detail: `Refund ${money(r.amount)} on ${r.number} processed — will show in the bank after the next feed`, customerId: r.customer_id });
        return 'Refund processed. It will show as “Awaiting bank feed” until the bank confirms it.';
      }
      if (action === 'reject') {
        if (!['requested', 'verified'].includes(r.status)) throw new Error('This refund is already closed.');
        update('refunds', rid, { status: 'rejected', verified_by: user.id });
        logActivity({ userId: user.id, entityType: 'refund', entityId: rid, action: 'rejected', detail: `Refund ${money(r.amount)} on ${r.number} rejected`, customerId: r.customer_id });
        return 'Refund rejected. Tell the customer why.';
      }
      throw new Error('Unknown action');
    }, `/orders/${r.order_id}#refunds`);
  });

  app.post('/orders/:id/payments/:pid/match', async (c) => {
    if (!allowed(c, 'orders', 'manage')) return deny(c, 'Only finance can match bank lines.');
    const id = Number(c.req.param('id'));
    const pid = Number(c.req.param('pid'));
    const f = await formData(c);
    return act(c, () => matchBank(c, Number(f.bank_id), pid), `/orders/${id}`);
  });

  app.post('/orders/bank/:bid/match', async (c) => {
    if (!allowed(c, 'orders', 'manage')) return deny(c, 'Only finance can match bank lines.');
    const bid = Number(c.req.param('bid'));
    const f = await formData(c);
    return act(c, () => {
      const o = get<any>(`SELECT id FROM orders WHERE number = ?`, (f.order_number ?? '').trim().toUpperCase());
      if (!o) throw new Error(`No order ${f.order_number}.`);
      const b = get<any>(`SELECT * FROM bank_transactions WHERE id = ?`, bid);
      const pays = all<any>(`SELECT p.* FROM payments p WHERE p.order_id = ? AND NOT EXISTS (SELECT 1 FROM bank_transactions bt WHERE bt.matched_payment_id = p.id)`, o.id);
      if (!pays.length) throw new Error(`${f.order_number} has no payment waiting for a bank match.`);
      const p = pays.find((x) => Math.abs(x.amount - b.amount) < 0.01);
      if (!p) throw new Error(`Amounts don't match: the bank line is ${money(b.amount)} but ${f.order_number}'s unmatched payment${pays.length > 1 ? 's are' : ' is'} ${pays.map((x) => money(x.amount)).join(', ')}. Check for a partial payment before matching.`);
      return matchBank(c, bid, p.id);
    }, '/orders?filter=finance');
  });
}

function bankSentence(payments: Array<{ bank: { state: BankState } }>, refunds: Array<{ bank: { state: BankState } }>): string {
  const ps = payments.map((p) => p.bank.state);
  const rs = refunds.map((r) => r.bank.state).filter((x) => x !== 'n/a');
  const part = (states: BankState[], what: string) => {
    if (!states.length) return '';
    if (states.every((x) => x === 'matched')) return `The bank confirms the ${what}.`;
    if (states.includes('missing')) return `The ${what} should be in the bank by now but isn't — finance needs to check.`;
    return `The ${what} happened after the last bank sync, so the bank can't confirm it yet.`;
  };
  return [part(ps, ps.length > 1 ? 'payments' : 'payment'), part(rs, rs.length > 1 ? 'refunds' : 'refund')].filter(Boolean).join(' ');
}

function matchBank(c: Ctx, bankId: number, paymentId: number): string {
  const b = get<any>(`SELECT * FROM bank_transactions WHERE id = ?`, bankId);
  const p = get<any>(`SELECT p.*, o.number, o.customer_id FROM payments p JOIN orders o ON o.id = p.order_id WHERE p.id = ?`, paymentId);
  if (!b || !p) throw new Error('Bank line or payment not found.');
  if (b.matched_payment_id || b.matched_refund_id) throw new Error('That bank line is already matched.');
  if (Math.abs(b.amount - p.amount) >= 0.01) throw new Error(`Amounts don't match (bank ${money(b.amount)} vs payment ${money(p.amount)}). Record the partial payment first.`);
  update('bank_transactions', bankId, { matched_payment_id: paymentId });
  logActivity({ userId: c.get('user').id, entityType: 'order', entityId: p.order_id, action: 'bank_matched', detail: `${p.number}: payment matched to bank line ${b.reference ?? b.id} (${money(b.amount)})`, customerId: p.customer_id });
  return `Matched ${p.number} to bank line ${b.reference ?? ''} (${money(b.amount)}).`;
}

const RefundActions: FC<{ r: any; canEdit: boolean; canManage: boolean }> = ({ r, canEdit, canManage }) => {
  if (r.status === 'requested' && canEdit)
    return (
      <span class="row" style="gap:4px;flex-wrap:nowrap">
        <form method="post" action={`/orders/refunds/${r.id}/verify`} class="inline"><button class="btn small">Verify</button></form>
        <form method="post" action={`/orders/refunds/${r.id}/reject`} class="inline" onsubmit="return confirm('Reject this refund?')"><button class="btn small danger">Reject</button></form>
      </span>
    );
  if (r.status === 'verified' && canManage)
    return (
      <span class="row" style="gap:4px;flex-wrap:nowrap">
        <form method="post" action={`/orders/refunds/${r.id}/process`} class="inline"><button class="btn small primary">Process refund</button></form>
        <form method="post" action={`/orders/refunds/${r.id}/reject`} class="inline" onsubmit="return confirm('Reject this refund?')"><button class="btn small danger">Reject</button></form>
      </span>
    );
  if (r.status === 'verified') return <span class="muted small">Waiting for finance</span>;
  if (r.status === 'requested') return <span class="muted small">Needs verification</span>;
  return null;
};

export { EntityLink };
