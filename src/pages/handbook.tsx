/** @jsxImportSource hono/jsx */
// Company Handbook — reviewed answers on compatibility, warranty, returns and training.
// Every answer carries its evidence and a review date. Only APPROVED answers are used by
// reply drafts and Follow-up Autopilot, so a stale or unreviewed answer never reaches a customer.
import type { FC } from 'hono/jsx';
import type { App } from '../http.ts';
import { allowed, act, formData, num } from '../http.ts';
import { Layout, Forbidden } from '../ui/layout.tsx';
import { Card, Kpi, Badge, Status, Empty, Due, Person, UserSelect, Text } from '../ui/components.tsx';
import { NewTaskForm } from '../ui/taskform.tsx';
import { all, get, insert, update } from '../db/db.ts';
import { addDays, now, nowIso, fmtDate, fmtDateTime } from '../lib/time.ts';
import { titleCase, truncate } from '../lib/format.ts';
import { logActivity, activityFor } from '../lib/activity.ts';
import { can, isManager, listUsers, type User } from '../lib/auth.ts';

export const CATEGORIES = ['compatibility', 'warranty', 'returns', 'training', 'regulations', 'operations'] as const;
const STATUS_LABEL: Record<string, string> = { draft: 'Draft', in_review: 'In review', approved: 'Approved', needs_update: 'Needs update' };

interface Article {
  id: number; title: string; category: string; question: string | null; answer: string; evidence: string | null; applies_to: string | null; status: string;
  author_id: number | null; reviewer_id: number | null; reviewed_at: string | null; review_due_at: string | null; created_at: string | null; updated_at: string | null;
  author?: string | null; reviewer?: string | null;
}

const SELECT = `SELECT h.*, a.name AS author, r.name AS reviewer FROM handbook_articles h LEFT JOIN users a ON a.id = h.author_id LEFT JOIN users r ON r.id = h.reviewer_id`;
const getArticle = (id: number) => get<Article>(`${SELECT} WHERE h.id = ?`, id);

const canEditArticle = (u: User, a?: Article) => can(u, 'handbook', 'edit') || (!!a && a.author_id === u.id);
function canApprove(u: User, a: Article): { ok: boolean; why?: string } {
  if (a.reviewer_id !== u.id && !isManager(u)) return { ok: false, why: `Only the reviewer${a.reviewer ? ` (${a.reviewer})` : ''} or a manager can approve.` };
  if (a.author_id === u.id && u.role !== 'owner') return { ok: false, why: 'You wrote this answer — someone else must approve it.' };
  return { ok: true };
}
const overdue = (a: Article) => !!a.review_due_at && a.review_due_at < nowIso();

const SKU_LINKS: FC<{ applies?: string | null }> = ({ applies }) => {
  if (!applies) return <span class="muted">—</span>;
  const parts = applies.split(/,\s*/);
  return (
    <span>
      {parts.map((p, i) => {
        const sku = get<{ id: number }>(`SELECT id FROM skus WHERE sku = ?`, p.trim());
        return <>{i ? ', ' : ''}{sku ? <a href={`/inventory/skus/${sku.id}`} class="mono">{p.trim()}</a> : <span>{p.trim()}</span>}</>;
      })}
    </span>
  );
};

const ArticleForm: FC<{ a?: Article; users: User[]; action: string }> = ({ a, users, action }) => (
  <form method="post" action={action} class="stack-form">
    <div class="form-grid">
      <label class="field full">Title<input type="text" name="title" required value={a?.title ?? ''} placeholder="e.g. Mini 5 Pro: which controllers work?" /></label>
      <label class="field">Category
        <select name="category">{CATEGORIES.map((c) => <option value={c} selected={a?.category === c}>{titleCase(c)}</option>)}</select>
      </label>
      <label class="field">Reviewer <span class="hint">Who checks this answer</span><UserSelect name="reviewer_id" users={users} value={a?.reviewer_id ?? null} noneLabel="— Any manager —" /></label>
      <label class="field full">Customer question <span class="hint">How customers actually ask it</span><input type="text" name="question" value={a?.question ?? ''} /></label>
    </div>
    <label class="field">Answer <span class="hint">What staff should tell the customer. Be specific — this text is reused in reply drafts once approved.</span><textarea name="answer" required style="min-height:160px">{a?.answer ?? ''}</textarea></label>
    <label class="field">Evidence <span class="hint">Where this comes from: manufacturer page, box label photo, store policy version, bench test</span><textarea name="evidence">{a?.evidence ?? ''}</textarea></label>
    <label class="field">Applies to <span class="hint">SKUs, comma-separated</span><input type="text" name="applies_to" value={a?.applies_to ?? ''} placeholder="MINI5P-RC2, MINI5P-FMC-RC2" /></label>
    {a?.status === 'approved' ? <div class="callout warn small">Saving changes moves this answer back to <strong>In review</strong> — it stops feeding AI drafts until it’s approved again.</div> : null}
    <div class="row"><button class="btn primary" name="submit" value="save">Save</button><button class="btn" name="submit" value="review">Save & send for review</button></div>
  </form>
);

