/** @jsxImportSource hono/jsx */
// Inventory & Catalogue — stock by product, SKU, bundle and location.
// "Supplier has it", "we ordered it" and "the store received it" are three different answers.
import type { FC } from 'hono/jsx';
import type { App, Ctx } from '../http.ts';
import { allowed, act, formData, setFlash, back } from '../http.ts';
import { Layout, Forbidden } from '../ui/layout.tsx';
import { Card, Kpi, Badge, Status, Empty, When, Person, Due } from '../ui/components.tsx';
import { NewTaskForm } from '../ui/taskform.tsx';
import { all, get, insert, run, tx } from '../db/db.ts';
import { money, titleCase, truncate } from '../lib/format.ts';
import { fmtDate, nowIso, addDays, now } from '../lib/time.ts';
import { logActivity } from '../lib/activity.ts';
import { listTasks, STATUS_LABEL } from '../domain/tasks.ts';
import { stockBySku, openPoLines, supplierAvailability, supplyStates, canPickupToday, countDiscrepancies, bundleContents, type SupplyState, type PickupAnswer } from '../domain/inventory.ts';

function deny(c: Ctx, msg = 'Your role can’t do that here.') {
  setFlash(c, 'error', msg);
  return back(c);
}

const STOCKED = `s.kind IN ('unit','bundle','accessory') AND p.category <> 'service'`;

const States: FC<{ s: SupplyState; store: string }> = ({ s, store }) => (
  <div class="states">
    <div class={`state ${s.supplier.available ? 'yes' : 'no'}`}>
      <div class="state-k">1 · Supplier has it</div>
      <div class="state-v">{s.supplier.available ? `Yes · ${s.supplier.qty}` : 'No'}</div>
      <div class="small muted">{s.supplier.detail}</div>
      <div class="small" style="margin-top:4px">Not our stock — needs a PO and delivery.</div>
    </div>
    <div class={`state ${s.ordered.yes ? 'yes' : 'no'}`}>
      <div class="state-k">2 · Ordered to {store}</div>
      <div class="state-v">{s.ordered.yes ? `Yes · ${s.ordered.qty} open` : 'No'}</div>
      <div class="small muted">{s.ordered.detail}</div>
      <div class="small" style="margin-top:4px">On the way — not on the shelf until received.</div>
    </div>
    <div class={`state ${s.received.qty > 0 ? 'yes' : 'no'}`}>
      <div class="state-k">3 · Received at {store}</div>
      <div class="state-v">{s.received.qty > 0 ? `${s.received.qty} available` : '0 available'}</div>
      <div class="small muted">{s.received.detail}</div>
      <div class="small" style="margin-top:4px">The only one that allows same-day pickup.</div>
    </div>
  </div>
);

const PickupResult: FC<{ a: PickupAnswer; store: string; skuId: number; mismatches: Array<{ sku: string; counted_qty: number; system_qty: number; counted_by: string | null }> }> = ({ a, store, skuId, mismatches }) => (
  <Card title="Can they pick it up today?" sub={`Answered from received, unreserved stock at ${store}.`} actions={<a class="btn small" href={`/inventory/skus/${skuId}`}>SKU details →</a>}>
    <div class={`callout ${a.answer === 'yes' ? 'ok' : a.answer === 'no' ? 'bad' : 'warn'}`}>
      <strong>{a.answer === 'yes' ? 'Yes' : a.answer === 'no' ? 'No' : 'Check first'}</strong>
      {a.headline}
    </div>
    <States s={a.states} store={store.replace(' Store', '')} />
    <div class="split-even" style="margin-top:12px">
      <div>
        <div class="section-title">Why</div>
        <ul class="evidence">{a.reasons.map((r) => <li>{r}</li>)}</ul>
      </div>
      <div>
        <div class="section-title">What we can offer the customer</div>
        {a.options.length ? <ul class="evidence">{a.options.map((o) => <li>{o.text}</li>)}</ul> : <p class="muted small">No alternatives in stock.</p>}
      </div>
    </div>
    {mismatches.length ? (
      <div class="callout warn" style="margin-top:12px;margin-bottom:0">
        <strong>Recent store count disagrees with the system at {store}</strong>
        {mismatches.map((m) => <div class="small">{m.sku}: counted {m.counted_qty} by {m.counted_by ?? 'staff'}, system says {m.system_qty}. Check the shelf before promising this kit.</div>)}
      </div>
    ) : null}
  </Card>
);

