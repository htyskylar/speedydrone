// Task lifecycle: assign → work → (blocked) → submit for review → approve / return.
// Approving internal work never closes the customer side: if the linked customer is still
// waiting on us, the task says so loudly and the conversation stays in the sales queue.
import { all, get, insert, update, run, tx } from '../db/db.ts';
import { nowIso } from '../lib/time.ts';
import { logActivity, entityHref } from '../lib/activity.ts';
import { isManager, type User } from '../lib/auth.ts';

export interface Task {
  id: number;
  title: string;
  description: string | null;
  done_criteria: string | null;
  project_id: number | null;
  owner_id: number | null;
  reviewer_id: number | null;
  created_by: number | null;
  status: 'todo' | 'in_progress' | 'blocked' | 'in_review' | 'returned' | 'done' | 'cancelled';
  priority: 'low' | 'normal' | 'high' | 'urgent';
  due_at: string | null;
  created_at: string;
  updated_at: string | null;
  completed_at: string | null;
  entity_type: string | null;
  entity_id: number | null;
  source: string;
  source_ref: string | null;
  progress: number;
  result_note: string | null;
  blocker_note: string | null;
  review_note: string | null;
}

export type TaskRow = Task & { owner_name: string | null; reviewer_name: string | null; project_name: string | null };

export const OPEN_STATUSES = ['todo', 'in_progress', 'blocked', 'in_review', 'returned'] as const;
export const STATUS_LABEL: Record<Task['status'], string> = {
  todo: 'To do', in_progress: 'In progress', blocked: 'Blocked', in_review: 'In review', returned: 'Returned', done: 'Done', cancelled: 'Cancelled',
};

const SELECT = `SELECT t.*, o.name AS owner_name, r.name AS reviewer_name, p.name AS project_name
  FROM tasks t LEFT JOIN users o ON o.id = t.owner_id LEFT JOIN users r ON r.id = t.reviewer_id LEFT JOIN projects p ON p.id = t.project_id`;

export function getTask(id: number): TaskRow | undefined {
  return get<TaskRow>(`${SELECT} WHERE t.id = ?`, id);
}

export function listTasks(f: { owner?: number | 'none'; status?: string; project?: number; reviewer?: number; entityType?: string; entityId?: number; open?: boolean; q?: string } = {}): TaskRow[] {
  const w: string[] = [];
  const p: unknown[] = [];
  if (f.owner === 'none') w.push('t.owner_id IS NULL');
  else if (f.owner) { w.push('t.owner_id = ?'); p.push(f.owner); }
  if (f.reviewer) { w.push('t.reviewer_id = ?'); p.push(f.reviewer); }
  if (f.status) { w.push('t.status = ?'); p.push(f.status); }
  if (f.open) w.push(`t.status IN ('todo','in_progress','blocked','in_review','returned')`);
  if (f.project) { w.push('t.project_id = ?'); p.push(f.project); }
  if (f.entityType) { w.push('t.entity_type = ? AND t.entity_id = ?'); p.push(f.entityType, f.entityId); }
  if (f.q) { w.push('(t.title LIKE ? OR t.description LIKE ?)'); p.push(`%${f.q}%`, `%${f.q}%`); }
  return all<TaskRow>(
    `${SELECT} ${w.length ? 'WHERE ' + w.join(' AND ') : ''}
     ORDER BY CASE t.status WHEN 'blocked' THEN 0 WHEN 'returned' THEN 1 WHEN 'in_review' THEN 2 WHEN 'in_progress' THEN 3 WHEN 'todo' THEN 4 ELSE 9 END,
              CASE WHEN t.due_at IS NULL THEN 1 ELSE 0 END, t.due_at, CASE t.priority WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'normal' THEN 2 ELSE 3 END`,
    ...p,
  );
}

export function taskEvents(taskId: number) {
  return all<{ id: number; kind: string; body: string | null; created_at: string; user_name: string | null }>(
    `SELECT e.*, u.name AS user_name FROM task_events e LEFT JOIN users u ON u.id = e.user_id WHERE e.task_id = ? ORDER BY e.created_at DESC, e.id DESC`,
    taskId,
  );
}

