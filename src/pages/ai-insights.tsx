/** @jsxImportSource hono/jsx */
// AI Insights: findings from real records, each with evidence and a ready-to-assign task.
// A manager edits the suggested owner/due/done criteria and turns it into work in one step.
import type { App } from '../http.ts';
import { allowed, act, formData, num, atLocal } from '../http.ts';
import { Layout, Forbidden } from '../ui/layout.tsx';
import { Card, Kpi, Badge, Person, Status, Tabs, UserSelect, When, Due } from '../ui/components.tsx';
import { insightsList, insightToTask, dismissInsight, refreshInsights } from '../ai/insights.ts';
import { listUsers } from '../lib/auth.ts';
import { inputDate, fmtDateTime } from '../lib/time.ts';
import { titleCase } from '../lib/format.ts';
import { STATUS_LABEL } from '../domain/tasks.ts';

const KIND_LABEL: Record<string, string> = {
  stock_mismatch: 'Stock count mismatch', payment_not_in_bank: 'Money not in bank', unexplained_deposit: 'Unmatched deposit', refund_waiting: 'Refund waiting',
  data_feed: 'Data feed', unassigned_customer: 'Customer unassigned', done_but_waiting: 'Customer still waiting', out_of_stock_demand: 'Out of stock, in demand',
  handbook_stale: 'Handbook out of date', missing_alt: 'Website images',
};