export function register(app: App) {
  app.get('/handbook', (c) => {
    const user = c.get('user');
    if (!allowed(c, 'handbook')) return c.html(<Forbidden user={user} module="handbook" />, 403);
    const q = (c.req.query('q') ?? '').trim();
    const category = c.req.query('category') ?? '';
    const status = c.req.query('status') ?? '';
    const w: string[] = [];
    const p: unknown[] = [];
    if (q) { w.push('(h.title LIKE ? OR h.question LIKE ? OR h.answer LIKE ? OR h.applies_to LIKE ?)'); p.push(`%${q}%`, `%${q}%`, `%${q}%`, `%${q}%`); }
    if (category) { w.push('h.category = ?'); p.push(category); }
    if (status === 'overdue') { w.push(`h.review_due_at < ? AND h.status <> 'draft'`); p.push(nowIso()); }
    else if (status) { w.push('h.status = ?'); p.push(status); }
    const rows = all<Article>(`${SELECT} ${w.length ? 'WHERE ' + w.join(' AND ') : ''} ORDER BY CASE h.status WHEN 'needs_update' THEN 0 WHEN 'in_review' THEN 1 WHEN 'draft' THEN 2 ELSE 3 END, h.category, h.title`, ...p);
    const allRows = all<Article>(SELECT);
    const counts = {
      approved: allRows.filter((a) => a.status === 'approved').length,
      review: allRows.filter((a) => a.status === 'in_review').length,
      needs: allRows.filter((a) => a.status === 'needs_update').length,
      overdue: allRows.filter((a) => overdue(a) && a.status !== 'draft').length,
    };

    return c.html(
      <Layout
        title="Company Handbook"
        user={user}
        active="handbook"
        flash={c.get('flash')}
        subtitle="Answers the team can stand behind: product compatibility, warranty, returns, training and store procedures — each with its evidence, a reviewer and a review date."
        actions={can(user, 'handbook', 'edit') ? <a class="btn primary" href="/handbook/new">New answer</a> : null}
      >
        <div class="callout ai">
          <strong>Only approved answers are used by AI</strong>
          Reply drafts and Follow-up Autopilot quote approved answers as facts. Drafts, answers in review and answers marked “needs update” are never used — so fixing an answer here immediately changes what the AI suggests.
        </div>

        <div class="kpis">
          <Kpi label="Approved answers" value={counts.approved} tone="ok" href="/handbook?status=approved" />
          <Kpi label="Waiting for review" value={counts.review} tone={counts.review ? 'warn' : 'neutral'} href="/handbook?status=in_review" />
          <Kpi label="Marked needs update" value={counts.needs} tone={counts.needs ? 'bad' : 'ok'} href="/handbook?status=needs_update" />
          <Kpi label="Past review date" value={counts.overdue} tone={counts.overdue ? 'bad' : 'ok'} href="/handbook?status=overdue" />
        </div>

        <form method="get" action="/handbook" class="filters">
          <input type="search" name="q" value={q} placeholder="Search answers, e.g. “RC 2”, “refund”, “certificate”" style="min-width:280px" />
          <select name="category"><option value="">All categories</option>{CATEGORIES.map((cat) => <option value={cat} selected={cat === category}>{titleCase(cat)}</option>)}</select>
          <select name="status">
            <option value="">Any status</option>
            {Object.entries(STATUS_LABEL).map(([k, l]) => <option value={k} selected={k === status}>{l}</option>)}
            <option value="overdue" selected={status === 'overdue'}>Past review date</option>
          </select>
          <button class="btn">Filter</button>
          {q || category || status ? <a href="/handbook" class="small">Clear</a> : null}
        </form>

        <Card class="flush">
          {rows.length ? (
            <div class="table-wrap">
              <table class="table">
                <thead><tr><th>Answer</th><th>Category</th><th>Status</th><th>Reviewer</th><th>Last reviewed</th><th>Review due</th></tr></thead>
                <tbody>
                  {rows.map((a) => (
                    <tr class={a.status === 'needs_update' || (overdue(a) && a.status !== 'draft') ? 'row-bad' : a.status === 'in_review' ? 'row-warn' : ''}>
                      <td>
                        <a href={`/handbook/${a.id}`}><strong>{a.title}</strong></a>
                        <span class="sub">{truncate(a.answer, 150)}</span>
                      </td>
                      <td><Badge>{titleCase(a.category)}</Badge></td>
                      <td class="nowrap"><Status s={a.status} label={STATUS_LABEL[a.status]} />{a.status === 'approved' ? <span class="sub">Used by AI</span> : <span class="sub">Not used by AI</span>}</td>
                      <td><Person name={a.reviewer} empty="Any manager" /></td>
                      <td class="small nowrap">{a.reviewed_at ? fmtDate(a.reviewed_at) : <span class="muted">Never</span>}</td>
                      <td class="nowrap">{a.review_due_at ? <Due d={a.review_due_at} /> : <span class="muted">—</span>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : <Empty>No answers match. {can(user, 'handbook', 'edit') ? <a href="/handbook/new">Write one →</a> : null}</Empty>}
        </Card>
      </Layout>,
    );
  });

  app.get('/handbook/new', (c) => {
    const user = c.get('user');
    if (!can(user, 'handbook', 'edit')) return c.html(<Forbidden user={user} module="handbook" />, 403);
    return c.html(
      <Layout title="New handbook answer" user={user} active="handbook" flash={c.get('flash')} subtitle="New answers start as drafts. They’re used by AI only after a reviewer approves them." actions={<a class="btn" href="/handbook">← Handbook</a>}>
        <Card><ArticleForm users={listUsers()} action="/handbook" /></Card>
      </Layout>,
    );
  });

  app.post('/handbook', async (c) => {
    const user = c.get('user');
    const f = await formData(c);
    let id = 0;
    const res = await act(c, () => {
      if (!can(user, 'handbook', 'edit')) throw new Error('You can’t add handbook answers.');
      if (!f.title?.trim() || !f.answer?.trim()) throw new Error('A title and an answer are required.');
      const toReview = f.submit === 'review';
      id = insert('handbook_articles', {
        title: f.title.trim(), category: CATEGORIES.includes(f.category as any) ? f.category : 'operations', question: f.question || null, answer: f.answer.trim(),
        evidence: f.evidence || null, applies_to: f.applies_to || null, status: toReview ? 'in_review' : 'draft', author_id: user.id, reviewer_id: num(f.reviewer_id),
        review_due_at: toReview ? addDays(now(), 3).toISOString() : null, created_at: nowIso(), updated_at: nowIso(),
      });
      logActivity({ userId: user.id, entityType: 'handbook', entityId: id, action: 'created', detail: `Handbook answer created: ${f.title.trim()}${toReview ? ' (sent for review)' : ''}` });
      return toReview ? 'Answer saved and sent for review.' : 'Draft saved. Send it for review when it’s ready.';
    }, '/handbook/new');
    return id ? c.redirect(`/handbook/${id}`, 303) : res;
  });

  app.get('/handbook/:id', (c) => {
    const user = c.get('user');
    if (!allowed(c, 'handbook')) return c.html(<Forbidden user={user} module="handbook" />, 403);
    const id = Number(c.req.param('id'));
    const a = getArticle(id);
    if (!a) return c.notFound();
    const approve = canApprove(user, a);
    const editable = canEditArticle(user, a);
    const tasks = all<any>(`SELECT t.*, u.name AS owner FROM tasks t LEFT JOIN users u ON u.id = t.owner_id WHERE t.entity_type = 'handbook' AND t.entity_id = ? ORDER BY t.created_at DESC`, id);
    const activity = activityFor('handbook', id, 20);

    return c.html(
      <Layout
        title={a.title}
        user={user}
        active="handbook"
        flash={c.get('flash')}
        subtitle={<><Badge>{titleCase(a.category)}</Badge> <Status s={a.status} label={STATUS_LABEL[a.status]} /> · {a.status === 'approved' ? 'Used in AI reply drafts' : 'Not used by AI until approved'}</>}
        actions={<>{editable ? <a class="btn" href={`/handbook/${id}/edit`}>Edit</a> : null}<a class="btn" href="/handbook">← Handbook</a></>}
      >
        {a.status === 'needs_update' ? <div class="callout bad"><strong>Marked as needing an update</strong>Don’t quote this answer to customers until it’s re-verified. See the evidence notes below.</div> : null}
        {a.status !== 'needs_update' && overdue(a) && a.status !== 'draft' ? <div class="callout warn"><strong>Past its review date ({fmtDate(a.review_due_at)})</strong>Check the source still says the same thing, then approve it again.</div> : null}

        <div class="split">
          <div>
            <Card title={a.question ? `“${a.question}”` : 'Answer'} sub={a.question ? 'How customers ask it' : undefined}>
              <div class="section-title">What to tell the customer</div>
              <Text>{a.answer}</Text>
              <div class="section-title">Evidence</div>
              {a.evidence ? <Text>{a.evidence}</Text> : <p class="muted">No evidence recorded — reviewers should not approve an answer without a source.</p>}
              <div class="section-title">Applies to</div>
              <SKU_LINKS applies={a.applies_to} />
            </Card>

            {tasks.length ? (
              <Card title="Related work">
                <ul class="list">
                  {tasks.map((t) => <li><a href={`/tasks/${t.id}`}>{t.title}</a><div class="item-meta"><Status s={t.status} /><Person name={t.owner} /><Due d={t.due_at} done={t.status === 'done'} /></div></li>)}
                </ul>
              </Card>
            ) : null}
          </div>
          <div>
            <Card title="Review">
              <table class="table compact">
                <tbody>
                  <tr><td class="muted">Author</td><td><Person name={a.author} empty="—" /></td></tr>
                  <tr><td class="muted">Reviewer</td><td><Person name={a.reviewer} empty="Any manager" /></td></tr>
                  <tr><td class="muted">Last reviewed</td><td>{a.reviewed_at ? fmtDateTime(a.reviewed_at) : 'Never'}</td></tr>
                  <tr><td class="muted">Review due</td><td>{a.review_due_at ? <Due d={a.review_due_at} /> : '—'}</td></tr>
                  <tr><td class="muted">Last edited</td><td>{fmtDateTime(a.updated_at)}</td></tr>
                </tbody>
              </table>
              <div class="stack" style="margin-top:12px">
                {(a.status === 'draft' || a.status === 'needs_update') && editable ? (
                  <form method="post" action={`/handbook/${id}/submit`}><button class="btn primary">Send for review</button></form>
                ) : null}
                {a.status !== 'draft' && (a.status !== 'approved' || overdue(a)) ? (
                  approve.ok ? (
                    <form method="post" action={`/handbook/${id}/approve`} class="stack-form">
                      <label class="field">Approval note <span class="hint">optional — what did you check?</span><input type="text" name="note" placeholder="e.g. Checked Nov box label" /></label>
                      <div><button class="btn primary">{a.status === 'approved' ? 'Re-approve (reviewed again)' : 'Approve answer'}</button></div>
                      <span class="small muted">Approving sets the next review date 180 days out.</span>
                    </form>
                  ) : <div class="callout info small">{approve.why}</div>
                ) : null}
                {a.status !== 'needs_update' ? (
                  <details>
                    <summary>Something wrong with this answer?</summary>
                    <form method="post" action={`/handbook/${id}/needs-update`} class="stack-form">
                      <label class="field">What’s wrong<input type="text" name="note" required placeholder="e.g. Box label now says Plus battery is 3 cells" /></label>
                      <div><button class="btn danger small">Mark as needs update</button></div>
                      <span class="small muted">Stops AI drafts from using it straight away.</span>
                    </form>
                  </details>
                ) : null}
              </div>
            </Card>

            <Card>
              <NewTaskForm entityType="handbook" entityId={id} returnTo={`/handbook/${id}`} title={`Re-verify handbook answer: ${a.title}`} doneCriteria="Check against the source (box label / manufacturer page / policy), update the answer and evidence, and send it for review." ownerId={a.author_id} />
            </Card>

            <Card title="History">
              {activity.length ? (
                <ul class="timeline">
                  {activity.map((x) => <li><span>{x.detail ?? x.action}</span><div class="when">{fmtDateTime(x.at)} · {x.user_name ?? 'System'}</div></li>)}
                </ul>
              ) : <Empty>No changes recorded in HQ yet.</Empty>}
            </Card>
          </div>
        </div>
      </Layout>,
    );
  });

  app.get('/handbook/:id/edit', (c) => {
    const user = c.get('user');
    const id = Number(c.req.param('id'));
    const a = getArticle(id);
    if (!a) return c.notFound();
    if (!canEditArticle(user, a)) return c.html(<Forbidden user={user} module="handbook" />, 403);
    return c.html(
      <Layout title={`Edit: ${a.title}`} user={user} active="handbook" flash={c.get('flash')} actions={<a class="btn" href={`/handbook/${id}`}>← Back</a>}>
        <Card><ArticleForm a={a} users={listUsers()} action={`/handbook/${id}/edit`} /></Card>
      </Layout>,
    );
  });

  app.post('/handbook/:id/edit', async (c) => {
    const user = c.get('user');
    const id = Number(c.req.param('id'));
    const f = await formData(c);
    return act(c, () => {
      const a = getArticle(id);
      if (!a) throw new Error('Answer not found');
      if (!canEditArticle(user, a)) throw new Error('You can’t edit this answer.');
      if (!f.title?.trim() || !f.answer?.trim()) throw new Error('A title and an answer are required.');
      const toReview = f.submit === 'review';
      const nextStatus = toReview || a.status === 'approved' ? 'in_review' : a.status;
      update('handbook_articles', id, {
        title: f.title.trim(), category: CATEGORIES.includes(f.category as any) ? f.category : a.category, question: f.question || null, answer: f.answer.trim(),
        evidence: f.evidence || null, applies_to: f.applies_to || null, reviewer_id: num(f.reviewer_id), status: nextStatus, updated_at: nowIso(),
        review_due_at: nextStatus === 'in_review' && a.status !== 'in_review' ? addDays(now(), 3).toISOString() : a.review_due_at,
      });
      logActivity({ userId: user.id, entityType: 'handbook', entityId: id, action: 'edited', detail: `Edited${nextStatus !== a.status ? ` — now ${STATUS_LABEL[nextStatus]}` : ''}` });
      return nextStatus === 'in_review' && a.status === 'approved' ? 'Saved. The answer is back in review and won’t be used by AI until approved.' : 'Saved.';
    }, `/handbook/${id}`);
  });

  app.post('/handbook/:id/submit', async (c) => {
    const user = c.get('user');
    const id = Number(c.req.param('id'));
    return act(c, () => {
      const a = getArticle(id);
      if (!a) throw new Error('Answer not found');
      if (!canEditArticle(user, a)) throw new Error('You can’t submit this answer.');
      if (!['draft', 'needs_update'].includes(a.status)) throw new Error('Only drafts or answers needing an update can be sent for review.');
      update('handbook_articles', id, { status: 'in_review', review_due_at: addDays(now(), 3).toISOString(), updated_at: nowIso() });
      logActivity({ userId: user.id, entityType: 'handbook', entityId: id, action: 'submitted', detail: 'Sent for review' });
      return `Sent for review${a.reviewer ? ` to ${a.reviewer}` : ''}.`;
    }, `/handbook/${id}`);
  });

  app.post('/handbook/:id/approve', async (c) => {
    const user = c.get('user');
    const id = Number(c.req.param('id'));
    const f = await formData(c);
    return act(c, () => {
      const a = getArticle(id);
      if (!a) throw new Error('Answer not found');
      const r = canApprove(user, a);
      if (!r.ok) throw new Error(r.why);
      if (a.status === 'draft') throw new Error('Send the draft for review first.');
      const note = (f.note ?? '').trim();
      update('handbook_articles', id, {
        status: 'approved', reviewer_id: a.reviewer_id ?? user.id, reviewed_at: nowIso(), review_due_at: addDays(now(), 180).toISOString(), updated_at: nowIso(),
        evidence: note ? `${a.evidence ? a.evidence + '\n' : ''}Reviewed ${fmtDate(nowIso())} by ${user.name}: ${note}` : a.evidence,
      });
      logActivity({ userId: user.id, entityType: 'handbook', entityId: id, action: 'approved', detail: `Approved${note ? ` — ${note}` : ''}` });
      return 'Approved. AI reply drafts can now use this answer; next review in 180 days.';
    }, `/handbook/${id}`);
  });

  app.post('/handbook/:id/needs-update', async (c) => {
    const user = c.get('user');
    const id = Number(c.req.param('id'));
    const f = await formData(c);
    return act(c, () => {
      if (!allowed(c, 'handbook')) throw new Error('No access.');
      const a = getArticle(id);
      if (!a) throw new Error('Answer not found');
      const note = (f.note ?? '').trim();
      if (!note) throw new Error('Say what is wrong so the author can fix it.');
      update('handbook_articles', id, { status: 'needs_update', evidence: `${a.evidence ? a.evidence + '\n' : ''}Flagged ${fmtDate(nowIso())} by ${user.name}: ${note}`, updated_at: nowIso() });
      logActivity({ userId: user.id, entityType: 'handbook', entityId: id, action: 'flagged', detail: `Marked needs update — ${note}` });
      return 'Marked as needing an update. AI drafts will stop using it.';
    }, `/handbook/${id}`);
  });
}