/** Customer behind a linked record, so task activity appears on the customer's timeline. */
export function customerForEntity(type?: string | null, id?: number | null): number | null {
  if (!type || !id) return null;
  const table: Record<string, string> = { conversation: 'conversations', quote: 'quotes', opportunity: 'opportunities', order: 'orders', customer: 'customers' };
  if (type === 'customer') return id;
  if (type === 'refund') return get<{ c: number }>(`SELECT o.customer_id c FROM refunds r JOIN orders o ON o.id = r.order_id WHERE r.id = ?`, id)?.c ?? null;
  if (!table[type]) return null;
  return get<{ c: number }>(`SELECT customer_id c FROM ${table[type]} WHERE id = ?`, id)?.c ?? null;
}

/** Human label for the record a task is about. */
export function entityLabel(type?: string | null, id?: number | null): string | null {
  if (!type || !id) return null;
  switch (type) {
    case 'conversation': { const r = get<any>(`SELECT cv.subject, c.name FROM conversations cv JOIN customers c ON c.id = cv.customer_id WHERE cv.id = ?`, id); return r ? `${r.name}: “${r.subject}”` : null; }
    case 'order': return get<any>(`SELECT number FROM orders WHERE id = ?`, id)?.number ?? null;
    case 'quote': return get<any>(`SELECT number FROM quotes WHERE id = ?`, id)?.number ?? null;
    case 'opportunity': return get<any>(`SELECT title FROM opportunities WHERE id = ?`, id)?.title ?? null;
    case 'purchase_order': return get<any>(`SELECT number FROM purchase_orders WHERE id = ?`, id)?.number ?? null;
    case 'sku': return get<any>(`SELECT sku || ' — ' || name AS l FROM skus WHERE id = ?`, id)?.l ?? null;
    case 'customer': return get<any>(`SELECT name FROM customers WHERE id = ?`, id)?.name ?? null;
    case 'cms_page': return get<any>(`SELECT path FROM cms_pages WHERE id = ?`, id)?.path ?? null;
    case 'cms_draft': return get<any>(`SELECT title FROM cms_drafts WHERE id = ?`, id)?.title ?? null;
    case 'handbook': return get<any>(`SELECT title FROM handbook_articles WHERE id = ?`, id)?.title ?? null;
    case 'data_source': return get<any>(`SELECT name FROM data_sources WHERE id = ?`, id)?.name ?? null;
    case 'refund': return get<any>(`SELECT 'Refund on ' || o.number AS l FROM refunds r JOIN orders o ON o.id = r.order_id WHERE r.id = ?`, id)?.l ?? null;
    default: return `${type} #${id}`;
  }
}

/** If the task is about a conversation where the customer is still waiting on us, describe it. */
export function customerStillWaiting(task: Pick<Task, 'entity_type' | 'entity_id'>): { conversationId: number; customer: string; since: string | null; assignedTo: string | null } | null {
  let convId: number | null = null;
  if (task.entity_type === 'conversation') convId = task.entity_id;
  else if (task.entity_type === 'order' && task.entity_id) {
    convId = get<{ id: number }>(`SELECT cv.id FROM conversations cv JOIN orders o ON o.customer_id = cv.customer_id WHERE o.id = ? AND cv.status = 'open' AND cv.waiting_on = 'us' ORDER BY cv.last_inbound_at DESC LIMIT 1`, task.entity_id)?.id ?? null;
  }
  if (!convId) return null;
  const cv = get<{ id: number; waiting_on: string; status: string; last_inbound_at: string | null; name: string; assigned: string | null }>(
    `SELECT cv.id, cv.waiting_on, cv.status, cv.last_inbound_at, c.name, u.name AS assigned FROM conversations cv JOIN customers c ON c.id = cv.customer_id LEFT JOIN users u ON u.id = cv.assigned_to WHERE cv.id = ?`, convId,
  );
  if (!cv || cv.status !== 'open' || cv.waiting_on !== 'us') return null;
  return { conversationId: cv.id, customer: cv.name, since: cv.last_inbound_at, assignedTo: cv.assigned };
}

function event(taskId: number, userId: number | null, kind: string, body?: string | null) {
  insert('task_events', { task_id: taskId, user_id: userId, kind, body: body ?? null, created_at: nowIso() });
}

function touch(task: Task, actor: User | null, action: string, detail?: string) {
  logActivity({ userId: actor?.id ?? null, entityType: 'task', entityId: task.id, action, detail: detail ? `${task.title} — ${detail}` : task.title, customerId: customerForEntity(task.entity_type, task.entity_id) });
}

