/** @jsxImportSource hono/jsx */
// Purchasing & Receiving — purchase orders, supplier availability and what physically arrived.
// Supplier has stock ≠ we ordered it ≠ the store received it.
import type { App, Ctx } from '../http.ts';
import { allowed, act, formData, setFlash, back, atLocal } from '../http.ts';
import { Layout, Forbidden } from '../ui/layout.tsx';
import { Card, Kpi, Badge, Status, Empty, When, Person, Due, Tabs } from '../ui/components.tsx';
import { NewTaskForm } from '../ui/taskform.tsx';
import { all, get, insert, update, run, tx } from '../db/db.ts';
import { money, titleCase, round2 } from '../lib/format.ts';
import { fmtDate, fmtDateTime, nowIso, addDays, now, inputDate } from '../lib/time.ts';
import { logActivity, activityFor } from '../lib/activity.ts';
import { listTasks, STATUS_LABEL } from '../domain/tasks.ts';

function deny(c: Ctx, msg = 'Your role can’t do that here.') {
  setFlash(c, 'error', msg);
  return back(c);
}

interface PoRow {
  id: number; number: string; status: string; supplier: string; supplier_id: number; ship_to: string; ship_to_id: number;
  ordered_at: string | null; expected_at: string | null; notes: string | null; quote_id: number | null; quote_number: string | null;
  qty_ordered: number; qty_received: number; value: number; lines: number;
}

const PO_SELECT = `SELECT po.id, po.number, po.status, s.name AS supplier, s.id AS supplier_id, l.name AS ship_to, l.id AS ship_to_id, po.ordered_at, po.expected_at, po.notes, po.quote_id, q.number AS quote_number,
  COALESCE((SELECT SUM(qty_ordered) FROM po_lines pl WHERE pl.po_id = po.id),0) AS qty_ordered,
  COALESCE((SELECT SUM(rl.qty_received) FROM receipt_lines rl JOIN po_lines pl ON pl.id = rl.po_line_id WHERE pl.po_id = po.id),0) AS qty_received,
  COALESCE((SELECT SUM(qty_ordered * unit_cost) FROM po_lines pl WHERE pl.po_id = po.id),0) AS value,
  (SELECT COUNT(*) FROM po_lines pl WHERE pl.po_id = po.id) AS lines
  FROM purchase_orders po JOIN suppliers s ON s.id = po.supplier_id LEFT JOIN locations l ON l.id = po.ship_to_location_id LEFT JOIN quotes q ON q.id = po.quote_id`;

function nextPoNumber(): string {
  const max = all<{ number: string }>(`SELECT number FROM purchase_orders`).map((r) => Number(r.number.replace(/\D/g, ''))).reduce((a, b) => Math.max(a, b), 1000);
  return `PO-${max + 1}`;
}

function lineState(poId: number) {
  return all<any>(
    `SELECT pl.*, s.sku, s.name, s.id AS sid,
      COALESCE((SELECT SUM(rl.qty_received) FROM receipt_lines rl WHERE rl.po_line_id = pl.id),0) AS received,
      COALESCE((SELECT SUM(rl.qty_damaged) FROM receipt_lines rl WHERE rl.po_line_id = pl.id),0) AS damaged
     FROM po_lines pl JOIN skus s ON s.id = pl.sku_id WHERE pl.po_id = ? ORDER BY pl.id`, poId,
  ).map((l) => ({ ...l, open: Math.max(0, l.qty_ordered - l.received) }));
}

