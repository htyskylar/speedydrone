/** @jsxImportSource hono/jsx */
// Tasks & Projects + My Work. Every task has an owner, a due date, done criteria and (optionally)
// a reviewer; staff record results and blockers, submit for review, managers approve or return.
import type { FC } from 'hono/jsx';
import type { App, Ctx } from '../http.ts';
import { allowed, act, formData, num, setFlash } from '../http.ts';
import { Layout, Forbidden } from '../ui/layout.tsx';
import { Card, Kpi, Badge, Due, Person, Empty, When, Status, Tabs, Bar, UserSelect, Text } from '../ui/components.tsx';
import { NewTaskForm } from '../ui/taskform.tsx';
import {
  listTasks, getTask, taskEvents, createTask, startTask, updateProgress, reportBlocker, submitForReview, completeTask, approveTask, returnTask,
  reassignTask, editTask, commentTask, cancelTask, projectsWithProgress, customerStillWaiting, entityLabel, STATUS_LABEL, type TaskRow,
} from '../domain/tasks.ts';
import { entityHref } from '../lib/activity.ts';
import { listUsers, isManager, type User } from '../lib/auth.ts';
import { all, get, insert } from '../db/db.ts';
import { atLocal, fmtDate, fmtDateTime, inputDate, nowIso, rel } from '../lib/time.ts';
import { truncate, plural } from '../lib/format.ts';

const dueFromInput = (v?: string) => (v ? atLocal(v, 17).toISOString() : null);
const SOURCE_LABEL: Record<string, string> = { manual: 'Created by staff', ai_insight: 'From an AI insight', followup: 'From Follow-up Autopilot', content: 'From Search & AI', outreach: 'From Outreach' };

