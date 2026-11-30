// Today: one list of everything with a date, across tasks, customers, money, stock and knowledge.
import { all } from '../db/db.ts';
import { addDays, addHours, now, nowIso, localDate } from '../lib/time.ts';
import { money } from '../lib/format.ts';
import { customerStillWaiting, entityLabel } from './tasks.ts';

export type WorkKind = 'task' | 'reply' | 'follow_up' | 'refund' | 'po' | 'quote_expiry' | 'handbook' | 'reminder';

export interface WorkItem {
  kind: WorkKind;
  title: string;
  context: string;
  href: string;
  due: string | null;
  ownerId: number | null;
  ownerName: string | null;
  tag: string;
  priority?: string;
  status?: string;
}

export const KIND_LABEL: Record<WorkKind, string> = {
  task: 'Task', reply: 'Customer waiting', follow_up: 'Follow-up', refund: 'Refund', po: 'Purchase order', quote_expiry: 'Quote expiry', handbook: 'Handbook review', reminder: 'Reminder',
};

function dated(): WorkItem[] {
  const items: WorkItem[] = [];
  for (const t of all<any>(`SELECT t.*, u.name AS owner_name FROM tasks t LEFT JOIN users u ON u.id = t.owner_id WHERE t.status IN ('todo','in_progress','blocked','returned','in_review') AND t.due_at IS NOT NULL`)) {
    items.push({ kind: t.source === 'followup' ? 'reminder' : 'task', title: t.title, context: [entityLabel(t.entity_type, t.entity_id), t.status === 'blocked' ? `Blocked: ${t.blocker_note}` : null, t.status === 'in_review' ? 'Waiting for review' : null, t.status === 'returned' ? 'Returned — needs changes' : null].filter(Boolean).join(' · '), href: `/tasks/${t.id}`, due: t.due_at, ownerId: t.owner_id, ownerName: t.owner_name, tag: t.status, priority: t.priority, status: t.status });
  }
  // follow-ups we owe (customer was last to hear from us)
  for (const c of all<any>(`SELECT cv.*, c.name AS customer, u.name AS owner_name,
        (SELECT q.number FROM quotes q WHERE q.conversation_id = cv.id AND q.status = 'sent' ORDER BY q.sent_at DESC LIMIT 1) AS quote_no,
        (SELECT COUNT(*) FROM followup_decisions d WHERE d.conversation_id = cv.id AND d.status = 'proposed') AS proposals
      FROM conversations cv JOIN customers c ON c.id = cv.customer_id LEFT JOIN users u ON u.id = cv.assigned_to
      WHERE cv.status = 'open' AND cv.waiting_on = 'customer' AND cv.next_follow_up_at IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM tasks t WHERE t.entity_type = 'conversation' AND t.entity_id = cv.id AND t.source = 'followup' AND t.status IN ('todo','in_progress','blocked','returned'))`)) {
    items.push({ kind: 'follow_up', title: `Follow up: ${c.customer}`, context: [c.subject, c.quote_no, c.follow_up_note, c.proposals ? 'Draft ready in Follow-up Autopilot' : null].filter(Boolean).join(' · '), href: `/inbox/${c.id}`, due: c.next_follow_up_at, ownerId: c.assigned_to, ownerName: c.owner_name, tag: c.proposals ? 'draft ready' : 'scheduled' });
  }
  // customers waiting on us for more than 4 working hours → due 4h after their message
  for (const c of all<any>(`SELECT cv.*, c.name AS customer, u.name AS owner_name FROM conversations cv JOIN customers c ON c.id = cv.customer_id LEFT JOIN users u ON u.id = cv.assigned_to
      WHERE cv.status = 'open' AND cv.waiting_on = 'us' AND cv.last_inbound_at IS NOT NULL`)) {
    items.push({ kind: 'reply', title: `Reply to ${c.customer}`, context: c.subject, href: `/inbox/${c.id}`, due: addHours(c.last_inbound_at, 4).toISOString(), ownerId: c.assigned_to, ownerName: c.owner_name, tag: c.assigned_to ? 'assigned' : 'unassigned' });
  }
  for (const r of all<any>(`SELECT r.*, o.number, c.name AS customer FROM refunds r JOIN orders o ON o.id = r.order_id LEFT JOIN customers c ON c.id = o.customer_id WHERE r.status IN ('requested','verified')`)) {
    items.push({ kind: 'refund', title: `${r.status === 'requested' ? 'Verify' : 'Process'} refund on ${r.number}`, context: `${r.customer ?? 'Walk-in'} · ${money(r.amount)} · ${r.reason}`, href: `/orders/${r.order_id}`, due: addHours(r.requested_at, 48).toISOString(), ownerId: null, ownerName: 'Finance', tag: r.status });
  }
  for (const p of all<any>(`SELECT po.*, s.name AS supplier, l.name AS ship_to FROM purchase_orders po JOIN suppliers s ON s.id = po.supplier_id LEFT JOIN locations l ON l.id = po.ship_to_location_id WHERE po.status IN ('ordered','partial') AND po.expected_at IS NOT NULL`)) {
    items.push({ kind: 'po', title: `${p.status === 'partial' ? 'Remainder of ' : ''}${p.number} due at ${p.ship_to}`, context: `${p.supplier}${p.status === 'partial' ? ' · partially received' : ''}`, href: `/purchasing/${p.id}`, due: p.expected_at, ownerId: p.created_by, ownerName: 'Purchasing', tag: p.status });
  }
  for (const q of all<any>(`SELECT q.*, c.name AS customer, u.name AS owner_name FROM quotes q JOIN customers c ON c.id = q.customer_id LEFT JOIN users u ON u.id = q.created_by WHERE q.status = 'sent' AND q.valid_until IS NOT NULL`)) {
    items.push({ kind: 'quote_expiry', title: `${q.number} expires — ${q.customer}`, context: money(q.total), href: `/inbox/quotes/${q.id}`, due: q.valid_until, ownerId: q.created_by, ownerName: q.owner_name, tag: 'expires' });
  }
  for (const h of all<any>(`SELECT h.*, u.name AS owner_name FROM handbook_articles h LEFT JOIN users u ON u.id = h.author_id WHERE h.review_due_at IS NOT NULL AND h.status <> 'draft'`)) {
    items.push({ kind: 'handbook', title: `Review handbook: ${h.title}`, context: h.status === 'needs_update' ? 'Marked as needing an update' : `Status: ${h.status}`, href: `/handbook/${h.id}`, due: h.review_due_at, ownerId: h.author_id, ownerName: h.owner_name, tag: h.status });
  }
  return items;
}