export function register(app: App) {
  app.get('/purchasing', (c) => {
    const user = c.get('user');
    if (!allowed(c, 'purchasing')) return c.html(<Forbidden user={user} module="purchasing" />, 403);
    const tab = c.req.query('tab') ?? 'open';
    const pos = all<PoRow>(`${PO_SELECT} ORDER BY CASE po.status WHEN 'partial' THEN 0 WHEN 'ordered' THEN 1 WHEN 'draft' THEN 2 ELSE 3 END, po.expected_at`);
    const list = tab === 'open' ? pos.filter((p) => ['draft', 'ordered', 'partial'].includes(p.status)) : tab === 'closed' ? pos.filter((p) => ['received', 'cancelled'].includes(p.status)) : pos;
    const suppliers = all<any>(
      `SELECT s.*, (SELECT MAX(checked_at) FROM supplier_stock ss WHERE ss.supplier_id = s.id) AS checked_at,
        (SELECT COUNT(*) FROM supplier_stock ss WHERE ss.supplier_id = s.id AND ss.qty_available > 0) AS skus_available,
        (SELECT COUNT(*) FROM supplier_stock ss WHERE ss.supplier_id = s.id AND ss.qty_available = 0) AS skus_out
       FROM suppliers s ORDER BY s.name`,
    );
    const late = pos.filter((p) => ['ordered', 'partial'].includes(p.status) && p.expected_at && p.expected_at < nowIso());
    const openUnits = pos.filter((p) => ['ordered', 'partial'].includes(p.status)).reduce((n, p) => n + (p.qty_ordered - p.qty_received), 0);
    const openValue = pos.filter((p) => ['ordered', 'partial'].includes(p.status)).reduce((n, p) => n + p.value, 0);
    const supplierOut = all<any>(`SELECT ss.qty_available, s.sku, s.name, s.id AS sid, sp.name AS supplier, ss.checked_at FROM supplier_stock ss JOIN skus s ON s.id = ss.sku_id JOIN suppliers sp ON sp.id = ss.supplier_id WHERE ss.qty_available = 0 ORDER BY s.sku`);
    const skus = all<any>(`SELECT s.id, s.sku, s.name, s.cost FROM skus s JOIN products p ON p.id = s.product_id WHERE p.category <> 'service' AND s.kind <> 'service' ORDER BY p.id, s.price`);
    const locations = all<any>(`SELECT id, name FROM locations ORDER BY id`);
    const canManage = allowed(c, 'purchasing', 'manage');

    return c.html(
      <Layout
        title="Purchasing & Receiving"
        user={user}
        active="purchasing"
        flash={c.get('flash')}
        subtitle="Three different facts: the supplier has stock (their feed), we placed a purchase order (on the way), and a location received it (on our shelf). Only received stock can be sold for same-day pickup."
      >
        <div class="kpis">
          <Kpi label="Open purchase orders" value={pos.filter((p) => ['ordered', 'partial'].includes(p.status)).length} hint={`${openUnits} units · ${money(openValue)} at cost`} tone="info" />
          <Kpi label="Late deliveries" value={late.length} tone={late.length ? 'bad' : 'ok'} hint={late.map((p) => p.number).join(', ') || 'All on time'} />
          <Kpi label="Drafts not placed" value={pos.filter((p) => p.status === 'draft').length} tone="neutral" hint="Waiting on a decision (e.g. quote acceptance)" />
          <Kpi label="Supplier out of stock" value={supplierOut.length} tone={supplierOut.length ? 'warn' : 'ok'} hint="SKUs a supplier can't ship right now" />
        </div>

        <Tabs active={tab} tabs={[
          { key: 'open', label: 'Open', count: pos.filter((p) => ['draft', 'ordered', 'partial'].includes(p.status)).length, href: '/purchasing?tab=open' },
          { key: 'closed', label: 'Received / cancelled', href: '/purchasing?tab=closed' },
          { key: 'all', label: 'All', href: '/purchasing?tab=all' },
        ]} />

        <Card class="flush" title="Purchase orders" sub="Ordered vs received per PO. Partial = some cartons arrived; the rest is still on the way (or backordered).">
          {list.length ? (
            <div class="table-wrap">
              <table class="table">
                <thead><tr><th>PO</th><th>Supplier</th><th>Ship to</th><th>Status</th><th>Ordered</th><th>Expected</th><th class="num">Ordered</th><th class="num">Received</th><th class="num">Still open</th><th class="num">Value</th></tr></thead>
                <tbody>
                  {list.map((p) => {
                    const lateRow = ['ordered', 'partial'].includes(p.status) && p.expected_at && p.expected_at < nowIso();
                    return (
                      <tr class={lateRow ? 'row-bad' : p.status === 'partial' ? 'row-warn' : ''}>
                        <td class="nowrap"><a href={`/purchasing/${p.id}`}><strong>{p.number}</strong></a>{p.quote_number ? <span class="sub">For quote {p.quote_number}</span> : null}</td>
                        <td>{p.supplier}</td>
                        <td>{p.ship_to}</td>
                        <td><Status s={p.status} /></td>
                        <td class="nowrap">{p.ordered_at ? fmtDate(p.ordered_at) : <span class="muted">Not placed</span>}</td>
                        <td class="nowrap">{['ordered', 'partial'].includes(p.status) ? <Due d={p.expected_at} /> : <span class="muted">{fmtDate(p.expected_at)}</span>}</td>
                        <td class="num">{p.qty_ordered}</td>
                        <td class="num">{p.qty_received}</td>
                        <td class="num"><strong>{['cancelled', 'received'].includes(p.status) ? 0 : p.qty_ordered - p.qty_received}</strong></td>
                        <td class="num">{money(p.value)}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          ) : <Empty>No purchase orders here.</Empty>}
        </Card>

        <div class="split-even">
          <Card title="Suppliers" class="flush" sub="Availability comes from each supplier’s feed — it tells you what they could ship, not what we have.">
            <table class="table">
              <thead><tr><th>Supplier</th><th>Lead time</th><th>Terms</th><th>Feed</th></tr></thead>
              <tbody>
                {suppliers.map((s) => (
                  <tr>
                    <td><strong>{s.name}</strong><span class="sub">{s.contact_name} · {s.email}</span>{s.notes ? <span class="sub">{s.notes}</span> : null}</td>
                    <td class="nowrap">{s.lead_time_days} days</td>
                    <td class="small">{s.terms}</td>
                    <td class="nowrap">{s.skus_available} SKUs in stock{s.skus_out ? <span class="sub" style="color:var(--warn)">{s.skus_out} out</span> : null}<span class="sub">Checked <When d={s.checked_at} /></span></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Card>

          <Card title="Supplier can’t ship these right now" class="flush" sub="If a customer wants one of these and we have none, don't quote a date.">
            {supplierOut.length ? (
              <table class="table compact">
                <tbody>{supplierOut.map((s) => <tr><td class="mono"><a href={`/inventory/skus/${s.sid}`}>{s.sku}</a></td><td>{s.name}</td><td class="small">{s.supplier}<span class="sub">checked <When d={s.checked_at} /></span></td></tr>)}</tbody>
              </table>
            ) : <Empty>Every supplier SKU is available.</Empty>}
          </Card>
        </div>

        {canManage ? (
          <Card title="New purchase order">
            <form method="post" action="/purchasing" class="stack-form">
              <div class="form-grid">
                <label class="field">Supplier<select name="supplier_id" required>{suppliers.map((s) => <option value={s.id}>{s.name}</option>)}</select></label>
                <label class="field">Ship to<select name="ship_to">{locations.map((l) => <option value={l.id}>{l.name}</option>)}</select></label>
                <label class="field">Expected <span class="hint">blank = supplier lead time</span><input type="date" name="expected" /></label>
                <label class="field full">Notes<input type="text" name="notes" placeholder="Why we are ordering, anything the receiver should know" /></label>
              </div>
              <table class="table compact">
                <thead><tr><th>SKU</th><th style="width:120px">Qty</th><th style="width:160px">Unit cost <span class="muted">(blank = standard)</span></th></tr></thead>
                <tbody>
                  {[0, 1, 2, 3, 4].map((i) => (
                    <tr>
                      <td><select name={`sku_${i}`}><option value="">—</option>{skus.map((s) => <option value={s.id}>{`${s.sku} — ${s.name}`}</option>)}</select></td>
                      <td><input type="number" name={`qty_${i}`} min="1" /></td>
                      <td><input type="number" name={`cost_${i}`} step="0.01" min="0" /></td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <div class="row">
                <button class="btn" name="place" value="draft">Save as draft</button>
                <button class="btn primary" name="place" value="ordered">Place order</button>
              </div>
            </form>
          </Card>
        ) : null}
      </Layout>,
    );
  });

  app.post('/purchasing', async (c) => {
    if (!allowed(c, 'purchasing', 'manage')) return deny(c);
    const f = await formData(c);
    const user = c.get('user');
    let newId = 0;
    const res = await act(c, () => {
      const lines = [0, 1, 2, 3, 4].map((i) => ({ sku: Number(f[`sku_${i}`] || 0), qty: Number(f[`qty_${i}`] || 0), cost: f[`cost_${i}`] })).filter((l) => l.sku && l.qty > 0);
      if (!lines.length) throw new Error('Add at least one line with a SKU and quantity.');
      const sup = get<any>(`SELECT * FROM suppliers WHERE id = ?`, Number(f.supplier_id));
      if (!sup) throw new Error('Choose a supplier.');
      const place = f.place === 'ordered';
      const number = nextPoNumber();
      tx(() => {
        newId = insert('purchase_orders', {
          number, supplier_id: sup.id, status: place ? 'ordered' : 'draft', ship_to_location_id: Number(f.ship_to), ordered_at: place ? nowIso() : null,
          expected_at: f.expected ? atLocal(f.expected, 12).toISOString() : place ? addDays(now(), sup.lead_time_days ?? 5).toISOString() : null,
          created_by: user.id, notes: f.notes?.trim() || null,
        });
        for (const l of lines) {
          const cost = l.cost ? Number(l.cost) : get<any>(`SELECT cost FROM skus WHERE id = ?`, l.sku)?.cost ?? null;
          insert('po_lines', { po_id: newId, sku_id: l.sku, qty_ordered: l.qty, unit_cost: cost });
        }
        logActivity({ userId: user.id, entityType: 'purchase_order', entityId: newId, action: place ? 'ordered' : 'draft_created', detail: `${number} ${place ? 'placed with' : 'drafted for'} ${sup.name} (${lines.length} lines)` });
      });
      return place ? `${number} placed with ${sup.name}.` : `${number} saved as a draft.`;
    });
    return newId ? c.redirect(`/purchasing/${newId}`, 303) : res;
  });

  app.get('/purchasing/:id', (c) => {
    const user = c.get('user');
    if (!allowed(c, 'purchasing')) return c.html(<Forbidden user={user} module="purchasing" />, 403);
    const id = Number(c.req.param('id'));
    const po = get<PoRow>(`${PO_SELECT} WHERE po.id = ?`, id);
    if (!po) return c.notFound();
    const sup = get<any>(`SELECT * FROM suppliers WHERE id = ?`, po.supplier_id);
    const lines = lineState(id);
    const receipts = all<any>(`SELECT r.*, l.name AS location, u.name AS by_name FROM receipts r JOIN locations l ON l.id = r.location_id LEFT JOIN users u ON u.id = r.received_by WHERE r.po_id = ? ORDER BY r.received_at DESC`, id).map((r) => ({
      ...r, lines: all<any>(`SELECT rl.*, s.sku FROM receipt_lines rl JOIN skus s ON s.id = rl.sku_id WHERE rl.receipt_id = ?`, r.id),
    }));
    const tasks = listTasks({ entityType: 'purchase_order', entityId: id });
    const activity = activityFor('purchase_order', id, 20);
    const locations = all<any>(`SELECT id, name FROM locations ORDER BY id`);
    const creator = get<any>(`SELECT u.name FROM purchase_orders po LEFT JOIN users u ON u.id = po.created_by WHERE po.id = ?`, id)?.name;
    const canEdit = allowed(c, 'purchasing', 'edit');
    const canManage = allowed(c, 'purchasing', 'manage');
    const closed = po.status === 'cancelled' || po.status === 'received';
    const openTotal = closed ? 0 : lines.reduce((n, l) => n + l.open, 0);
    const lateNow = ['ordered', 'partial'].includes(po.status) && po.expected_at && po.expected_at < nowIso();

    return c.html(
      <Layout
        title={`${po.number} · ${po.supplier}`}
        user={user}
        active="purchasing"
        flash={c.get('flash')}
        subtitle={<>Ship to {po.ship_to} · {po.ordered_at ? `ordered ${fmtDate(po.ordered_at)}` : 'not placed yet'}{creator ? ` by ${creator}` : ''} · <Status s={po.status} /></>}
        actions={<a class="btn" href="/purchasing">← All purchase orders</a>}
      >
        <div class="kpis">
          <Kpi label="Ordered" value={po.qty_ordered} hint={`${po.lines} line${po.lines === 1 ? '' : 's'} · ${money(po.value)} at cost`} />
          <Kpi label="Received" value={po.qty_received} tone={po.qty_received ? 'ok' : 'neutral'} hint={receipts.length ? `${receipts.length} delivery${receipts.length === 1 ? '' : 'ies'}` : 'Nothing arrived yet'} />
          <Kpi label="Still open" value={openTotal} tone={openTotal ? 'info' : 'neutral'} hint={po.status === 'draft' ? 'Draft — supplier has not been asked yet' : 'On the way, not on our shelf'} />
          <Kpi label="Expected" value={po.expected_at ? fmtDate(po.expected_at) : '—'} tone={lateNow ? 'bad' : 'neutral'} hint={lateNow ? 'Late — chase the supplier' : sup?.lead_time_days ? `Lead time ${sup.lead_time_days} days` : ''} />
        </div>

        {po.status === 'draft' ? (
          <div class="callout warn">
            <strong>Draft — nothing has been ordered</strong>
            {po.notes ?? 'This PO has not been sent to the supplier.'} Units on this draft are not “on the way”.
            {canManage ? (
              <form method="post" action={`/purchasing/${id}/place`} class="row" style="margin-top:8px">
                <label class="field" style="font-weight:400">Expected<input type="date" name="expected" value={inputDate(addDays(now(), sup?.lead_time_days ?? 5).toISOString())} /></label>
                <button class="btn primary">Place order with {po.supplier}</button>
              </form>
            ) : null}
          </div>
        ) : po.notes ? <div class="callout info"><strong>Notes</strong>{po.notes}</div> : null}

        <div class="split">
          <div>
            <Card title="Lines" class="flush">
              <table class="table">
                <thead><tr><th>SKU</th><th>Item</th><th class="num">Ordered</th><th class="num">Received</th><th class="num">Damaged</th><th class="num">Open</th><th class="num">Unit cost</th><th class="num">Line</th></tr></thead>
                <tbody>
                  {lines.map((l) => (
                    <tr class={l.open && po.status === 'partial' ? 'row-warn' : ''}>
                      <td class="mono"><a href={`/inventory/skus/${l.sid}`}>{l.sku}</a></td>
                      <td>{l.name}</td>
                      <td class="num">{l.qty_ordered}</td>
                      <td class="num">{l.received}</td>
                      <td class="num">{l.damaged ? <span style="color:var(--bad)">{l.damaged}</span> : <span class="muted">0</span>}</td>
                      <td class="num"><strong>{closed ? 0 : l.open}</strong></td>
                      <td class="num">{money(l.unit_cost)}</td>
                      <td class="num">{money(round2(l.qty_ordered * (l.unit_cost ?? 0)))}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </Card>

            {canEdit && ['ordered', 'partial'].includes(po.status) && openTotal > 0 ? (
              <Card title="Receive a delivery" sub="Enter what physically arrived. Good units are added to that location's stock immediately; damaged units are recorded but not added.">
                <form method="post" action={`/purchasing/${id}/receive`} class="stack-form">
                  <table class="table compact">
                    <thead><tr><th>SKU</th><th class="num">Open</th><th style="width:130px">Received</th><th style="width:130px">Of which damaged</th></tr></thead>
                    <tbody>
                      {lines.filter((l) => l.open > 0).map((l) => (
                        <tr>
                          <td class="mono">{l.sku}<span class="sub">{l.name}</span></td>
                          <td class="num">{l.open}</td>
                          <td><input type="number" name={`qty_${l.id}`} min="0" max={String(l.open)} value="0" /></td>
                          <td><input type="number" name={`dmg_${l.id}`} min="0" max={String(l.open)} value="0" /></td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  <div class="form-grid">
                    <label class="field">Received at<select name="location_id">{locations.map((l) => <option value={l.id} selected={l.id === po.ship_to_id}>{l.name}</option>)}</select></label>
                    <label class="field full">Note<input type="text" name="note" placeholder="Packing slip says… / cartons damaged / backorder info" /></label>
                  </div>
                  <div><button class="btn primary">Record delivery</button></div>
                </form>
              </Card>
            ) : null}

            <Card title="Deliveries received" class="flush">
              {receipts.length ? (
                <table class="table">
                  <thead><tr><th>When</th><th>Where</th><th>What</th><th>By</th><th>Note</th></tr></thead>
                  <tbody>
                    {receipts.map((r) => (
                      <tr>
                        <td class="nowrap">{fmtDateTime(r.received_at)}</td>
                        <td>{r.location}</td>
                        <td>{r.lines.map((l: any) => <div class="small"><span class="mono">{l.sku}</span> × {l.qty_received}{l.qty_damaged ? ` (${l.qty_damaged} damaged)` : ''}</div>)}</td>
                        <td>{r.by_name}</td>
                        <td class="small">{r.note}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              ) : <Empty>Nothing received yet.</Empty>}
            </Card>
          </div>

          <div>
            <Card title="Supplier">
              <div class="stack-sm">
                <strong>{sup?.name}</strong>
                <span class="small">{sup?.contact_name} · <a href={`mailto:${sup?.email}`}>{sup?.email}</a> · {sup?.phone}</span>
                <span class="small muted">Lead time {sup?.lead_time_days} days · {sup?.terms}</span>
              </div>
              {po.quote_id ? <p class="small" style="margin-top:10px">Ordered for customer quote <a href={`/inbox/quotes/${po.quote_id}`}>{po.quote_number}</a>.</p> : null}
              {canManage && ['draft', 'ordered'].includes(po.status) ? (
                <form method="post" action={`/purchasing/${id}/cancel`} onsubmit="return confirm('Cancel this purchase order?')" style="margin-top:10px">
                  <button class="btn small danger">Cancel PO</button>
                </form>
              ) : null}
              {canManage && po.status === 'partial' ? (
                <form method="post" action={`/purchasing/${id}/close`} onsubmit="return confirm('Close the PO and stop waiting for the remaining units?')" style="margin-top:10px">
                  <button class="btn small">Close remainder (won’t arrive)</button>
                </form>
              ) : null}
            </Card>

            <Card title={`Tasks (${tasks.length})`}>
              {tasks.length ? (
                <ul class="list">
                  {tasks.map((t) => <li><a href={`/tasks/${t.id}`} class="item-title">{t.title}</a><div class="item-meta"><Status s={t.status} label={STATUS_LABEL[t.status]} /><Person name={t.owner_name} /><Due d={t.due_at} done={t.status === 'done'} /></div></li>)}
                </ul>
              ) : <p class="muted small">No tasks linked.</p>}
              <NewTaskForm entityType="purchase_order" entityId={id} returnTo={`/purchasing/${id}`} title={lateNow ? `Chase ${po.number} with ${po.supplier}` : ''} doneCriteria={lateNow ? 'Written ETA from the supplier for every open line, or the remainder cancelled with an alternative source.' : ''} />
            </Card>

            <Card title="History">
              {activity.length ? (
                <ul class="timeline">{activity.map((a) => <li><div>{a.detail ?? a.action}</div><div class="when">{a.user_name ?? 'System'} · {fmtDateTime(a.at)}</div></li>)}</ul>
              ) : <p class="muted small">No history yet.</p>}
            </Card>
          </div>
        </div>
      </Layout>,
    );
  });

  app.post('/purchasing/:id/receive', async (c) => {
    if (!allowed(c, 'purchasing', 'edit')) return deny(c);
    const id = Number(c.req.param('id'));
    const f = await formData(c);
    const user = c.get('user');
    return act(c, () => {
      const po = get<any>(`SELECT * FROM purchase_orders WHERE id = ?`, id);
      if (!po || !['ordered', 'partial'].includes(po.status)) throw new Error('Only placed purchase orders can be received.');
      const loc = Number(f.location_id) || po.ship_to_location_id;
      const locName = get<any>(`SELECT name FROM locations WHERE id = ?`, loc)?.name;
      const lines = lineState(id);
      const got = lines.map((l) => ({ l, qty: Number(f[`qty_${l.id}`] || 0), dmg: Number(f[`dmg_${l.id}`] || 0) })).filter((x) => x.qty > 0);
      if (!got.length) throw new Error('Enter at least one received quantity.');
      for (const x of got) {
        if (!Number.isInteger(x.qty) || x.qty < 0) throw new Error('Quantities must be whole numbers.');
        if (x.qty > x.l.open) throw new Error(`${x.l.sku}: received ${x.qty} but only ${x.l.open} open on this PO.`);
        if (x.dmg > x.qty) throw new Error(`${x.l.sku}: damaged can't exceed received.`);
      }
      let summary = '';
      tx(() => {
        const rid = insert('receipts', { po_id: id, location_id: loc, received_at: nowIso(), received_by: user.id, note: f.note?.trim() || null });
        for (const x of got) {
          insert('receipt_lines', { receipt_id: rid, po_line_id: x.l.id, sku_id: x.l.sku_id, qty_received: x.qty, qty_damaged: x.dmg });
          const good = x.qty - x.dmg;
          if (good > 0) {
            const exists = get(`SELECT 1 FROM inventory_levels WHERE sku_id = ? AND location_id = ?`, x.l.sku_id, loc);
            if (exists) run(`UPDATE inventory_levels SET on_hand = on_hand + ?, synced_at = ? WHERE sku_id = ? AND location_id = ?`, good, nowIso(), x.l.sku_id, loc);
            else insert('inventory_levels', { sku_id: x.l.sku_id, location_id: loc, on_hand: good, reserved: 0, synced_at: nowIso() });
          }
          logActivity({ userId: user.id, entityType: 'sku', entityId: x.l.sku_id, action: 'received', detail: `${x.l.sku}: ${good} received into ${locName} on ${po.number}${x.dmg ? ` (${x.dmg} damaged)` : ''}` });
        }
        const after = lineState(id);
        const status = after.every((l) => l.open === 0) ? 'received' : 'partial';
        update('purchase_orders', id, { status });
        summary = `${got.reduce((n, x) => n + x.qty - x.dmg, 0)} units added to ${locName} stock. ${po.number} is now ${status === 'received' ? 'fully received' : 'partially received'}.`;
        logActivity({ userId: user.id, entityType: 'purchase_order', entityId: id, action: 'received', detail: `${po.number}: delivery received at ${locName} — ${got.map((x) => `${x.l.sku} × ${x.qty}`).join(', ')}` });
      });
      return summary;
    }, `/purchasing/${id}`);
  });

  app.post('/purchasing/:id/place', async (c) => {
    if (!allowed(c, 'purchasing', 'manage')) return deny(c);
    const id = Number(c.req.param('id'));
    const f = await formData(c);
    return act(c, () => {
      const po = get<any>(`SELECT po.*, s.lead_time_days, s.name AS supplier FROM purchase_orders po JOIN suppliers s ON s.id = po.supplier_id WHERE po.id = ?`, id);
      if (!po || po.status !== 'draft') throw new Error('Only drafts can be placed.');
      update('purchase_orders', id, { status: 'ordered', ordered_at: nowIso(), expected_at: f.expected ? atLocal(f.expected, 12).toISOString() : addDays(now(), po.lead_time_days ?? 5).toISOString() });
      logActivity({ userId: c.get('user').id, entityType: 'purchase_order', entityId: id, action: 'ordered', detail: `${po.number} placed with ${po.supplier}` });
      return `${po.number} placed. Units now count as “on order” — not as stock until received.`;
    }, `/purchasing/${id}`);
  });

  app.post('/purchasing/:id/cancel', async (c) => {
    if (!allowed(c, 'purchasing', 'manage')) return deny(c);
    const id = Number(c.req.param('id'));
    return act(c, () => {
      const po = get<any>(`SELECT * FROM purchase_orders WHERE id = ?`, id);
      if (!po || !['draft', 'ordered'].includes(po.status)) throw new Error('This PO can’t be cancelled.');
      update('purchase_orders', id, { status: 'cancelled' });
      logActivity({ userId: c.get('user').id, entityType: 'purchase_order', entityId: id, action: 'cancelled', detail: `${po.number} cancelled` });
      return `${po.number} cancelled.`;
    }, `/purchasing/${id}`);
  });

  app.post('/purchasing/:id/close', async (c) => {
    if (!allowed(c, 'purchasing', 'manage')) return deny(c);
    const id = Number(c.req.param('id'));
    return act(c, () => {
      const po = get<any>(`SELECT * FROM purchase_orders WHERE id = ?`, id);
      if (!po || po.status !== 'partial') throw new Error('Only partially received POs can be closed.');
      update('purchase_orders', id, { status: 'received', notes: `${po.notes ? po.notes + ' ' : ''}Remainder closed on ${fmtDate(nowIso())} — will not arrive.` });
      logActivity({ userId: c.get('user').id, entityType: 'purchase_order', entityId: id, action: 'closed', detail: `${po.number}: remainder closed, will not arrive` });
      return `${po.number} closed. The remaining units no longer count as on order.`;
    }, `/purchasing/${id}`);
  });
}

export { Badge, titleCase };
