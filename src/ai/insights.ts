// AI Insights: findings drawn from real records. Each one carries its evidence and a ready-to-assign
// task (owner, due date, done criteria, what to hand back) so a manager can turn it into work in one click.
import { all, get, insert, update } from '../db/db.ts';
import { addDays, addHours, now, nowIso, fmtDate, rel, localDayAt } from '../lib/time.ts';
import { money, parseJson } from '../lib/format.ts';
import { createTask, type NewTask } from '../domain/tasks.ts';
import { countDiscrepancies, stockBySku, openPoLines } from '../domain/inventory.ts';
import { listSources } from '../domain/dataHealth.ts';
import { financeQueue, unmatchedBankLines, paymentBankState } from '../domain/orders.ts';
import { customerStillWaiting } from '../domain/tasks.ts';
import type { User } from '../lib/auth.ts';

export interface InsightInput {
  kind: string;
  title: string;
  summary: string;
  evidence: Array<{ label: string; href?: string | null }>;
  severity: 'low' | 'medium' | 'high';
  entity_type?: string | null;
  entity_id?: number | null;
  fingerprint: string;
  task: NewTask & { owner_hint?: string };
}

const FALLBACK_ROLE: Record<string, string[]> = { owen: ['staff', 'ops'], aisha: ['staff', 'ops'], ethan: ['ops', 'manager'], hannah: ['finance', 'manager'], marcus: ['manager', 'owner'], priya: ['sales', 'manager'], daniel: ['sales', 'manager'], sofia: ['sales', 'manager'], leo: ['marketing', 'manager'] };
/** Demo staff by name; with live data, the first active person in the matching role. */
const userByEmail = (prefix: string) =>
  get<{ id: number; name: string }>(`SELECT id, name FROM users WHERE email LIKE ? AND active = 1`, `${prefix}@%`)
  ?? (FALLBACK_ROLE[prefix] ?? ['manager', 'owner']).map((r) => get<{ id: number; name: string }>(`SELECT id, name FROM users WHERE role = ? AND active = 1 ORDER BY id LIMIT 1`, r)).find(Boolean);
const hasOpenTask = (type: string, id: number) => !!get(`SELECT 1 FROM tasks WHERE entity_type = ? AND entity_id = ? AND status IN ('todo','in_progress','blocked','in_review','returned')`, type, id);
const tomorrow5 = () => localDayAt(1, 17).toISOString();