export class TaskError extends Error {}

function mustOwnOrManage(task: Task, actor: User) {
  if (task.owner_id !== actor.id && !isManager(actor) && task.created_by !== actor.id) throw new TaskError('Only the task owner, its creator or a manager can do that.');
}
function mustReview(task: Task, actor: User) {
  if (task.reviewer_id !== actor.id && !isManager(actor)) throw new TaskError('Only the reviewer or a manager can approve or return this task.');
}

export interface NewTask {
  title: string;
  description?: string | null;
  done_criteria?: string | null;
  owner_id?: number | null;
  reviewer_id?: number | null;
  project_id?: number | null;
  priority?: Task['priority'];
  due_at?: string | null;
  entity_type?: string | null;
  entity_id?: number | null;
  source?: string;
  source_ref?: string | null;
}

export function createTask(t: NewTask, actor: User | null): number {
  if (!t.title?.trim()) throw new TaskError('A task needs a title.');
  return tx(() => {
    const id = insert('tasks', {
      title: t.title.trim(), description: t.description || null, done_criteria: t.done_criteria || null,
      owner_id: t.owner_id || null, reviewer_id: t.reviewer_id || null, project_id: t.project_id || null,
      priority: t.priority ?? 'normal', due_at: t.due_at || null, entity_type: t.entity_type || null, entity_id: t.entity_id || null,
      source: t.source ?? 'manual', source_ref: t.source_ref ?? null, created_by: actor?.id ?? null, created_at: nowIso(), updated_at: nowIso(), status: 'todo',
    });
    event(id, actor?.id ?? null, 'created', t.owner_id ? `Assigned to ${get<any>('SELECT name FROM users WHERE id=?', t.owner_id)?.name}` : 'No owner yet');
    touch(getTask(id)!, actor, 'task_created');
    return id;
  });
}

export function startTask(id: number, actor: User) {
  const t = getTask(id)!;
  mustOwnOrManage(t, actor);
  update('tasks', id, { status: 'in_progress', updated_at: nowIso() });
  event(id, actor.id, 'started');
}

export function updateProgress(id: number, actor: User, progress: number, note?: string) {
  const t = getTask(id)!;
  mustOwnOrManage(t, actor);
  const p = Math.max(0, Math.min(100, Math.round(progress)));
  update('tasks', id, { progress: p, status: t.status === 'todo' || t.status === 'returned' || t.status === 'blocked' ? 'in_progress' : t.status, blocker_note: t.status === 'blocked' ? null : t.blocker_note, updated_at: nowIso() });
  event(id, actor.id, 'progress', `${p}%${note ? ` — ${note}` : ''}`);
}

export function reportBlocker(id: number, actor: User, note: string) {
  const t = getTask(id)!;
  mustOwnOrManage(t, actor);
  if (!note?.trim()) throw new TaskError('Say what is blocking the work, so a manager can unblock it.');
  update('tasks', id, { status: 'blocked', blocker_note: note.trim(), updated_at: nowIso() });
  event(id, actor.id, 'blocked', note.trim());
  touch(t, actor, 'task_blocked', note.trim());
}

export function submitForReview(id: number, actor: User, result: string) {
  const t = getTask(id)!;
  mustOwnOrManage(t, actor);
  if (!result?.trim()) throw new TaskError('Record the result against the done criteria before submitting.');
  const reviewer = t.reviewer_id ?? get<{ id: number }>(`SELECT id FROM users WHERE role IN ('manager','owner') AND active = 1 ORDER BY role = 'manager' DESC LIMIT 1`)?.id ?? null;
  update('tasks', id, { status: 'in_review', result_note: result.trim(), progress: 100, reviewer_id: reviewer, updated_at: nowIso() });
  event(id, actor.id, 'submitted', result.trim());
  touch(t, actor, 'task_submitted');
}

/** Mark done without review (for tasks with no reviewer). */
export function completeTask(id: number, actor: User, result?: string) {
  const t = getTask(id)!;
  mustOwnOrManage(t, actor);
  if (t.reviewer_id && t.reviewer_id !== actor.id && !isManager(actor)) throw new TaskError('This task has a reviewer — submit it for review instead.');
  finish(t, actor, result ?? t.result_note ?? null, null);
}