export function register(app: App) {
  app.get('/inventory', (c) => {
    const user = c.get('user');
    if (!allowed(c, 'inventory')) return c.html(<Forbidden user={user} module="inventory" />, 403);
    const q = (c.req.query('q') ?? '').trim();
    const cat = c.req.query('category') ?? '';
    const only = c.req.query('only') ?? '';
    const checkSku = Number(c.req.query('check_sku') ?? 0);
    const checkLoc = Number(c.req.query('check_loc') ?? 0);

    const locations = all<{ id: number; code: string; name: string; pickup: number }>(`SELECT id, code, name, pickup FROM locations ORDER BY id`);
    const pickupStores = locations.filter((l) => l.pickup);
    const skus = all<any>(
      `SELECT s.*, p.name AS product, p.category, p.id AS pid FROM skus s JOIN products p ON p.id = s.product_id WHERE ${STOCKED} AND s.active = 1
       ${cat ? 'AND p.category = ?' : ''} ${q ? 'AND (s.sku LIKE ? OR s.name LIKE ? OR p.name LIKE ?)' : ''} ORDER BY p.id, s.price`,
      ...(cat ? [cat] : []), ...(q ? [`%${q}%`, `%${q}%`, `%${q}%`] : []),
    ).map((s) => ({ ...s, stock: stockBySku(s.id), incoming: openPoLines(s.id).filter((l) => l.status !== 'draft').reduce((n, l) => n + l.qty_open, 0) }));
    const rows = only === 'gaps' ? skus.filter((s) => s.stock.some((r: any) => r.pickup && r.available === 0)) : skus;
    const allSkus = all<any>(`SELECT s.id, s.sku, s.name FROM skus s JOIN products p ON p.id = s.product_id WHERE ${STOCKED} AND s.kind IN ('unit','bundle') ORDER BY p.id, s.price`);
    const discrepancies = countDiscrepancies(14);
    const staleLocs = locations.filter((l) => skus[0]?.stock.find((r: any) => r.location_id === l.id)?.stale);
    const pickupAnswer = checkSku && checkLoc ? canPickupToday(checkSku, checkLoc) : null;
    const totals = skus.reduce((acc, s) => {
      for (const r of s.stock) acc.units += r.on_hand;
      for (const r of s.stock) acc.value += r.on_hand * (s.cost ?? 0);
      return acc;
    }, { units: 0, value: 0 });
    const zeroAtStore = skus.filter((s) => s.kind !== 'accessory' && s.stock.some((r: any) => r.pickup && r.available === 0)).length;

    // group by product
    const groups = new Map<string, any[]>();
    for (const s of rows) {
      if (!groups.has(s.product)) groups.set(s.product, []);
      groups.get(s.product)!.push(s);
    }

    return c.html(
      <Layout
        title="Inventory & Catalogue"
        user={user}
        active="inventory"
        flash={c.get('flash')}
        subtitle="Stock by product, SKU (the exact kit — RC-N3 vs RC 2 vs Fly More matters) and location. Available = on hand minus units reserved for other customers' orders."
      >
        <Card title="Can a customer pick it up today?" sub="Pick the exact kit and the store. The answer only counts stock that has been received and isn't reserved.">
          <form method="get" action="/inventory" class="row">
            <select name="check_sku" required style="width:auto;min-width:320px">
              <option value="">— Choose the exact SKU —</option>
              {allSkus.map((s) => <option value={s.id} selected={s.id === checkSku}>{`${s.name} (${s.sku})`}</option>)}
            </select>
            <select name="check_loc" style="width:auto">
              {pickupStores.map((l) => <option value={l.id} selected={l.id === checkLoc}>{l.name}</option>)}
            </select>
            <button class="btn primary">Check</button>
          </form>
        </Card>
        {pickupAnswer ? (
          <PickupResult
            a={pickupAnswer}
            skuId={checkSku}
            store={locations.find((l) => l.id === checkLoc)?.name ?? ''}
            mismatches={discrepancies.filter((d) => d.location_id === checkLoc && get<any>(`SELECT 1 FROM skus a JOIN skus b ON a.product_id = b.product_id WHERE a.id = ? AND b.id = ?`, d.sku_id, checkSku))}
          />
        ) : null}

        <div class="kpis">
          <Kpi label="Units on hand" value={totals.units.toLocaleString()} hint="All locations, stocked SKUs" />
          <Kpi label="Stock value at cost" value={money(totals.value)} />
          <Kpi label="Kits with 0 available at a store" value={zeroAtStore} tone={zeroAtStore ? 'warn' : 'ok'} href="/inventory?only=gaps" hint="Same-day pickup not possible there" />
          <Kpi label="Count mismatches (14 days)" value={discrepancies.length} tone={discrepancies.length ? 'bad' : 'ok'} href="#counts" hint="Store count ≠ system" />
        </div>

        {staleLocs.length ? (
          <div class="callout warn">
            <strong>Stock for {staleLocs.map((l) => l.name).join(', ')} may be out of date</strong>
            The feed that updates it is not current (see <a href="/data-health">Data Health</a>). Numbers marked ⚠ should be confirmed by phone before promising anything.
          </div>
        ) : null}

        <form method="get" action="/inventory" class="filters">
          <input type="search" name="q" value={q} placeholder="SKU, kit or product" style="min-width:240px" />
          <select name="category">
            <option value="">All categories</option>
            {['consumer', 'enterprise', 'agriculture', 'accessory'].map((k) => <option value={k} selected={cat === k}>{titleCase(k)}</option>)}
          </select>
          <select name="only">
            <option value="">All SKUs</option>
            <option value="gaps" selected={only === 'gaps'}>0 available at a pickup store</option>
          </select>
          <button class="btn">Filter</button>
        </form>

        <Card class="flush" title={`Catalogue (${rows.length} SKUs)`} sub="Each store column: available (on hand / reserved). Incoming = ordered from suppliers, not yet received.">
          {rows.length ? (
            <div class="table-wrap">
              <table class="table">
                <thead>
                  <tr>
                    <th>SKU</th><th>Kit</th><th class="num">Price</th>
                    {locations.map((l) => <th class="num">{l.code}</th>)}
                    <th class="num">Incoming</th>
                  </tr>
                </thead>
                <tbody>
                  {[...groups.entries()].map(([product, list]) => (
                    <>
                      <tr><td colSpan={4 + locations.length} style="background:var(--panel-2);font-weight:650">{product}</td></tr>
                      {list.map((s) => (
                        <tr>
                          <td class="mono nowrap"><a href={`/inventory/skus/${s.id}`}>{s.sku}</a></td>
                          <td>{s.name}{s.kind === 'bundle' ? <span class="sub">Bundle</span> : null}</td>
                          <td class="num">{money(s.price)}</td>
                          {s.stock.map((r: any) => {
                            const mm = discrepancies.find((d) => d.sku_id === s.id && d.location_id === r.location_id);
                            return (
                              <td class="num" title={`${r.on_hand} on hand, ${r.reserved} reserved${r.reserved_note ? ` — ${r.reserved_note}` : ''}${r.stale ? ' — data not current' : ''}${mm ? ` — store counted ${mm.counted_qty}` : ''}`}>
                                <strong style={r.available === 0 ? (r.pickup ? 'color:var(--bad)' : 'color:var(--muted)') : ''}>{r.available}</strong>
                                <span class="sub">{r.on_hand}/{r.reserved}{r.stale ? ' ⚠' : ''}</span>
                                {mm ? <span class="sub" style="color:var(--bad)">counted {mm.counted_qty}</span> : null}
                              </td>
                            );
                          })}
                          <td class="num">{s.incoming ? <Badge tone="info">{s.incoming} on order</Badge> : <span class="muted">—</span>}</td>
                        </tr>
                      ))}
                    </>
                  ))}
                </tbody>
              </table>
            </div>
          ) : <Empty>No SKUs match.</Empty>}
        </Card>

        <Card title="Store counts that don’t match the system" id="counts" class="flush" sub="Physical counts from the last 14 days where counted ≠ system quantity. Sales may promise stock that isn't there (or miss stock that is).">
          {discrepancies.length ? (
            <table class="table">
              <thead><tr><th>SKU</th><th>Location</th><th class="num">Counted</th><th class="num">System</th><th class="num">Diff</th><th>Counted by</th><th>Note</th></tr></thead>
              <tbody>
                {discrepancies.map((d) => (
                  <tr class="row-bad">
                    <td class="mono"><a href={`/inventory/skus/${d.sku_id}`}>{d.sku}</a><span class="sub">{d.name}</span></td>
                    <td>{d.location}</td>
                    <td class="num">{d.counted_qty}</td>
                    <td class="num">{d.system_qty}</td>
                    <td class="num" style="color:var(--bad)">{d.counted_qty - d.system_qty > 0 ? '+' : ''}{d.counted_qty - d.system_qty}</td>
                    <td>{d.counted_by}<span class="sub"><When d={d.counted_at} /></span></td>
                    <td class="small">{d.note}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : <Empty>All recent counts match the system.</Empty>}
        </Card>
      </Layout>,
    );
  });

  app.get('/inventory/skus/:id', (c) => {
    const user = c.get('user');
    if (!allowed(c, 'inventory')) return c.html(<Forbidden user={user} module="inventory" />, 403);
    const id = Number(c.req.param('id'));
    const sku = get<any>(`SELECT s.*, p.name AS product, p.category, p.page_path FROM skus s JOIN products p ON p.id = s.product_id WHERE s.id = ?`, id);
    if (!sku) return c.notFound();
    const stock = stockBySku(id);
    const pickupStores = stock.filter((r) => r.pickup);
    const contents = bundleContents(id);
    const suppliers = supplierAvailability(id);
    const pos = openPoLines(id);
    const receipts = all<any>(
      `SELECT rl.qty_received, rl.qty_damaged, r.received_at, r.note, po.number, po.id AS po_id, l.name AS location, u.name AS by_name
       FROM receipt_lines rl JOIN receipts r ON r.id = rl.receipt_id JOIN purchase_orders po ON po.id = r.po_id JOIN locations l ON l.id = r.location_id LEFT JOIN users u ON u.id = r.received_by
       WHERE rl.sku_id = ? ORDER BY r.received_at DESC LIMIT 10`, id,
    );
    const counts = all<any>(`SELECT sc.*, l.name AS location, u.name AS by_name FROM stock_counts sc JOIN locations l ON l.id = sc.location_id LEFT JOIN users u ON u.id = sc.counted_by WHERE sc.sku_id = ? ORDER BY sc.counted_at DESC LIMIT 10`, id);
    const asks = all<any>(
      `SELECT cv.id, cv.subject, cv.created_at, cv.status, cv.waiting_on, c.name FROM conversations cv JOIN customers c ON c.id = cv.customer_id WHERE cv.product_sku_id = ? AND cv.created_at >= ? ORDER BY cv.created_at DESC`,
      id, addDays(now(), -30).toISOString(),
    );
    const reservations = all<any>(
      `SELECT o.id, o.number, o.fulfillment_status, o.placed_at, l.name AS location, c.name AS customer FROM orders o JOIN order_lines ol ON ol.order_id = o.id LEFT JOIN locations l ON l.id = o.location_id LEFT JOIN customers c ON c.id = o.customer_id
       WHERE ol.sku_id = ? AND o.fulfillment_status IN ('unfulfilled','ready_for_pickup') ORDER BY o.placed_at`, id,
    );
    const sold30 = get<{ n: number }>(`SELECT COALESCE(SUM(ol.qty),0) n FROM order_lines ol JOIN orders o ON o.id = ol.order_id WHERE ol.sku_id = ? AND o.placed_at >= ?`, id, addDays(now(), -30).toISOString())!.n;
    const tasks = listTasks({ entityType: 'sku', entityId: id });
    const locations = all<{ id: number; name: string }>(`SELECT id, name FROM locations ORDER BY id`);
    const stocked = sku.category !== 'service' && sku.kind !== 'service';

    return c.html(
      <Layout
        title={sku.name}
        user={user}
        active="inventory"
        flash={c.get('flash')}
        subtitle={<><span class="mono">{sku.sku}</span> · {sku.product} · {titleCase(sku.kind)} · {money(sku.price)}{sku.cost ? ` (cost ${money(sku.cost)})` : ''}{sku.page_path ? <> · <span class="muted">web page {sku.page_path}</span></> : null}</>}
        actions={<a class="btn" href="/inventory">← Catalogue</a>}
      >
        {stocked ? (
          <>
            <div class="kpis">
              <Kpi label="Available now (all locations)" value={stock.reduce((n, r) => n + r.available, 0)} hint={`${stock.reduce((n, r) => n + r.on_hand, 0)} on hand · ${stock.reduce((n, r) => n + r.reserved, 0)} reserved`} />
              <Kpi label="On order (not received)" value={pos.filter((l) => l.status !== 'draft').reduce((n, l) => n + l.qty_open, 0)} tone="info" hint={pos.length ? pos.map((l) => l.number).join(', ') : 'Nothing on order'} />
              <Kpi label="Supplier stock" value={suppliers.reduce((n, s) => n + s.qty_available, 0)} hint="Theirs, not ours" />
              <Kpi label="Sold (30 days)" value={sold30} />
              <Kpi label="Customer questions (30 days)" value={asks.length} tone={asks.length ? 'info' : 'neutral'} />
            </div>

            <Card title="Stock by location" class="flush">
              <table class="table">
                <thead><tr><th>Location</th><th class="num">On hand</th><th class="num">Reserved</th><th class="num">Available</th><th>Reserved for</th><th>Data</th></tr></thead>
                <tbody>
                  {stock.map((r) => (
                    <tr class={r.pickup && r.available === 0 ? 'row-warn' : ''}>
                      <td><strong>{r.location}</strong><span class="sub">{r.pickup ? 'Pickup store' : 'Ships / transfers only'}</span></td>
                      <td class="num">{r.on_hand}</td>
                      <td class="num">{r.reserved}</td>
                      <td class="num"><strong style={r.available === 0 ? 'color:var(--bad)' : 'color:var(--ok)'}>{r.available}</strong></td>
                      <td class="small">{r.reserved_note ?? (r.reserved ? 'Reserved' : '—')}</td>
                      <td>{r.stale ? <Badge tone="warn" title="The feed for this location is not current">⚠ Not current — confirm by phone</Badge> : <span class="muted small">Synced <When d={r.synced_at} /></span>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </Card>

            {pickupStores.map((r) => (
              <Card title={`At ${r.location}: supplier vs ordered vs received`} sub="Three separate questions. Only the third allows a same-day pickup promise.">
                <States s={supplyStates(id, r.location_id)} store={r.location.replace(' Store', '')} />
              </Card>
            ))}
          </>
        ) : <div class="callout info"><strong>Service item</strong>This SKU is a service (training seat / protection plan) — it has no stock.</div>}

        <div class="split-even">
          <div>
            {contents.length ? (
              <Card title="What’s in the box" sub="From the bundle definition — use this to answer “how many batteries?” questions.">
                <table class="table compact">
                  <tbody>{contents.map((b) => <tr><td class="num" style="width:50px">{b.qty}×</td><td>{b.item}{b.component_sku_id ? <> · <a href={`/inventory/skus/${b.component_sku_id}`} class="small">spare SKU</a></> : null}</td></tr>)}</tbody>
                </table>
              </Card>
            ) : null}

            {stocked ? (
              <Card title="Supply pipeline" class="flush">
                <div style="padding:0 18px"><div class="section-title">Supplier availability (their stock)</div></div>
                {suppliers.length ? (
                  <table class="table compact">
                    <thead><tr><th>Supplier</th><th class="num">Available</th><th class="num">Unit cost</th><th>Lead time</th><th>Checked</th></tr></thead>
                    <tbody>{suppliers.map((s) => <tr><td>{s.supplier}</td><td class="num">{s.qty_available}</td><td class="num">{money(s.unit_cost)}</td><td>{s.lead_time_days} days</td><td><When d={s.checked_at} /></td></tr>)}</tbody>
                  </table>
                ) : <Empty>No supplier feed for this SKU.</Empty>}
                <div style="padding:0 18px"><div class="section-title">Open purchase orders (ordered, not received)</div></div>
                {pos.length ? (
                  <table class="table compact">
                    <thead><tr><th>PO</th><th>Status</th><th>To</th><th class="num">Ordered</th><th class="num">Received</th><th class="num">Open</th><th>ETA</th></tr></thead>
                    <tbody>{pos.map((l) => <tr><td><a href={`/purchasing/${l.po_id}`}>{l.number}</a><span class="sub">{l.supplier}</span></td><td><Status s={l.status} /></td><td>{l.ship_to}</td><td class="num">{l.qty_ordered}</td><td class="num">{l.qty_received}</td><td class="num"><strong>{l.qty_open}</strong></td><td>{l.status === 'draft' ? <span class="muted">Not placed</span> : <Due d={l.expected_at} />}</td></tr>)}</tbody>
                  </table>
                ) : <Empty>Nothing on order.</Empty>}
                <div style="padding:0 18px"><div class="section-title">Recently received</div></div>
                {receipts.length ? (
                  <table class="table compact">
                    <thead><tr><th>Received</th><th>PO</th><th>At</th><th class="num">Qty</th><th>By</th></tr></thead>
                    <tbody>{receipts.map((r) => <tr><td>{fmtDate(r.received_at)}</td><td><a href={`/purchasing/${r.po_id}`}>{r.number}</a></td><td>{r.location}</td><td class="num">{r.qty_received}{r.qty_damaged ? <span class="sub" style="color:var(--bad)">{r.qty_damaged} damaged</span> : null}</td><td>{r.by_name}</td></tr>)}</tbody>
                  </table>
                ) : <Empty>No receipts recorded.</Empty>}
              </Card>
            ) : null}

            {reservations.length ? (
              <Card title="Orders waiting for this item" class="flush" sub="These orders are why units show as reserved.">
                <table class="table compact">
                  <tbody>{reservations.map((o) => <tr><td><a href={`/orders/${o.id}`}>{o.number}</a></td><td>{o.customer ?? 'Walk-in'}</td><td>{o.location}</td><td><Status s={o.fulfillment_status} /></td></tr>)}</tbody>
                </table>
              </Card>
            ) : null}
          </div>

          <div>
            {stocked ? (
              <Card title="Stock counts" sub="Record what is physically on the shelf. A mismatch with the system becomes an AI insight for a manager.">
                <form method="post" action={`/inventory/skus/${id}/count`} class="form-grid" style="margin-bottom:12px">
                  <label class="field">Location<select name="location_id">{locations.map((l) => <option value={l.id} selected={l.id === user.location_id}>{l.name}</option>)}</select></label>
                  <label class="field">Counted qty<input type="number" name="counted_qty" min="0" required /></label>
                  <label class="field full">Note<input type="text" name="note" placeholder="Where you looked, anything odd" /></label>
                  {allowed(c, 'inventory', 'manage') ? (
                    <label class="field full" style="font-weight:400"><span><input type="checkbox" name="apply" value="1" /> Also correct the system quantity to the counted number</span></label>
                  ) : null}
                  <div><button class="btn primary">Record count</button></div>
                </form>
                {counts.length ? (
                  <table class="table compact">
                    <thead><tr><th>When</th><th>Where</th><th class="num">Counted</th><th class="num">System</th><th>By</th></tr></thead>
                    <tbody>
                      {counts.map((k) => (
                        <tr class={k.counted_qty !== k.system_qty ? 'row-bad' : ''}>
                          <td class="nowrap"><When d={k.counted_at} /></td><td>{k.location}</td><td class="num">{k.counted_qty}</td><td class="num">{k.system_qty}</td>
                          <td>{k.by_name}{k.note ? <span class="sub">{truncate(k.note, 80)}</span> : null}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                ) : <p class="muted small">No counts recorded.</p>}
              </Card>
            ) : null}

            <Card title={`Customers asking about it (30 days): ${asks.length}`}>
              {asks.length ? (
                <ul class="list">
                  {asks.map((a) => (
                    <li>
                      <a href={`/inbox/${a.id}`}>{a.subject}</a>
                      <div class="item-meta"><span>{a.name}</span><When d={a.created_at} />{a.status === 'open' && a.waiting_on === 'us' ? <Badge tone="bad">Waiting on us</Badge> : <Status s={a.status} />}</div>
                    </li>
                  ))}
                </ul>
              ) : <p class="muted small">No recent inquiries mention this SKU.</p>}
            </Card>

            <Card title={`Tasks (${tasks.length})`}>
              {tasks.length ? (
                <ul class="list">
                  {tasks.map((t) => (
                    <li><a href={`/tasks/${t.id}`} class="item-title">{t.title}</a><div class="item-meta"><Status s={t.status} label={STATUS_LABEL[t.status]} /><Person name={t.owner_name} /><Due d={t.due_at} done={t.status === 'done'} /></div></li>
                  ))}
                </ul>
              ) : <p class="muted small">No tasks linked.</p>}
              <NewTaskForm entityType="sku" entityId={id} returnTo={`/inventory/skus/${id}`} title={`Recount ${sku.sku}`} doneCriteria={`Count ${sku.name} (${sku.sku}) on shelf, back room and demo area. Hand back counted qty, system qty, the explanation and the adjustment made.`} />
            </Card>
          </div>
        </div>
      </Layout>,
    );
  });

  app.post('/inventory/skus/:id/count', async (c) => {
    if (!allowed(c, 'inventory')) return deny(c);
    const id = Number(c.req.param('id'));
    const f = await formData(c);
    const user = c.get('user');
    return act(c, () => {
      const qty = Number(f.counted_qty);
      const loc = Number(f.location_id);
      if (!Number.isInteger(qty) || qty < 0) throw new Error('Enter a whole number counted.');
      const sku = get<any>(`SELECT sku FROM skus WHERE id = ?`, id);
      const level = get<any>(`SELECT on_hand FROM inventory_levels WHERE sku_id = ? AND location_id = ?`, id, loc);
      const locName = get<any>(`SELECT name FROM locations WHERE id = ?`, loc)?.name;
      const systemQty = level?.on_hand ?? 0;
      const apply = f.apply === '1' && allowed(c, 'inventory', 'manage');
      tx(() => {
        insert('stock_counts', { sku_id: id, location_id: loc, counted_qty: qty, system_qty: systemQty, counted_by: user.id, counted_at: nowIso(), note: f.note?.trim() || null });
        if (apply && qty !== systemQty) {
          if (level) update_level(id, loc, qty);
          else insert('inventory_levels', { sku_id: id, location_id: loc, on_hand: qty, reserved: 0, synced_at: nowIso() });
        }
        logActivity({ userId: user.id, entityType: 'sku', entityId: id, action: 'stock_count', detail: `${sku.sku} at ${locName}: counted ${qty}, system ${systemQty}${apply && qty !== systemQty ? ' — system corrected' : ''}` });
      });
      if (qty === systemQty) return 'Count recorded — matches the system.';
      return apply ? `Count recorded and system corrected from ${systemQty} to ${qty}.` : `Count recorded: ${qty} vs system ${systemQty}. A manager will see the mismatch in AI Insights.`;
    }, `/inventory/skus/${id}`);
  });
}

function update_level(skuId: number, locId: number, qty: number) {
  run(`UPDATE inventory_levels SET on_hand = ?, synced_at = ? WHERE sku_id = ? AND location_id = ?`, qty, nowIso(), skuId, locId);
}