export function detect(): InsightInput[] {
  const out: InsightInput[] = [];

  // 1. store count doesn't match the system
  for (const d of countDiscrepancies(14)) {
    const store = get<any>(`SELECT code FROM locations WHERE id = ?`, d.location_id).code;
    const demoOwner = store === 'VAN' ? userByEmail('owen') : store === 'TOR' ? userByEmail('aisha') : undefined;
    const owner = demoOwner
      ?? get<{ id: number; name: string }>(`SELECT id, name FROM users WHERE location_id = ? AND role IN ('staff','ops') AND active = 1 ORDER BY id LIMIT 1`, d.location_id) ?? userByEmail('ethan');
    const demand = get<{ n: number }>(`SELECT COUNT(*) n FROM conversations WHERE product_sku_id = ? AND created_at >= ?`, d.sku_id, addDays(now(), -14).toISOString())!.n;
    const diff = d.counted_qty - d.system_qty;
    out.push({
      kind: 'stock_mismatch', severity: demand > 0 || Math.abs(diff) > 1 ? 'high' : 'medium',
      title: `${d.sku} at ${d.location}: counted ${d.counted_qty}, system says ${d.system_qty}`,
      summary: `${d.counted_by ?? 'Staff'} counted ${d.counted_qty} on ${fmtDate(d.counted_at)}; the inventory system shows ${d.system_qty} (${diff > 0 ? '+' : ''}${diff}). ${d.note ? `Note: “${d.note}”. ` : ''}${demand ? `${demand} customer inquiries mention this SKU in the last 14 days — sales may promise stock that isn't there.` : ''}`,
      evidence: [{ label: `Count by ${d.counted_by}`, href: `/inventory/skus/${d.sku_id}` }, { label: `${d.sku} stock by location`, href: `/inventory/skus/${d.sku_id}` }],
      entity_type: 'sku', entity_id: d.sku_id, fingerprint: `count:${d.id}`,
      task: {
        title: `Recount ${d.name} (${d.sku}) at ${d.location} and correct the system`,
        description: `System ${d.system_qty} vs counted ${d.counted_qty} on ${fmtDate(d.counted_at)}.${d.note ? ` Counter's note: “${d.note}”` : ''}`,
        done_criteria: `Count ${d.sku} (${d.name} — this exact kit) on the shelf, back room and demo area at ${d.location}. Hand back: (1) counted qty, (2) system qty, (3) the explanation — sold but not recorded / transfer not received / demo unit / damaged, (4) the adjustment you made in Shopify with its reason code. Attach a shelf photo.`,
        owner_id: owner?.id ?? null, reviewer_id: userByEmail('marcus')?.id ?? null, due_at: tomorrow5(), priority: demand ? 'high' : 'normal', entity_type: 'sku', entity_id: d.sku_id, source: 'ai_insight',
      },
    });
  }

  // 2. money that should be in the bank but isn't
  for (const o of financeQueue()) {
    const payments = all<any>(`SELECT * FROM payments WHERE order_id = ?`, o.id);
    for (const p of payments) {
      const b = paymentBankState(p);
      if (b.state !== 'missing') continue;
      out.push({
        kind: 'payment_not_in_bank', severity: p.amount > 2000 ? 'high' : 'medium',
        title: `${o.number}: ${money(p.amount)} ${p.method} payment not found in the bank`,
        summary: `${o.customer_name ?? 'Customer'} — payment recorded ${fmtDate(p.captured_at)} (${p.gateway}${p.gateway_ref ? `, ref ${p.gateway_ref}` : ''}). The bank feed is synced past the expected posting date and there is no matching line. The order has already ${o.fulfillment_status === 'shipped' ? 'shipped' : `status ${o.fulfillment_status}`}.`,
        evidence: [{ label: o.number, href: `/orders/${o.id}` }, { label: 'Unmatched bank lines', href: '/orders?filter=finance' }],
        entity_type: 'order', entity_id: o.id, fingerprint: `bank:${p.id}`,
        task: { title: `Find the ${p.method} payment for ${o.number} in the bank`, done_criteria: `Either match the bank line to this payment (record the bank reference), or contact the customer for the transfer confirmation and record the expected date. If the money never arrived, put the order on hold and tell the owner.`, owner_id: userByEmail('hannah')?.id ?? null, due_at: tomorrow5(), priority: 'high', entity_type: 'order', entity_id: o.id, source: 'ai_insight' },
      });
    }
  }
  for (const b of unmatchedBankLines().filter((x) => x.amount > 0)) {
    out.push({
      kind: 'unexplained_deposit', severity: 'medium', title: `Bank deposit ${money(b.amount)} on ${fmtDate(b.posted_at)} has no matching order`,
      summary: `“${b.description}” (${b.reference}). It might be a customer paying by e-transfer without an order number, or a deposit for an order recorded under another name.`,
      evidence: [{ label: 'Orders & Cash — bank lines', href: '/orders?filter=finance' }], fingerprint: `deposit:${b.id}`,
      task: { title: `Identify bank deposit ${money(b.amount)} (${b.reference})`, done_criteria: 'Find the order/customer it belongs to and record the match, or note it as non-sales income.', owner_id: userByEmail('hannah')?.id ?? null, due_at: addDays(now(), 3).toISOString(), source: 'ai_insight' },
    });
  }

  // 3. refunds waiting on verification with nobody on it
  for (const r of all<any>(`SELECT r.*, o.number, o.id AS oid, c.name FROM refunds r JOIN orders o ON o.id = r.order_id LEFT JOIN customers c ON c.id = o.customer_id WHERE r.status = 'requested' AND r.requested_at < ?`, addHours(now(), -48).toISOString())) {
    if (hasOpenTask('order', r.oid)) continue;
    out.push({
      kind: 'refund_waiting', severity: 'high', title: `Refund on ${r.number} waiting ${rel(r.requested_at).replace(' ago', '')} with no one verifying it`,
      summary: `${r.name ?? 'Customer'} — ${money(r.amount)}, “${r.reason}”.`, evidence: [{ label: r.number, href: `/orders/${r.oid}` }], entity_type: 'order', entity_id: r.oid, fingerprint: `refund:${r.id}`,
      task: { title: `Verify refund on ${r.number}`, done_criteria: 'Decision recorded (approve/reject) with reason per the Returns handbook article; finance notified.', owner_id: userByEmail('ethan')?.id ?? null, reviewer_id: userByEmail('hannah')?.id ?? null, due_at: tomorrow5(), priority: 'high', entity_type: 'order', entity_id: r.oid, source: 'ai_insight' },
    });
  }

  // 4. data feeds that make other screens untrustworthy
  for (const s of listSources().filter((x) => x.fresh.state === 'error' || x.fresh.state === 'stale')) {
    out.push({
      kind: 'data_feed', severity: s.fresh.state === 'error' ? 'high' : 'medium', title: `${s.name}: ${s.fresh.state === 'error' ? 'sync failing' : 'data is stale'}`,
      summary: `${s.fresh.label}.${s.last_error ? ` Error: ${s.last_error}.` : ''} Affects: ${s.feeds}. Until fixed, “zero” on those screens may just mean “not synced”.`,
      evidence: [{ label: 'Data Health', href: '/data-health' }], entity_type: 'data_source', entity_id: s.id, fingerprint: `feed:${s.key}:${(s.last_success_at ?? '').slice(0, 10)}`,
      task: { title: `Restore the ${s.name} sync`, done_criteria: `Sync succeeds, Data Health shows it fresh, and missing records since ${fmtDate(s.last_success_at)} are back-filled (check the record count).`, owner_id: userByEmail('marcus')?.id ?? null, due_at: addHours(now(), 4).toISOString(), priority: 'urgent', entity_type: 'data_source', entity_id: s.id, source: 'ai_insight' },
    });
  }

  // 5. customers waiting with nobody assigned
  for (const c of all<any>(`SELECT cv.*, cu.name, cu.segment, cu.city FROM conversations cv JOIN customers cu ON cu.id = cv.customer_id WHERE cv.status = 'open' AND cv.waiting_on = 'us' AND cv.assigned_to IS NULL AND cv.last_inbound_at < ?`, addHours(now(), -2).toISOString())) {
    const owner = ['agriculture', 'enterprise', 'public_safety'].includes(c.segment) ? userByEmail('priya') : /Vancouver|Burnaby|Calgary|Victoria/.test(c.city ?? '') ? userByEmail('sofia') : userByEmail('daniel');
    out.push({
      kind: 'unassigned_customer', severity: 'high', title: `${c.name} has been waiting ${rel(c.last_inbound_at).replace(' ago', '')} — nobody assigned`,
      summary: `“${c.subject}”. Suggested owner: ${owner?.name} (${c.segment}${c.city ? `, ${c.city}` : ''}).`, evidence: [{ label: c.subject, href: `/inbox/${c.id}` }], entity_type: 'conversation', entity_id: c.id, fingerprint: `unassigned:${c.id}`,
      task: { title: `Reply to ${c.name}: ${c.subject}`, done_criteria: 'Customer answered (email sent from the conversation) and a follow-up date set if they need time.', owner_id: owner?.id ?? null, due_at: addHours(now(), 3).toISOString(), priority: 'high', entity_type: 'conversation', entity_id: c.id, source: 'ai_insight' },
    });
  }

  // 6. internal work done but the customer never heard back
  for (const t of all<any>(`SELECT * FROM tasks WHERE status = 'done' AND completed_at >= ?`, addDays(now(), -7).toISOString())) {
    const w = customerStillWaiting(t);
    if (!w) continue;
    out.push({
      kind: 'done_but_waiting', severity: 'high', title: `“${t.title}” is done, but ${w.customer} still has no reply`,
      summary: `The internal check was approved ${rel(t.completed_at)}. Result: ${t.result_note ?? '—'} The customer has been waiting since ${fmtDate(w.since)}${w.assignedTo ? `; conversation owner ${w.assignedTo}` : '; nobody owns the conversation'}.`,
      evidence: [{ label: 'Task', href: `/tasks/${t.id}` }, { label: 'Conversation', href: `/inbox/${w.conversationId}` }], entity_type: 'conversation', entity_id: w.conversationId, fingerprint: `waiting:${t.id}`,
      task: { title: `Tell ${w.customer} the result: ${t.title.replace(/^Check |^Confirm /, '')}`, done_criteria: 'Reply sent to the customer using the approved result, with the next step they should take.', owner_id: get<any>(`SELECT assigned_to FROM conversations WHERE id = ?`, w.conversationId)?.assigned_to ?? t.owner_id, due_at: addHours(now(), 2).toISOString(), priority: 'urgent', entity_type: 'conversation', entity_id: w.conversationId, source: 'ai_insight' },
    });
  }

  // 7. a pickup store is out of a kit customers are asking for
  for (const s of all<any>(`SELECT DISTINCT cv.product_sku_id AS sku_id, s.sku, s.name FROM conversations cv JOIN skus s ON s.id = cv.product_sku_id JOIN products p ON p.id = s.product_id WHERE cv.created_at >= ? AND s.kind IN ('unit','bundle') AND p.category = 'consumer'`, addDays(now(), -14).toISOString())) {
    for (const r of stockBySku(s.sku_id).filter((x) => x.pickup && x.available === 0 && !x.stale)) {
      const inbound = openPoLines(s.sku_id).filter((l) => l.ship_to_id === r.location_id && l.status !== 'draft');
      const elsewhere = stockBySku(s.sku_id).filter((x) => x.location_id !== r.location_id && x.available > 0);
      out.push({
        kind: 'out_of_stock_demand', severity: 'medium', title: `${r.location} has no ${s.sku} available, and customers are asking`,
        summary: `${r.on_hand} on hand, ${r.reserved} reserved.${inbound.length ? ` ${inbound.map((l) => `${l.number} (${l.qty_open}) is due ${fmtDate(l.expected_at)} but not received`).join('; ')}.` : ' Nothing on order to this store.'} ${elsewhere.length ? `Available elsewhere: ${elsewhere.map((x) => `${x.location} ${x.available}`).join(', ')}.` : ''} Sales should not promise same-day pickup here.`,
        evidence: [{ label: s.sku, href: `/inventory/skus/${s.sku_id}` }], entity_type: 'sku', entity_id: s.sku_id, fingerprint: `oos:${s.sku_id}:${r.location_id}:${new Date().toISOString().slice(0, 10)}`,
        task: { title: `Plan ${s.sku} cover for ${r.location} until stock arrives`, done_criteria: `Decide: transfer from ${elsewhere[0]?.location ?? 'another location'} or wait for the PO; tell the sales team which option to offer customers.`, owner_id: userByEmail('ethan')?.id ?? null, due_at: tomorrow5(), entity_type: 'sku', entity_id: s.sku_id, source: 'ai_insight' },
      });
    }
  }

  // 8. handbook answers past their review date
  for (const h of all<any>(`SELECT h.*, u.name AS author FROM handbook_articles h LEFT JOIN users u ON u.id = h.author_id WHERE (h.review_due_at < ? OR h.status = 'needs_update') AND h.status <> 'draft'`, nowIso())) {
    out.push({
      kind: 'handbook_stale', severity: 'medium', title: `Handbook answer needs checking: ${h.title}`,
      summary: `${h.status === 'needs_update' ? 'Marked “needs update”. ' : ''}Review was due ${fmtDate(h.review_due_at)}. Staff and AI drafts rely on this answer.${h.evidence ? ` Evidence on file: ${h.evidence}` : ''}`,
      evidence: [{ label: h.title, href: `/handbook/${h.id}` }], entity_type: 'handbook', entity_id: h.id, fingerprint: `hb:${h.id}:${h.review_due_at}`,
      task: { title: `Re-verify handbook answer: ${h.title}`, done_criteria: 'Check against the source (box label / manufacturer page / policy), update the answer and evidence, and submit for review.', owner_id: h.author_id, reviewer_id: h.reviewer_id, due_at: addDays(now(), 2).toISOString(), entity_type: 'handbook', entity_id: h.id, source: 'ai_insight' },
    });
  }

  // 9. images without descriptions
  const noAlt = all<any>(`SELECT i.*, p.path FROM cms_images i JOIN cms_pages p ON p.id = i.page_id WHERE i.alt IS NULL OR i.alt = ''`);
  if (noAlt.length) {
    out.push({
      kind: 'missing_alt', severity: 'low', title: `${noAlt.length} website images have no description (alt text)`,
      summary: `Affects ${[...new Set(noAlt.map((i) => i.path))].join(', ')}. Hurts accessibility and image search.`, evidence: [{ label: 'Website CMS — images', href: '/cms?tab=images' }], fingerprint: `alt:${noAlt.map((i) => i.id).join(',')}`,
      task: { title: 'Write alt text for images missing descriptions', done_criteria: 'Every image listed in CMS → Images has a short, specific description.', owner_id: userByEmail('leo')?.id ?? null, due_at: addDays(now(), 5).toISOString(), source: 'ai_insight' },
    });
  }
  return out;
}