export function approveTask(id: number, actor: User, note?: string) {
  const t = getTask(id)!;
  mustReview(t, actor);
  if (t.status !== 'in_review' && !isManager(actor)) throw new TaskError('Only submitted tasks can be approved.');
  return finish(t, actor, t.result_note, note ?? null);
}

function finish(t: Task, actor: User, result: string | null, reviewNote: string | null) {
  return tx(() => {
    update('tasks', t.id, { status: 'done', completed_at: nowIso(), progress: 100, result_note: result, review_note: reviewNote, updated_at: nowIso() });
    event(t.id, actor.id, 'approved', reviewNote || 'Approved');
    touch(t, actor, 'task_done');
    // close the loop on the AI insight that created this task
    if (t.source === 'ai_insight') run(`UPDATE ai_insights SET status = 'resolved' WHERE task_id = ?`, t.id);
    const waiting = customerStillWaiting(t);
    if (waiting) {
      event(t.id, null, 'customer_waiting', `${waiting.customer} is still waiting for a reply — internal work is done, but the conversation stays open for ${waiting.assignedTo ?? 'sales (unassigned)'}.`);
      insert('messages', { conversation_id: waiting.conversationId, direction: 'note', author_user_id: actor.id, body: `Internal task approved: “${t.title}”. Result: ${result ?? '—'}\n\nCustomer has NOT been answered yet.`, sent_at: nowIso(), status: 'sent' });
    }
    return { customerStillWaiting: waiting };
  });
}

export function returnTask(id: number, actor: User, note: string) {
  const t = getTask(id)!;
  mustReview(t, actor);
  if (!note?.trim()) throw new TaskError('Say what is missing so the owner can fix it.');
  update('tasks', id, { status: 'returned', review_note: note.trim(), updated_at: nowIso() });
  event(id, actor.id, 'returned', note.trim());
  touch(t, actor, 'task_returned', note.trim());
}

export function reassignTask(id: number, actor: User, ownerId: number | null, dueAt?: string | null) {
  const t = getTask(id)!;
  if (!isManager(actor) && t.created_by !== actor.id && t.owner_id !== actor.id) throw new TaskError('Only a manager, the creator or the current owner can reassign.');
  const patch: Record<string, unknown> = { owner_id: ownerId, updated_at: nowIso() };
  if (dueAt !== undefined) patch.due_at = dueAt;
  update('tasks', id, patch);
  event(id, actor.id, 'assigned', ownerId ? `Assigned to ${get<any>('SELECT name FROM users WHERE id=?', ownerId)?.name}` : 'Unassigned');
}

export function editTask(id: number, actor: User, patch: Partial<Pick<Task, 'title' | 'description' | 'done_criteria' | 'priority' | 'due_at' | 'reviewer_id' | 'project_id'>>) {
  const t = getTask(id)!;
  mustOwnOrManage(t, actor);
  update('tasks', id, { ...patch, updated_at: nowIso() });
  event(id, actor.id, 'edited');
}

export function commentTask(id: number, actor: User, body: string) {
  if (!body?.trim()) return;
  event(id, actor.id, 'comment', body.trim());
}

export function cancelTask(id: number, actor: User, note?: string) {
  const t = getTask(id)!;
  mustOwnOrManage(t, actor);
  update('tasks', id, { status: 'cancelled', updated_at: nowIso() });
  event(id, actor.id, 'cancelled', note ?? null);
}

export function projectsWithProgress() {
  return all<{ id: number; name: string; goal: string; owner_name: string; due_at: string; status: string; total: number; done: number; overdue: number; blocked: number }>(
    `SELECT p.*, u.name AS owner_name,
      (SELECT COUNT(*) FROM tasks t WHERE t.project_id = p.id AND t.status <> 'cancelled') AS total,
      (SELECT COUNT(*) FROM tasks t WHERE t.project_id = p.id AND t.status = 'done') AS done,
      (SELECT COUNT(*) FROM tasks t WHERE t.project_id = p.id AND t.status IN ('todo','in_progress','blocked','returned','in_review') AND t.due_at < ?) AS overdue,
      (SELECT COUNT(*) FROM tasks t WHERE t.project_id = p.id AND t.status = 'blocked') AS blocked
     FROM projects p LEFT JOIN users u ON u.id = p.owner_id ORDER BY p.status = 'active' DESC, p.due_at`,
    nowIso(),
  );
}

export { entityHref };