const TaskTable: FC<{ tasks: TaskRow[]; showOwner?: boolean; empty?: string }> = ({ tasks, showOwner = true, empty }) =>
  tasks.length ? (
    <div class="table-wrap">
      <table class="table">
        <thead><tr><th>Task</th><th>Status</th>{showOwner ? <th>Owner</th> : null}<th>Due</th><th>Progress</th></tr></thead>
        <tbody>
          {tasks.map((t) => {
            const waiting = t.status === 'done' ? customerStillWaiting(t) : null;
            return (
              <tr class={t.status === 'blocked' || t.status === 'returned' ? 'row-bad' : t.status === 'in_review' ? 'row-warn' : ''}>
                <td>
                  <a href={`/tasks/${t.id}`}><strong>{t.title}</strong></a>
                  <span class="sub">
                    {[entityLabel(t.entity_type, t.entity_id), t.project_name, t.source !== 'manual' ? SOURCE_LABEL[t.source] : null].filter(Boolean).join(' · ')}
                  </span>
                  {t.status === 'blocked' && t.blocker_note ? <span class="sub" style="color:var(--bad)">Blocked: {t.blocker_note}</span> : null}
                  {t.status === 'returned' && t.review_note ? <span class="sub" style="color:var(--bad)">Returned: {t.review_note}</span> : null}
                  {waiting ? <span class="sub" style="color:var(--warn)">Customer {waiting.customer} still waiting for a reply</span> : null}
                </td>
                <td class="nowrap"><Status s={t.status} label={STATUS_LABEL[t.status]} />{t.priority === 'urgent' || t.priority === 'high' ? <> <Status s={t.priority} /></> : null}</td>
                {showOwner ? <td><Person name={t.owner_name} /></td> : null}
                <td><Due d={t.due_at} done={t.status === 'done' || t.status === 'cancelled'} /></td>
                <td style="width:110px"><Bar value={t.progress} max={100} tone={t.status === 'done' ? 'ok' : t.status === 'blocked' ? 'bad' : 'accent'} label={`${t.progress}%`} /></td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  ) : <Empty>{empty ?? 'No tasks.'}</Empty>;

function canWork(t: TaskRow, u: User) {
  return t.owner_id === u.id || t.created_by === u.id || isManager(u);
}
function canReview(t: TaskRow, u: User) {
  return t.reviewer_id === u.id || isManager(u);
}

export function register(app: App) {
  // ───────── list
  app.get('/tasks', (c) => {
    const user = c.get('user');
    if (!allowed(c, 'tasks')) return c.html(<Forbidden user={user} module="tasks" />, 403);
    const q = c.req.query();
    const view = q.view ?? 'open';
    const owner = q.owner === 'none' ? 'none' : q.owner ? Number(q.owner) : undefined;
    const tasks = listTasks({ owner, project: num(q.project) ?? undefined, q: q.q, status: view === 'open' || view === 'all' ? undefined : view, open: view === 'open' });
    const projects = projectsWithProgress();
    const users = listUsers();
    const counts = (s: string) => get<{ n: number }>(`SELECT COUNT(*) n FROM tasks WHERE status = ?`, s)!.n;
    const open = get<{ n: number }>(`SELECT COUNT(*) n FROM tasks WHERE status IN ('todo','in_progress','blocked','in_review','returned')`)!.n;
    const qs = (v: string) => `/tasks?view=${v}${q.owner ? `&owner=${q.owner}` : ''}${q.project ? `&project=${q.project}` : ''}`;
    return c.html(
      <Layout title="Tasks & Projects" user={user} active="tasks" flash={c.get('flash')} subtitle="Who is doing what, by when, and what “done” means. Submitted work goes to a reviewer; returned work comes back with a note.">
        <div class="kpis">
          <Kpi label="Open tasks" value={open} />
          <Kpi label="Overdue" value={get<{ n: number }>(`SELECT COUNT(*) n FROM tasks WHERE status IN ('todo','in_progress','blocked','returned') AND due_at < ?`, nowIso())!.n} tone="bad" />
          <Kpi label="Blocked" value={counts('blocked')} tone={counts('blocked') ? 'bad' : 'neutral'} href={qs('blocked')} />
          <Kpi label="Waiting for review" value={counts('in_review')} tone="warn" href={qs('in_review')} />
          <Kpi label="No owner" value={get<{ n: number }>(`SELECT COUNT(*) n FROM tasks WHERE owner_id IS NULL AND status IN ('todo','in_progress','blocked','returned')`)!.n} tone="warn" href="/tasks?view=open&owner=none" />
        </div>
        <div class="split">
          <div>
            <Card class="flush">
              <div style="padding:14px 18px 0">
                <Tabs active={view} tabs={[
                  { key: 'open', label: 'Open', href: qs('open') },
                  { key: 'blocked', label: 'Blocked', count: counts('blocked'), href: qs('blocked') },
                  { key: 'in_review', label: 'In review', count: counts('in_review'), href: qs('in_review') },
                  { key: 'returned', label: 'Returned', count: counts('returned'), href: qs('returned') },
                  { key: 'done', label: 'Done', href: qs('done') },
                  { key: 'all', label: 'All', href: qs('all') },
                ]} />
                <form class="filters" method="get" action="/tasks">
                  <input type="hidden" name="view" value={view} />
                  <select name="owner"><option value="">Any owner</option><option value="none" selected={q.owner === 'none'}>No owner</option>{users.map((u) => <option value={u.id} selected={String(u.id) === q.owner}>{u.name}</option>)}</select>
                  <select name="project"><option value="">Any project</option>{projects.map((p) => <option value={p.id} selected={String(p.id) === q.project}>{p.name}</option>)}</select>
                  <input type="search" name="q" value={q.q ?? ''} placeholder="Search tasks" />
                  <button class="btn">Filter</button>
                </form>
              </div>
              <TaskTable tasks={tasks} empty="No tasks match." />
            </Card>
          </div>
          <div>
            <Card title="New task">
              <NewTaskForm returnTo="/tasks" open label="Write the task, the owner and what done means" />
            </Card>
            <Card title="Projects" actions={<a href="#new-project" class="btn small">New project</a>}>
              <ul class="list">
                {projects.map((p) => (
                  <li>
                    <div class="row between"><a href={`/tasks/projects/${p.id}`} class="item-title">{p.name}</a><Due d={p.due_at} /></div>
                    <div class="item-meta"><Person name={p.owner_name} /><span>{p.done}/{p.total} done</span>{p.overdue ? <Badge tone="bad">{p.overdue} overdue</Badge> : null}{p.blocked ? <Badge tone="bad">{p.blocked} blocked</Badge> : null}</div>
                    <Bar value={p.done} max={p.total || 1} tone="ok" />
                  </li>
                ))}
              </ul>
              <details id="new-project">
                <summary>New project</summary>
                <form method="post" action="/tasks/projects" class="stack-form">
                  <label class="field">Name<input type="text" name="name" required /></label>
                  <label class="field">Goal — what does success look like?<textarea name="goal" /></label>
                  <div class="form-grid">
                    <label class="field">Owner<UserSelect name="owner_id" users={users} value={user.id} /></label>
                    <label class="field">Due<input type="date" name="due" /></label>
                  </div>
                  <div><button class="btn primary">Create project</button></div>
                </form>
              </details>
            </Card>
          </div>
        </div>
      </Layout>,
    );
  });

  app.post('/tasks', async (c) => {
    const user = c.get('user');
    const f = await formData(c);
    let id = 0;
    const res = await act(c, () => {
      if (!allowed(c, 'tasks', 'edit') && !allowed(c, 'my_work', 'edit')) throw new Error('Your role cannot create tasks.');
      id = createTask({
        title: f.title, description: f.description, done_criteria: f.done_criteria, owner_id: num(f.owner_id), reviewer_id: num(f.reviewer_id), project_id: num(f.project_id),
        priority: (f.priority as any) || 'normal', due_at: dueFromInput(f.due), entity_type: f.entity_type || null, entity_id: num(f.entity_id),
      }, user);
      return `Task created${f.owner_id ? '' : ' — it has no owner yet, so it shows on Today under “No owner”'}.`;
    }, undefined);
    return id ? c.redirect(f.return_to && f.return_to !== '/tasks' ? f.return_to : `/tasks/${id}`, 303) : res;
  });

  app.post('/tasks/projects', async (c) => {
    const user = c.get('user');
    const f = await formData(c);
    return act(c, () => {
      if (!allowed(c, 'tasks', 'edit')) throw new Error('Your role cannot create projects.');
      if (!f.name?.trim()) throw new Error('A project needs a name.');
      insert('projects', { name: f.name.trim(), goal: f.goal || null, owner_id: num(f.owner_id) ?? user.id, status: 'active', due_at: dueFromInput(f.due), created_at: nowIso() });
      return 'Project created.';
    });
  });

  // ───────── project
  app.get('/tasks/projects/:id', (c) => {
    const user = c.get('user');
    if (!allowed(c, 'tasks')) return c.html(<Forbidden user={user} module="tasks" />, 403);
    const p = projectsWithProgress().find((x) => x.id === Number(c.req.param('id')));
    if (!p) return c.notFound();
    const tasks = listTasks({ project: p.id });
    return c.html(
      <Layout title={p.name} user={user} active="tasks" flash={c.get('flash')} subtitle={p.goal} actions={<a href="/tasks" class="btn">All tasks</a>}>
        <div class="kpis">
          <Kpi label="Done" value={`${p.done}/${p.total}`} tone="ok" />
          <Kpi label="Overdue" value={p.overdue} tone={p.overdue ? 'bad' : 'neutral'} />
          <Kpi label="Blocked" value={p.blocked} tone={p.blocked ? 'bad' : 'neutral'} />
          <Kpi label="Due" value={fmtDate(p.due_at)} hint={`Owner: ${p.owner_name}`} />
        </div>
        <div class="split">
          <Card title="Tasks" class="flush"><TaskTable tasks={tasks} /></Card>
          <Card title="Add a task to this project">
            <form method="post" action="/tasks" class="stack-form">
              <input type="hidden" name="project_id" value={String(p.id)} />
              <input type="hidden" name="return_to" value={`/tasks/projects/${p.id}`} />
              <label class="field">Task<input type="text" name="title" required /></label>
              <label class="field">Done when…<textarea name="done_criteria" /></label>
              <div class="form-grid">
                <label class="field">Owner<UserSelect name="owner_id" users={listUsers()} /></label>
                <label class="field">Due<input type="date" name="due" /></label>
              </div>
              <div><button class="btn primary">Add task</button></div>
            </form>
          </Card>
        </div>
      </Layout>,
    );
  });

  // ───────── task detail
  app.get('/tasks/:id', (c) => {
    const user = c.get('user');
    if (!allowed(c, 'tasks') && !allowed(c, 'my_work')) return c.html(<Forbidden user={user} module="tasks" />, 403);
    const t = getTask(Number(c.req.param('id')));
    if (!t) return c.notFound();
    const events = taskEvents(t.id);
    const users = listUsers();
    const waiting = customerStillWaiting(t);
    const href = entityHref(t.entity_type, t.entity_id);
    const label = entityLabel(t.entity_type, t.entity_id);
    const insight = t.source === 'ai_insight' ? get<any>(`SELECT id, title FROM ai_insights WHERE task_id = ?`, t.id) : null;
    const work = canWork(t, user);
    const review = canReview(t, user);
    const open = !['done', 'cancelled'].includes(t.status);
    const projects = all<{ id: number; name: string }>(`SELECT id, name FROM projects ORDER BY name`);
    return c.html(
      <Layout title={t.title} user={user} active={allowed(c, 'tasks') ? 'tasks' : 'my_work'} flash={c.get('flash')}
        subtitle={<><Status s={t.status} label={STATUS_LABEL[t.status]} /> <Status s={t.priority} /> {SOURCE_LABEL[t.source]}{insight ? <> — <a href={`/ai/insights#i${insight.id}`}>see the insight</a></> : null}</>}
        actions={<a href={allowed(c, 'tasks') ? '/tasks' : '/my-work'} class="btn">Back</a>}>
        {waiting ? (
          <div class={`callout ${t.status === 'done' ? 'bad' : 'warn'}`}>
            <strong>{t.status === 'done' ? 'Internal work is done — the customer still hasn’t been answered' : 'A customer is waiting on this'}</strong>
            {waiting.customer} has been waiting since {fmtDateTime(waiting.since)}. Conversation owner: {waiting.assignedTo ?? 'nobody (unassigned)'}. Approving this task does not reply to them.{' '}
            <a href={`/inbox/${waiting.conversationId}`}>Open the conversation →</a>
          </div>
        ) : null}
        {t.status === 'returned' && t.review_note ? <div class="callout bad"><strong>Returned by the reviewer</strong>{t.review_note}</div> : null}
        {t.status === 'blocked' && t.blocker_note ? <div class="callout bad"><strong>Blocked</strong>{t.blocker_note}</div> : null}
        <div class="split">
          <div>
            <Card title="What and why">
              <div class="grid-4" style="margin-bottom:12px">
                <div><div class="section-title" style="margin-top:0">Owner</div><Person name={t.owner_name} /></div>
                <div><div class="section-title" style="margin-top:0">Due</div><Due d={t.due_at} done={!open} /> <span class="muted small">{t.due_at ? fmtDateTime(t.due_at) : ''}</span></div>
                <div><div class="section-title" style="margin-top:0">Reviewer</div><Person name={t.reviewer_name} empty="No review" /></div>
                <div><div class="section-title" style="margin-top:0">About</div>{href && label ? <a href={href}>{label}</a> : <span class="muted">—</span>}</div>
              </div>
              {t.description ? <><div class="section-title">Context</div><Text>{t.description}</Text></> : null}
              <div class="section-title">Done when…</div>
              {t.done_criteria ? <div class="callout info pre">{t.done_criteria}</div> : <div class="callout warn">No done criteria yet — write what should be checked and handed back.</div>}
              <div class="section-title">Progress</div>
              <div class="row"><div style="flex:1"><Bar value={t.progress} max={100} tone={t.status === 'done' ? 'ok' : 'accent'} /></div><span class="num">{t.progress}%</span></div>
              {t.result_note ? <><div class="section-title">Result handed back</div><div class="callout ok pre">{t.result_note}</div></> : null}
              {t.project_name ? <p class="muted small">Project: <a href={`/tasks/projects/${t.project_id}`}>{t.project_name}</a></p> : null}
            </Card>

            {open && work ? (
              <Card title="Do the work" sub="Record what you found against the done criteria, report anything blocking you, then submit.">
                <div class="stack">
                  {t.status === 'todo' || t.status === 'returned' ? <form method="post" action={`/tasks/${t.id}/start`} class="inline"><button class="btn">Start</button></form> : null}
                  <form method="post" action={`/tasks/${t.id}/progress`} class="row">
                    <label class="field" style="width:110px">Progress %<input type="number" name="progress" min="0" max="100" value={String(t.progress)} /></label>
                    <label class="field" style="flex:1">Note<input type="text" name="note" placeholder="What changed" /></label>
                    <button class="btn" style="align-self:end">Update</button>
                  </form>
                  <form method="post" action={`/tasks/${t.id}/block`} class="row">
                    <label class="field" style="flex:1">What’s blocking you?<input type="text" name="note" placeholder="e.g. Waiting on supplier reply" required /></label>
                    <button class="btn danger" style="align-self:end">Report blocker</button>
                  </form>
                  <form method="post" action={`/tasks/${t.id}/submit`} class="stack-form">
                    <label class="field">Result <span class="hint">answer each point in “Done when…”</span><textarea name="result">{t.result_note ?? ''}</textarea></label>
                    <div class="row">
                      {t.reviewer_id || !isManager(user) ? <button class="btn primary">Submit for review</button> : null}
                      {!t.reviewer_id ? <button class="btn" formaction={`/tasks/${t.id}/complete`}>Mark done (no review)</button> : null}
                    </div>
                  </form>
                </div>
              </Card>
            ) : null}

            {t.status === 'in_review' && review ? (
              <Card title="Review" sub="Approve if the result meets the done criteria; otherwise return it with what’s missing.">
                <form method="post" action={`/tasks/${t.id}/approve`} class="stack-form">
                  <label class="field">Note <span class="hint">optional for approval, required to return</span><textarea name="note" /></label>
                  <div class="row">
                    <button class="btn primary">Approve</button>
                    <button class="btn danger" formaction={`/tasks/${t.id}/return`}>Return for changes</button>
                  </div>
                </form>
              </Card>
            ) : null}

            <Card title="History">
              <ul class="timeline">
                {events.map((e) => (
                  <li class={e.kind === 'customer_waiting' ? 'note' : e.kind === 'approved' ? '' : e.kind === 'returned' || e.kind === 'blocked' ? 'note' : 'out'}>
                    <div><strong>{e.user_name ?? 'HQ'}</strong> {e.kind.replace('_', ' ')} <span class="when">· {rel(e.created_at)}</span></div>
                    {e.body ? <div class="muted pre small">{e.body}</div> : null}
                  </li>
                ))}
              </ul>
              <form method="post" action={`/tasks/${t.id}/comment`} class="row">
                <input type="text" name="body" placeholder="Add a comment" style="flex:1" />
                <button class="btn">Comment</button>
              </form>
            </Card>
          </div>

          <div>
            {isManager(user) || t.created_by === user.id || t.owner_id === user.id ? (
              <Card title="Owner & date">
                <form method="post" action={`/tasks/${t.id}/assign`} class="stack-form">
                  <label class="field">Owner<UserSelect name="owner_id" users={users} value={t.owner_id} /></label>
                  <label class="field">Due<input type="date" name="due" value={inputDate(t.due_at)} /></label>
                  <div><button class="btn">Save</button></div>
                </form>
              </Card>
            ) : null}
            {work ? (
              <Card title="Edit">
                <form method="post" action={`/tasks/${t.id}/edit`} class="stack-form">
                  <label class="field">Title<input type="text" name="title" value={t.title} /></label>
                  <label class="field">Context<textarea name="description">{t.description ?? ''}</textarea></label>
                  <label class="field">Done when…<textarea name="done_criteria">{t.done_criteria ?? ''}</textarea></label>
                  <div class="form-grid">
                    <label class="field">Priority<select name="priority">{['low', 'normal', 'high', 'urgent'].map((p) => <option value={p} selected={p === t.priority}>{p}</option>)}</select></label>
                    <label class="field">Reviewer<UserSelect name="reviewer_id" users={users} value={t.reviewer_id} noneLabel="— No review —" /></label>
                    <label class="field">Project<select name="project_id"><option value="">— None —</option>{projects.map((p) => <option value={p.id} selected={p.id === t.project_id}>{p.name}</option>)}</select></label>
                  </div>
                  <div class="row"><button class="btn">Save changes</button>{open ? <button class="btn danger" formaction={`/tasks/${t.id}/cancel`}>Cancel task</button> : null}</div>
                </form>
              </Card>
            ) : null}
            <Card title="Details">
              <ul class="list small">
                <li>Created {fmtDateTime(t.created_at)} by {get<any>('SELECT name FROM users WHERE id = ?', t.created_by)?.name ?? 'HQ (automation)'}</li>
                <li>Last update {rel(t.updated_at)}</li>
                {t.completed_at ? <li>Completed {fmtDateTime(t.completed_at)}</li> : null}
              </ul>
            </Card>
          </div>
        </div>
      </Layout>,
    );
  });

  const taskAction = (path: string, fn: (id: number, u: User, f: Record<string, string>, c: Ctx) => string | void) =>
    app.post(`/tasks/:id/${path}`, async (c) => {
      const f = await formData(c);
      const id = Number(c.req.param('id'));
      return act(c, () => fn(id, c.get('user'), f, c), `/tasks/${id}`);
    });
  taskAction('start', (id, u) => { startTask(id, u); return 'Started.'; });
  taskAction('progress', (id, u, f) => { updateProgress(id, u, Number(f.progress), f.note); return 'Progress saved.'; });
  taskAction('block', (id, u, f) => { reportBlocker(id, u, f.note); return 'Blocker reported — it now shows as blocked for your manager.'; });
  taskAction('submit', (id, u, f) => { submitForReview(id, u, f.result); return 'Submitted for review.'; });
  taskAction('complete', (id, u, f) => {
    completeTask(id, u, f.result);
    const w = customerStillWaiting(getTask(id)!);
    return w ? `Marked done. Heads-up: ${w.customer} is still waiting for a reply.` : 'Marked done.';
  });
  taskAction('approve', (id, u, f) => {
    const r = approveTask(id, u, f.note);
    return r.customerStillWaiting
      ? `Approved. ${r.customerStillWaiting.customer} is still waiting for a reply — the conversation stays open for ${r.customerStillWaiting.assignedTo ?? 'sales (unassigned)'}.`
      : 'Approved.';
  });
  taskAction('return', (id, u, f) => { returnTask(id, u, f.note); return 'Returned to the owner with your note.'; });
  taskAction('assign', (id, u, f) => { reassignTask(id, u, num(f.owner_id), dueFromInput(f.due)); return 'Saved.'; });
  taskAction('edit', (id, u, f) => { editTask(id, u, { title: f.title, description: f.description || null, done_criteria: f.done_criteria || null, priority: f.priority as any, reviewer_id: num(f.reviewer_id), project_id: num(f.project_id) }); return 'Saved.'; });
  taskAction('comment', (id, u, f) => { commentTask(id, u, f.body); });
  taskAction('cancel', (id, u) => { cancelTask(id, u); return 'Task cancelled.'; });

  // ───────── My Work
  app.get('/my-work', (c) => {
    const user = c.get('user');
    if (!allowed(c, 'my_work')) return c.html(<Forbidden user={user} module="my_work" />, 403);
    const mine = listTasks({ owner: user.id, open: true });
    const needsMe = mine.filter((t) => t.status === 'returned' || t.status === 'blocked');
    const doing = mine.filter((t) => t.status === 'todo' || t.status === 'in_progress');
    const submitted = mine.filter((t) => t.status === 'in_review');
    const reviews = all<TaskRow>(
      `SELECT t.*, o.name AS owner_name, r.name AS reviewer_name, p.name AS project_name FROM tasks t LEFT JOIN users o ON o.id = t.owner_id LEFT JOIN users r ON r.id = t.reviewer_id LEFT JOIN projects p ON p.id = t.project_id
       WHERE t.status = 'in_review' AND (t.reviewer_id = ? ${isManager(user) ? 'OR t.reviewer_id IS NULL' : ''}) ORDER BY t.due_at`, user.id,
    );
    const convs = all<any>(
      `SELECT cv.*, c.name AS customer, (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = cv.id AND m.status = 'draft') AS drafts,
        (SELECT COUNT(*) FROM followup_decisions d WHERE d.conversation_id = cv.id AND d.status = 'proposed') AS proposals
       FROM conversations cv JOIN customers c ON c.id = cv.customer_id WHERE cv.assigned_to = ? AND cv.status = 'open'
       ORDER BY CASE cv.waiting_on WHEN 'us' THEN 0 ELSE 1 END, COALESCE(cv.last_inbound_at, cv.next_follow_up_at)`, user.id,
    );
    const recentDone = all<TaskRow>(`SELECT t.*, NULL AS owner_name, NULL AS reviewer_name, NULL AS project_name FROM tasks t WHERE t.owner_id = ? AND t.status = 'done' ORDER BY t.completed_at DESC LIMIT 5`, user.id);
    const waitingAfterDone = recentDone.map((t) => ({ t, w: customerStillWaiting(t) })).filter((x) => x.w);
    const outreach = get<{ n: number }>(`SELECT COUNT(*) n FROM outreach_members WHERE assigned_to = ? AND status IN ('to_contact','drafted')`, user.id)!.n;
    const overdue = mine.filter((t) => t.due_at && t.due_at < nowIso()).length;
    const waitingUs = convs.filter((cv) => cv.waiting_on === 'us');
    return c.html(
      <Layout title={`My Work — ${user.name.split(' ')[0]}`} user={user} active="my_work" flash={c.get('flash')}
        subtitle="Project tasks and sales conversations assigned to you. Record results, report blockers, submit for review.">
        <div class="kpis">
          <Kpi label="Needs your attention" value={needsMe.length} tone={needsMe.length ? 'bad' : 'ok'} hint="Returned or blocked" />
          <Kpi label="Customers waiting on you" value={waitingUs.length} tone={waitingUs.length ? 'warn' : 'ok'} />
          <Kpi label="Open tasks" value={mine.length} hint={overdue ? `${overdue} overdue` : 'None overdue'} tone={overdue ? 'bad' : 'neutral'} />
          <Kpi label="Reviews waiting on you" value={reviews.length} tone={reviews.length ? 'warn' : 'neutral'} href="#reviews" />
          {outreach ? <Kpi label="Outreach to do" value={outreach} href="/ai/outreach" tone="info" /> : null}
        </div>
        {waitingAfterDone.length ? (
          <div class="callout bad">
            <strong>You finished the internal work — the customer still needs an answer</strong>
            {waitingAfterDone.map(({ t, w }) => <div><a href={`/inbox/${w!.conversationId}`}>{w!.customer}</a> — after “<a href={`/tasks/${t.id}`}>{t.title}</a>”. Conversation owner: {w!.assignedTo ?? 'unassigned'}.</div>)}
          </div>
        ) : null}
        <div class="split">
          <div>
            {needsMe.length ? <Card title="Returned or blocked" class="flush"><TaskTable tasks={needsMe} showOwner={false} /></Card> : null}
            <Card title={`My tasks (${doing.length})`} class="flush"><TaskTable tasks={doing} showOwner={false} empty="Nothing assigned right now." /></Card>
            {submitted.length ? <Card title="Submitted — waiting for review" class="flush"><TaskTable tasks={submitted} showOwner={false} /></Card> : null}
            <Card title={`Reviews waiting on me (${reviews.length})`} id="reviews" class="flush" sub="Approve if the result meets the done criteria, or return it with what’s missing.">
              {reviews.length ? (
                <ul class="list" style="padding:0 18px 8px">
                  {reviews.map((t) => {
                    const w = customerStillWaiting(t);
                    return (
                      <li>
                        <div class="row between"><a href={`/tasks/${t.id}`} class="item-title">{t.title}</a><Due d={t.due_at} /></div>
                        <div class="item-meta"><Person name={t.owner_name} /><span>{entityLabel(t.entity_type, t.entity_id)}</span></div>
                        {t.done_criteria ? <div class="small muted" style="margin-top:6px"><strong>Done when:</strong> {truncate(t.done_criteria, 220)}</div> : null}
                        <div class="callout ok small pre" style="margin:6px 0">{t.result_note ?? '(no result recorded)'}</div>
                        {w ? <div class="small" style="color:var(--warn);margin-bottom:6px">Approving won’t answer {w.customer} — they’re still waiting.</div> : null}
                        <form method="post" action={`/tasks/${t.id}/approve`} class="row">
                          <input type="text" name="note" placeholder="Note (required to return)" style="flex:1" />
                          <button class="btn primary small">Approve</button>
                          <button class="btn danger small" formaction={`/tasks/${t.id}/return`}>Return</button>
                        </form>
                      </li>
                    );
                  })}
                </ul>
              ) : <Empty>No reviews waiting.</Empty>}
            </Card>
          </div>
          <div>
            <Card title={`My conversations (${convs.length})`} sub="Customers waiting on you first.">
              {convs.length ? (
                <ul class="list">
                  {convs.map((cv) => (
                    <li>
                      <a href={`/inbox/${cv.id}`} class="item-title">{cv.customer}</a>
                      <div class="muted small">{cv.subject}</div>
                      <div class="item-meta">
                        {cv.waiting_on === 'us' ? <Badge tone="bad">Waiting on you · <When d={cv.last_inbound_at} /></Badge> : <Badge tone="info">Waiting on customer</Badge>}
                        {cv.waiting_on === 'customer' ? <span>Follow up: <Due d={cv.next_follow_up_at} /></span> : null}
                        {cv.drafts ? <Badge tone="ai">{plural(cv.drafts, 'draft')}</Badge> : null}
                        {cv.proposals ? <Badge tone="ai">Autopilot suggestion</Badge> : null}
                      </div>
                    </li>
                  ))}
                </ul>
              ) : <Empty>No conversations assigned to you.</Empty>}
            </Card>
            {recentDone.length ? (
              <Card title="Recently done">
                <ul class="list small">{recentDone.map((t) => <li><a href={`/tasks/${t.id}`}>{t.title}</a> <span class="muted">· {rel(t.completed_at)}</span></li>)}</ul>
              </Card>
            ) : null}
          </div>
        </div>
      </Layout>,
    );
  });
}

export { setFlash, Text };