export interface TodayData {
  overdue: WorkItem[];
  upcoming: Array<{ date: string; items: WorkItem[] }>;
  upcomingCount: number;
  unowned: WorkItem[];
  undated: WorkItem[];
  customerWaitingAfterDone: Array<{ taskId: number; title: string; result: string | null; customer: string; conversationId: number; since: string | null; assignedTo: string | null }>;
}

export function todayData(scopeUserId?: number | null): TodayData {
  const n = nowIso();
  const horizon = addDays(now(), 15).toISOString();
  let items = dated();
  if (scopeUserId) items = items.filter((i) => i.ownerId === scopeUserId);
  // quote expiries and PO arrivals belong in the calendar, not the overdue list
  const overdue = items.filter((i) => i.due && i.due < n && i.kind !== 'quote_expiry' && !(i.kind === 'task' && i.status === 'in_review')).sort((a, b) => a.due!.localeCompare(b.due!));
  const up = items.filter((i) => i.due && i.due >= n && i.due <= horizon).sort((a, b) => a.due!.localeCompare(b.due!));
  const byDay = new Map<string, WorkItem[]>();
  for (const i of up) {
    const d = localDate(i.due!);
    if (!byDay.has(d)) byDay.set(d, []);
    byDay.get(d)!.push(i);
  }

  const unowned: WorkItem[] = [];
  const undated: WorkItem[] = [];
  if (!scopeUserId) {
    for (const t of all<any>(`SELECT * FROM tasks WHERE status IN ('todo','in_progress','blocked','returned') AND owner_id IS NULL`)) unowned.push({ kind: 'task', title: t.title, context: t.due_at ? `Due ${localDate(t.due_at)}` : 'No due date either', href: `/tasks/${t.id}`, due: t.due_at, ownerId: null, ownerName: null, tag: 'no owner' });
    for (const c of all<any>(`SELECT cv.*, c.name AS customer FROM conversations cv JOIN customers c ON c.id = cv.customer_id WHERE cv.status = 'open' AND cv.assigned_to IS NULL`)) unowned.push({ kind: 'reply', title: `${c.customer}: ${c.subject}`, context: c.waiting_on === 'us' ? 'Customer waiting on us — nobody assigned' : 'No owner', href: `/inbox/${c.id}`, due: c.last_inbound_at, ownerId: null, ownerName: null, tag: 'unassigned' });
    for (const o of all<any>(`SELECT o.*, c.name AS customer FROM opportunities o JOIN customers c ON c.id = o.customer_id WHERE o.stage NOT IN ('won','lost') AND o.owner_id IS NULL`)) unowned.push({ kind: 'task', title: `Opportunity: ${o.title}`, context: c_or(o.customer), href: `/crm/opportunities/${o.id}`, due: null, ownerId: null, ownerName: null, tag: 'no owner' });
  }
  const ownerFilter = scopeUserId ? 'AND t.owner_id = ' + Number(scopeUserId) : '';
  for (const t of all<any>(`SELECT t.*, u.name AS owner_name FROM tasks t LEFT JOIN users u ON u.id = t.owner_id WHERE t.status IN ('todo','in_progress','blocked','returned') AND t.due_at IS NULL ${ownerFilter}`)) undated.push({ kind: 'task', title: t.title, context: t.owner_name ? `Owner: ${t.owner_name}` : 'No owner either', href: `/tasks/${t.id}`, due: null, ownerId: t.owner_id, ownerName: t.owner_name, tag: 'no due date' });
  const convFilter = scopeUserId ? 'AND cv.assigned_to = ' + Number(scopeUserId) : '';
  for (const c of all<any>(`SELECT cv.*, c.name AS customer, u.name AS owner_name FROM conversations cv JOIN customers c ON c.id = cv.customer_id LEFT JOIN users u ON u.id = cv.assigned_to WHERE cv.status = 'open' AND cv.waiting_on = 'customer' AND cv.next_follow_up_at IS NULL ${convFilter}`)) undated.push({ kind: 'follow_up', title: `${c.customer}: ${c.subject}`, context: 'Waiting on customer with no follow-up date — it will be forgotten', href: `/inbox/${c.id}`, due: null, ownerId: c.assigned_to, ownerName: c.owner_name, tag: 'no follow-up date' });

  const customerWaitingAfterDone: TodayData['customerWaitingAfterDone'] = [];
  for (const t of all<any>(`SELECT * FROM tasks WHERE status = 'done' AND completed_at >= ? AND entity_type IS NOT NULL ${scopeUserId ? 'AND owner_id = ' + Number(scopeUserId) : ''}`, addDays(now(), -14).toISOString())) {
    const w = customerStillWaiting(t);
    if (w) customerWaitingAfterDone.push({ taskId: t.id, title: t.title, result: t.result_note, customer: w.customer, conversationId: w.conversationId, since: w.since, assignedTo: w.assignedTo });
  }

  return { overdue, upcoming: [...byDay.entries()].map(([date, items]) => ({ date, items })), upcomingCount: up.length, unowned, undated, customerWaitingAfterDone };
}

const c_or = (s: string | null) => s ?? '';