/** Store new findings; resolve ones whose condition went away. */
export function refreshInsights(): { created: number; resolved: number } {
  const found = detect();
  const keep = new Set(found.map((f) => f.fingerprint));
  let created = 0;
  for (const f of found) {
    if (get(`SELECT id FROM ai_insights WHERE fingerprint = ?`, f.fingerprint)) continue;
    insert('ai_insights', {
      kind: f.kind, title: f.title, summary: f.summary, evidence: JSON.stringify(f.evidence), severity: f.severity, entity_type: f.entity_type ?? null, entity_id: f.entity_id ?? null,
      status: 'new', fingerprint: f.fingerprint, suggested_task: JSON.stringify(f.task), created_at: nowIso(),
    });
    created++;
  }
  let resolved = 0;
  for (const i of all<any>(`SELECT id, fingerprint FROM ai_insights WHERE status = 'new'`)) {
    if (!keep.has(i.fingerprint)) {
      update('ai_insights', i.id, { status: 'resolved', decision_note: 'Condition no longer present in the data', decided_at: nowIso() });
      resolved++;
    }
  }
  return { created, resolved };
}

export function insightToTask(insightId: number, actor: User, overrides: Partial<NewTask> = {}): number {
  const i = get<any>(`SELECT * FROM ai_insights WHERE id = ?`, insightId);
  if (!i || i.status !== 'new') throw new Error('Insight is no longer open');
  const t = { ...parseJson<NewTask>(i.suggested_task, { title: i.title }), ...Object.fromEntries(Object.entries(overrides).filter(([, v]) => v !== undefined && v !== '')) } as NewTask;
  const taskId = createTask({ ...t, source: 'ai_insight', source_ref: String(insightId), description: [t.description, `From AI insight: ${i.summary}`].filter(Boolean).join('\n\n') }, actor);
  update('ai_insights', insightId, { status: 'tasked', task_id: taskId, decided_by: actor.id, decided_at: nowIso() });
  return taskId;
}

export function dismissInsight(insightId: number, actor: User, note: string) {
  update('ai_insights', insightId, { status: 'dismissed', decided_by: actor.id, decided_at: nowIso(), decision_note: note || 'Dismissed' });
}

export function insightsList(status?: string) {
  return all<any>(
    `SELECT i.*, t.status AS task_status, t.title AS task_title, u.name AS task_owner, du.name AS decided_by_name FROM ai_insights i
     LEFT JOIN tasks t ON t.id = i.task_id LEFT JOIN users u ON u.id = t.owner_id LEFT JOIN users du ON du.id = i.decided_by
     ${status ? 'WHERE i.status = ?' : ''} ORDER BY CASE i.status WHEN 'new' THEN 0 WHEN 'tasked' THEN 1 ELSE 2 END, CASE i.severity WHEN 'high' THEN 0 WHEN 'medium' THEN 1 ELSE 2 END, i.created_at DESC`,
    ...(status ? [status] : []),
  ).map((i) => ({ ...i, evidence: parseJson<Array<{ label: string; href?: string }>>(i.evidence, []), suggested: parseJson<NewTask>(i.suggested_task, { title: i.title }) }));
}