export function register(app: App) {
  app.get('/ai/insights', (c) => {
    const user = c.get('user');
    if (!allowed(c, 'insights')) return c.html(<Forbidden user={user} module="insights" />, 403);
    const tab = c.req.query('status') ?? 'new';
    const canAct = allowed(c, 'insights', 'edit');
    const all = insightsList();
    const list = all.filter((i) => (tab === 'all' ? true : i.status === tab));
    const users = listUsers();
    const n = (s: string) => all.filter((i) => i.status === s).length;
    return c.html(
      <Layout title="AI Insights" user={user} active="insights" flash={c.get('flash')}
        subtitle="Things HQ noticed in the records — stock that doesn't add up, money that hasn't reached the bank, customers nobody owns. Each one says why, and comes with a task you can assign: which item, which location, what to hand back."
        actions={<form method="post" action="/ai/insights/refresh" class="inline"><button class="btn ai">Look again</button></form>}>
        <div class="kpis">
          <Kpi label="New findings" value={n('new')} tone={n('new') ? 'warn' : 'ok'} hint={`${all.filter((i) => i.status === 'new' && i.severity === 'high').length} high severity`} />
          <Kpi label="Turned into tasks" value={n('tasked')} tone="info" hint={`${all.filter((i) => i.status === 'tasked' && i.task_status === 'done').length} done`} />
          <Kpi label="Resolved" value={n('resolved')} tone="ok" hint="Task approved, or the condition went away" />
          <Kpi label="Dismissed" value={n('dismissed')} />
        </div>
        <Tabs active={tab} tabs={[
          { key: 'new', label: 'New', count: n('new'), href: '/ai/insights?status=new' },
          { key: 'tasked', label: 'Tasked', count: n('tasked'), href: '/ai/insights?status=tasked' },
          { key: 'resolved', label: 'Resolved', count: n('resolved'), href: '/ai/insights?status=resolved' },
          { key: 'dismissed', label: 'Dismissed', count: n('dismissed'), href: '/ai/insights?status=dismissed' },
          { key: 'all', label: 'All', href: '/ai/insights?status=all' },
        ]} />
        {list.length ? list.map((i) => (
          <section class="card" id={`i${i.id}`} style={i.severity === 'high' && i.status === 'new' ? 'border-left:3px solid var(--bad)' : ''}>
            <div class="card-head">
              <div>
                <div class="row" style="gap:8px"><Status s={i.severity} label={titleCase(i.severity)} /><Badge tone="ai">{KIND_LABEL[i.kind] ?? titleCase(i.kind)}</Badge><span class="muted small">noticed <When d={i.created_at} /></span></div>
                <h2 style="margin-top:6px">{i.title}</h2>
              </div>
              <Status s={i.status} />
            </div>
            <p>{i.summary}</p>
            {i.evidence.length ? <div class="row small">Evidence: {i.evidence.map((e: any) => (e.href ? <a href={e.href}>{e.label}</a> : <span>{e.label}</span>))}</div> : null}

            {i.status === 'new' && canAct ? (
              <details open={i.severity === 'high'} style="margin-top:10px">
                <summary>Turn into a task</summary>
                <form method="post" action={`/ai/insights/${i.id}/task`} class="stack-form">
                  <label class="field">Task<input type="text" name="title" value={i.suggested.title} /></label>
                  <label class="field">Done when… <span class="hint">what to check and what to hand back</span><textarea name="done_criteria">{i.suggested.done_criteria ?? ''}</textarea></label>
                  <div class="form-grid">
                    <label class="field">Owner<UserSelect name="owner_id" users={users} value={i.suggested.owner_id ?? null} /></label>
                    <label class="field">Reviewer<UserSelect name="reviewer_id" users={users} value={i.suggested.reviewer_id ?? null} noneLabel="— No review —" /></label>
                    <label class="field">Due<input type="date" name="due" value={inputDate(i.suggested.due_at ?? null)} /></label>
                    <label class="field">Priority<select name="priority">{['urgent', 'high', 'normal', 'low'].map((p) => <option value={p} selected={p === (i.suggested.priority ?? 'normal')}>{p}</option>)}</select></label>
                  </div>
                  <div class="row">
                    <button class="btn primary">Create task</button>
                    <input type="text" name="note" placeholder="Why it doesn't need action (to dismiss)" style="flex:1;min-width:200px" />
                    <button class="btn ghost" formaction={`/ai/insights/${i.id}/dismiss`}>Dismiss</button>
                  </div>
                </form>
              </details>
            ) : null}
            {i.task_id ? (
              <div class="callout info small" style="margin-top:8px">
                <strong>Task: <a href={`/tasks/${i.task_id}`}>{i.task_title}</a></strong>
                <span>{STATUS_LABEL[i.task_status as keyof typeof STATUS_LABEL] ?? i.task_status} · owner <Person name={i.task_owner} /></span>
              </div>
            ) : null}
            {i.status === 'dismissed' || (i.status === 'resolved' && i.decision_note) ? <p class="muted small" style="margin-top:6px">{i.decision_note}{i.decided_by_name ? ` — ${i.decided_by_name}` : ''} · {fmtDateTime(i.decided_at)}</p> : null}
          </section>
        )) : <div class="card empty">Nothing here.</div>}
      </Layout>,
    );
  });

  app.post('/ai/insights/refresh', async (c) => act(c, () => {
    const r = refreshInsights();
    return `${r.created} new findings; ${r.resolved} resolved because the condition went away.`;
  }));

  app.post('/ai/insights/:id/task', async (c) => {
    const f = await formData(c);
    let taskId = 0;
    const res = await act(c, () => {
      if (!allowed(c, 'insights', 'edit')) throw new Error('Your role cannot create tasks from insights.');
      taskId = insightToTask(Number(c.req.param('id')), c.get('user'), {
        title: f.title, done_criteria: f.done_criteria, owner_id: num(f.owner_id), reviewer_id: num(f.reviewer_id), due_at: f.due ? atLocal(f.due, 17).toISOString() : undefined, priority: (f.priority as any) || undefined,
      });
      return 'Task created and assigned.';
    });
    return taskId ? c.redirect(`/ai/insights?status=new#i${c.req.param('id')}`, 303) : res;
  });

  app.post('/ai/insights/:id/dismiss', async (c) => {
    const f = await formData(c);
    return act(c, () => {
      if (!allowed(c, 'insights', 'edit')) throw new Error('Not allowed.');
      dismissInsight(Number(c.req.param('id')), c.get('user'), f.note);
      return 'Dismissed.';
    });
  });
}

export { Card, Due };
