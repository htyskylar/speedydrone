/** @jsxImportSource hono/jsx */
// Website CMS — pages, menus, image descriptions and the review queue for page changes.
// Body edits (by staff or drafted by AI) never go live directly: they become drafts that a
// reviewer approves and publishes. Publishing a draft linked to a Search & AI opportunity
// freezes the "before" numbers so the change can be measured afterwards.
import type { FC } from 'hono/jsx';
import type { App } from '../http.ts';
import { allowed, act, formData } from '../http.ts';
import { Layout, Forbidden } from '../ui/layout.tsx';
import { Card, Kpi, Badge, Status, Empty, When, Tabs, Person, Markdown } from '../ui/components.tsx';
import { NewTaskForm } from '../ui/taskform.tsx';
import { all, get, insert, update, tx } from '../db/db.ts';
import { addDays, now, nowIso, fmtDate, fmtDateTime } from '../lib/time.ts';
import { titleCase, truncate } from '../lib/format.ts';
import { logActivity, activityFor } from '../lib/activity.ts';
import { can, type User } from '../lib/auth.ts';
import { markPublished } from '../ai/content.ts';

const TYPE_TONE: Record<string, 'info' | 'neutral' | 'ai' | 'warn'> = { product: 'info', blog: 'ai', faq: 'warn', page: 'neutral', collection: 'neutral' };

/** Line diff (LCS) between two texts. */
export function lineDiff(a: string, b: string): Array<{ op: 'ctx' | 'add' | 'del'; line: string }> {
  const x = a.split('\n');
  const y = b.split('\n');
  const n = x.length;
  const m = y.length;
  const L: number[][] = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i][j] = x[i] === y[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  const out: Array<{ op: 'ctx' | 'add' | 'del'; line: string }> = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (x[i] === y[j]) { out.push({ op: 'ctx', line: x[i] }); i++; j++; }
    else if (L[i + 1][j] >= L[i][j + 1]) out.push({ op: 'del', line: x[i++] });
    else out.push({ op: 'add', line: y[j++] });
  }
  while (i < n) out.push({ op: 'del', line: x[i++] });
  while (j < m) out.push({ op: 'add', line: y[j++] });
  return out;
}

const Diff: FC<{ before: string; after: string }> = ({ before, after }) => {
  const d = lineDiff(before, after);
  // collapse long unchanged runs
  const rows: Array<{ op: string; line: string }> = [];
  let run: typeof d = [];
  const flush = () => {
    if (run.length > 6) rows.push(...run.slice(0, 2), { op: 'ctx', line: `… ${run.length - 4} unchanged lines …` }, ...run.slice(-2));
    else rows.push(...run);
    run = [];
  };
  for (const r of d) {
    if (r.op === 'ctx') run.push(r);
    else { flush(); rows.push(r); }
  }
  flush();
  return (
    <div class="diff">
      {rows.map((r) => <div class={r.op}>{r.op === 'add' ? '+ ' : r.op === 'del' ? '− ' : '  '}{r.line || ' '}</div>)}
    </div>
  );
};

interface DraftRow {
  id: number; page_id: number | null; kind: string; new_path: string | null; new_title: string | null; new_type: string | null; title: string; rationale: string | null;
  before_body: string | null; proposed_body: string; status: string; created_by: number | null; created_by_ai: number; content_opportunity_id: number | null;
  created_at: string; reviewed_by: number | null; reviewed_at: string | null; review_note: string | null; published_at: string | null;
  page_path?: string | null; creator?: string | null; reviewer?: string | null; opp_title?: string | null;
}

function draftsQuery(where = '', ...params: unknown[]): DraftRow[] {
  return all<DraftRow>(
    `SELECT d.*, p.path AS page_path, u.name AS creator, r.name AS reviewer, o.title AS opp_title
     FROM cms_drafts d LEFT JOIN cms_pages p ON p.id = d.page_id LEFT JOIN users u ON u.id = d.created_by LEFT JOIN users r ON r.id = d.reviewed_by
     LEFT JOIN content_opportunities o ON o.id = d.content_opportunity_id ${where}
     ORDER BY CASE d.status WHEN 'pending_review' THEN 0 WHEN 'approved' THEN 1 ELSE 2 END, d.created_at DESC`,
    ...params,
  );
}

const DraftAuthor: FC<{ d: DraftRow }> = ({ d }) => (
  <span class="nowrap">{d.created_by_ai ? <Badge tone="ai">AI draft</Badge> : null} {d.creator ? <Person name={d.creator} /> : d.created_by_ai ? <span class="muted small">Search & AI</span> : null}</span>
);

function canReview(user: User, d: DraftRow): { ok: boolean; why?: string } {
  if (!can(user, 'cms', 'manage')) return { ok: false, why: 'Only CMS managers can approve or publish.' };
  if (!d.created_by_ai && d.created_by === user.id && user.role !== 'owner') return { ok: false, why: 'You wrote this draft — someone else must review it.' };
  return { ok: true };
}

export function register(app: App) {
  app.get('/cms', (c) => {
    const user = c.get('user');
    if (!allowed(c, 'cms')) return c.html(<Forbidden user={user} module="cms" />, 403);
    const tab = (['pages', 'drafts', 'images', 'menus'] as const).find((t) => t === c.req.query('tab')) ?? 'pages';
    const pages = all<any>(
      `SELECT p.*, u.name AS editor,
        (SELECT COUNT(*) FROM cms_drafts d WHERE d.page_id = p.id AND d.status IN ('pending_review','approved')) AS open_drafts,
        (SELECT COUNT(*) FROM cms_images i WHERE i.page_id = p.id AND (i.alt IS NULL OR i.alt = '')) AS no_alt,
        (SELECT COUNT(*) FROM cms_images i WHERE i.page_id = p.id) AS images,
        (SELECT COUNT(*) FROM pageviews v WHERE v.path = p.path AND v.viewed_at >= ?) AS views30
       FROM cms_pages p LEFT JOIN users u ON u.id = p.updated_by ORDER BY CASE p.type WHEN 'page' THEN 0 WHEN 'product' THEN 1 WHEN 'faq' THEN 2 ELSE 3 END, p.path`,
      addDays(now(), -30).toISOString(),
    );
    const drafts = draftsQuery();
    const pending = drafts.filter((d) => d.status === 'pending_review');
    const images = all<any>(`SELECT i.*, p.path, p.id AS pid FROM cms_images i LEFT JOIN cms_pages p ON p.id = i.page_id ORDER BY (i.alt IS NULL OR i.alt = '') DESC, p.path`);
    const noAlt = images.filter((i) => !i.alt);
    const menus = all<any>(`SELECT * FROM cms_menus ORDER BY menu, parent_id IS NOT NULL, position`);
    const canEdit = can(user, 'cms', 'edit');

    return c.html(
      <Layout
        title="Website CMS"
        user={user}
        active="cms"
        flash={c.get('flash')}
        subtitle="Website pages, menus and image descriptions. Page changes — typed by staff or drafted by AI from real customer questions — wait in the review queue until someone approves and publishes them."
        actions={canEdit ? <a class="btn primary" href="/cms/new">New page draft</a> : null}
      >
        <div class="kpis">
          <Kpi label="Published pages" value={pages.filter((p) => p.status === 'published').length} />
          <Kpi label="Drafts waiting for review" value={pending.length} tone={pending.length ? 'warn' : 'ok'} hint={`${pending.filter((d) => d.created_by_ai).length} drafted by AI`} href="/cms?tab=drafts" />
          <Kpi label="Images without a description" value={noAlt.length} tone={noAlt.length ? 'warn' : 'ok'} href="/cms?tab=images" />
          <Kpi label="Pages without meta description" value={pages.filter((p) => !p.meta_description).length} tone="neutral" href="/seo#needs-work" />
        </div>

        <Tabs
          active={tab}
          tabs={[
            { key: 'pages', label: 'Pages', count: pages.length, href: '/cms?tab=pages' },
            { key: 'drafts', label: 'Drafts & review', count: pending.length, href: '/cms?tab=drafts' },
            { key: 'images', label: 'Images', count: noAlt.length, href: '/cms?tab=images' },
            { key: 'menus', label: 'Menus', href: '/cms?tab=menus' },
          ]}
        />

        {tab === 'pages' ? (
          <Card class="flush">
            <div class="table-wrap">
              <table class="table">
                <thead><tr><th>Page</th><th>Type</th><th>Status</th><th class="num">Views (30d)</th><th>Checks</th><th>Last change</th></tr></thead>
                <tbody>
                  {pages.map((p) => (
                    <tr>
                      <td><a href={`/cms/pages/${p.id}`}><strong>{p.title}</strong></a><span class="sub mono">{p.path}</span></td>
                      <td><Badge tone={TYPE_TONE[p.type] ?? 'neutral'}>{titleCase(p.type)}</Badge></td>
                      <td><Status s={p.status} />{p.open_drafts ? <> <Badge tone="warn">{p.open_drafts} draft{p.open_drafts === 1 ? '' : 's'}</Badge></> : null}</td>
                      <td class="num">{p.views30}</td>
                      <td class="small">
                        {!p.meta_description ? <div style="color:var(--warn)">No meta description</div> : null}
                        {p.no_alt ? <div style="color:var(--warn)">{p.no_alt} of {p.images} images without alt text</div> : null}
                        {p.meta_description && !p.no_alt ? <span class="muted">OK</span> : null}
                      </td>
                      <td class="small">{fmtDate(p.updated_at)}<span class="sub">{p.editor ?? '—'}</span></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Card>
        ) : null}

        {tab === 'drafts' ? (
          <Card class="flush" sub="Approve checks the facts; Publish makes it live. AI drafts are only suggestions until a person publishes them.">
            {drafts.length ? (
              <div class="table-wrap">
                <table class="table">
                  <thead><tr><th>Draft</th><th>Page</th><th>Written by</th><th>Status</th><th>Created</th><th>From</th></tr></thead>
                  <tbody>
                    {drafts.map((d) => (
                      <tr class={d.status === 'pending_review' ? 'row-warn' : ''}>
                        <td><a href={`/cms/drafts/${d.id}`}><strong>{d.title}</strong></a>{d.rationale ? <span class="sub">{truncate(d.rationale, 140)}</span> : null}</td>
                        <td class="small mono">{d.kind === 'new_page' ? <>{d.new_path} <Badge tone="info">new page</Badge></> : d.page_path}</td>
                        <td><DraftAuthor d={d} /></td>
                        <td><Status s={d.status} />{d.reviewer ? <span class="sub">by {d.reviewer}</span> : null}</td>
                        <td class="small"><When d={d.created_at} /></td>
                        <td class="small">{d.content_opportunity_id ? <a href={`/ai/search/opportunities/${d.content_opportunity_id}`}>Search & AI opportunity</a> : <span class="muted">Manual</span>}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : <Empty>No drafts.</Empty>}
          </Card>
        ) : null}

        {tab === 'images' ? (
          <Card class="flush" sub="Alt text describes an image for screen readers and image search. It’s a small field, so it saves directly (logged).">
            <div class="table-wrap">
              <table class="table">
                <thead><tr><th>Image</th><th>Page</th><th>Description (alt text)</th></tr></thead>
                <tbody>
                  {images.map((i) => (
                    <tr class={!i.alt ? 'row-warn' : ''}>
                      <td class="mono small">{i.file}{i.caption ? <span class="sub">Caption: {i.caption}</span> : null}</td>
                      <td class="small">{i.pid ? <a href={`/cms/pages/${i.pid}`}>{i.path}</a> : '—'}</td>
                      <td>
                        {canEdit ? (
                          <form method="post" action={`/cms/images/${i.id}/alt`} class="row" style="flex-wrap:nowrap">
                            <input type="text" name="alt" value={i.alt ?? ''} placeholder={i.caption ? `e.g. ${i.caption}` : 'Describe what the image shows'} />
                            <button class="btn small">Save</button>
                          </form>
                        ) : i.alt ?? <Badge tone="warn">Missing</Badge>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Card>
        ) : null}

        {tab === 'menus' ? (
          <div class="grid-2">
            {[...new Set(menus.map((m) => m.menu))].map((menu) => (
              <Card title={`${titleCase(menu)} menu`}>
                <ul class="list">
                  {menus.filter((m) => m.menu === menu && !m.parent_id).map((top) => {
                    const kids = menus.filter((m) => m.parent_id === top.id);
                    const linked = (path: string) => pages.find((p) => p.path === path.split('#')[0]);
                    return (
                      <li>
                        <div class="row between"><strong>{top.label}</strong><span class="mono small muted">{top.path}</span></div>
                        {kids.length ? (
                          <ul class="evidence">
                            {kids.map((k) => {
                              const p = linked(k.path);
                              return <li>{p ? <a href={`/cms/pages/${p.id}`}>{k.label}</a> : k.label} <span class="mono small muted">{k.path}</span>{!p && !k.path.startsWith('/collections') ? <> <Badge tone="warn">No CMS page</Badge></> : null}</li>;
                            })}
                          </ul>
                        ) : null}
                      </li>
                    );
                  })}
                </ul>
              </Card>
            ))}
          </div>
        ) : null}
      </Layout>,
    );
  });

  // ── single page
  app.get('/cms/pages/:id', (c) => {
    const user = c.get('user');
    if (!allowed(c, 'cms')) return c.html(<Forbidden user={user} module="cms" />, 403);
    const id = Number(c.req.param('id'));
    const p = get<any>(`SELECT p.*, u.name AS editor FROM cms_pages p LEFT JOIN users u ON u.id = p.updated_by WHERE p.id = ?`, id);
    if (!p) return c.notFound();
    const images = all<any>(`SELECT * FROM cms_images WHERE page_id = ? ORDER BY id`, id);
    const drafts = draftsQuery('WHERE d.page_id = ?', id);
    const since30 = addDays(now(), -30).toISOString();
    const views30 = get<{ n: number }>(`SELECT COUNT(*) n FROM pageviews WHERE path = ? AND viewed_at >= ?`, p.path, since30)!.n;
    const landings30 = get<{ n: number }>(`SELECT COUNT(*) n FROM web_sessions WHERE landing_path = ? AND started_at >= ?`, p.path, since30)!.n;
    const inquiries = all<any>(`SELECT f.*, c.name AS customer FROM form_submissions f LEFT JOIN customers c ON c.id = f.customer_id WHERE f.path = ? ORDER BY submitted_at DESC LIMIT 5`, p.path);
    const queries = all<any>(`SELECT * FROM search_queries WHERE page_path = ? AND source IN ('google','bing') ORDER BY impressions DESC`, p.path);
    const product = p.product_id ? get<any>(`SELECT * FROM products WHERE id = ?`, p.product_id) : null;
    const activity = activityFor('cms_page', id, 20);
    const canEdit = can(user, 'cms', 'edit');

    return c.html(
      <Layout
        title={p.title}
        user={user}
        active="cms"
        flash={c.get('flash')}
        subtitle={<><span class="mono">{p.path}</span> · <Badge tone={TYPE_TONE[p.type] ?? 'neutral'}>{titleCase(p.type)}</Badge> <Status s={p.status} /> · last changed {fmtDateTime(p.updated_at)} by {p.editor ?? '—'}</>}
        actions={<a class="btn" href="/cms">← All pages</a>}
      >
        {drafts.some((d) => d.status === 'pending_review' || d.status === 'approved') ? (
          <div class="callout warn">
            <strong>This page has changes waiting</strong>
            {drafts.filter((d) => d.status === 'pending_review' || d.status === 'approved').map((d) => (
              <div><a href={`/cms/drafts/${d.id}`}>{d.title}</a> — <Status s={d.status} /> {d.created_by_ai ? <Badge tone="ai">AI draft</Badge> : null}</div>
            ))}
          </div>
        ) : null}
        <div class="split">
          <div>
            <Card title="Live page content" sub="Rendered preview of what customers see.">
              <Markdown src={p.body ?? ''} />
            </Card>
            {canEdit ? (
              <Card title="Propose a change" sub="Your edit becomes a draft. A reviewer approves it before it can be published.">
                <form method="post" action={`/cms/pages/${id}/edit`} class="stack-form">
                  <label class="field">Draft title <span class="hint">What does this change do?</span><input type="text" name="title" required placeholder="e.g. Add holiday hours to store page" /></label>
                  <label class="field">Page title<input type="text" name="page_title" value={p.title} /></label>
                  <label class="field">Body <span class="hint">Markdown: “## ” headings, “- ” lists, **bold**, | tables |</span><textarea name="body" class="tall">{p.body ?? ''}</textarea></label>
                  <label class="field">Why <span class="hint">Evidence for the reviewer (customer questions, search data, policy change)</span><textarea name="rationale" /></label>
                  <div><button class="btn primary">Send for review</button></div>
                </form>
              </Card>
            ) : null}
          </div>
          <div>
            <Card title="Search snippet">
              {canEdit ? (
                <form method="post" action={`/cms/pages/${id}/meta`} class="stack-form">
                  <label class="field">Meta description <span class="hint">{(p.meta_description ?? '').length}/160 characters — saved directly (logged)</span>
                    <textarea name="meta_description" maxlength={200} placeholder="Answer the main question for this page in one sentence">{p.meta_description ?? ''}</textarea>
                  </label>
                  <div><button class="btn small">Save description</button></div>
                </form>
              ) : <p>{p.meta_description ?? <Badge tone="warn">No meta description</Badge>}</p>}
              {!p.meta_description ? <div class="callout warn small" style="margin-top:8px">Without a description, search engines write their own snippet.</div> : null}
            </Card>

            <Card title="How this page performs" sub="Page views and landings: last 30 days (GA4, imported daily). Search: Search Console period.">
              <div class="grid-2" style="gap:8px">
                <Kpi label="Page views" value={views30} />
                <Kpi label="Landed here first" value={landings30} />
              </div>
              {queries.length ? (
                <table class="table compact" style="margin-top:10px">
                  <thead><tr><th>Search query</th><th class="num">Impr.</th><th class="num">CTR</th><th class="num">Pos</th></tr></thead>
                  <tbody>{queries.map((q) => <tr><td>{q.query}</td><td class="num">{q.impressions.toLocaleString()}</td><td class="num">{q.impressions ? ((q.clicks / q.impressions) * 100).toFixed(1) : '0'}%</td><td class="num">{q.position.toFixed(1)}</td></tr>)}</tbody>
                </table>
              ) : <p class="small muted" style="margin-top:8px">No search impressions recorded for this page.</p>}
              {inquiries.length ? (
                <>
                  <div class="section-title">Inquiries submitted from this page</div>
                  <ul class="list">
                    {inquiries.map((f) => <li class="small"><When d={f.submitted_at} /> · {f.customer_id ? <a href={`/customers/${f.customer_id}`}>{f.customer}</a> : f.name}: “{truncate(f.message, 90)}”</li>)}
                  </ul>
                </>
              ) : null}
              {product ? <p class="small" style="margin-top:8px">Product: <strong>{product.name}</strong> — <a href="/inventory">stock & SKUs</a></p> : null}
            </Card>

            <Card title={`Images (${images.length})`}>
              {images.length ? (
                <ul class="list">
                  {images.map((i) => (
                    <li>
                      <div class="mono small">{i.file}</div>
                      {canEdit ? (
                        <form method="post" action={`/cms/images/${i.id}/alt`} class="row" style="flex-wrap:nowrap;margin-top:4px">
                          <input type="text" name="alt" value={i.alt ?? ''} placeholder={i.caption ? `e.g. ${i.caption}` : 'Describe the image'} />
                          <button class="btn small">Save</button>
                        </form>
                      ) : <div class="small">{i.alt ?? <Badge tone="warn">No alt text</Badge>}</div>}
                      {!i.alt ? <div class="small" style="color:var(--warn)">Missing description</div> : null}
                    </li>
                  ))}
                </ul>
              ) : <Empty>No images.</Empty>}
            </Card>

            <Card title="Change history">
              {drafts.filter((d) => !['pending_review', 'approved'].includes(d.status)).length || activity.length ? (
                <ul class="timeline">
                  {drafts.filter((d) => !['pending_review', 'approved'].includes(d.status)).map((d) => (
                    <li class={d.created_by_ai ? 'ai' : ''}><a href={`/cms/drafts/${d.id}`}>{d.title}</a> <Status s={d.status} /><div class="when">{fmtDateTime(d.published_at ?? d.reviewed_at ?? d.created_at)}</div></li>
                  ))}
                  {activity.map((a) => <li><span>{a.detail ?? a.action}</span><div class="when">{fmtDateTime(a.at)} · {a.user_name ?? 'System'}</div></li>)}
                </ul>
              ) : <Empty>No recorded changes.</Empty>}
            </Card>

            <Card>
              <NewTaskForm entityType="cms_page" entityId={id} returnTo={`/cms/pages/${id}`} title={`Update ${p.path}: `} doneCriteria="Change drafted in CMS and sent for review; draft link pasted in the result." />
            </Card>
          </div>
        </div>
      </Layout>,
    );
  });

  app.post('/cms/pages/:id/edit', async (c) => {
    const user = c.get('user');
    const id = Number(c.req.param('id'));
    const f = await formData(c);
    let draftId = 0;
    const res = await act(c, () => {
      if (!can(user, 'cms', 'edit')) throw new Error('You can’t edit website pages.');
      const p = get<any>(`SELECT * FROM cms_pages WHERE id = ?`, id);
      if (!p) throw new Error('Page not found');
      if ((f.body ?? '') === (p.body ?? '') && (f.page_title ?? p.title) === p.title) throw new Error('Nothing changed — edit the body or title first.');
      draftId = insert('cms_drafts', {
        page_id: id, kind: 'edit', new_title: f.page_title && f.page_title !== p.title ? f.page_title : null, title: f.title || `Edit ${p.path}`, rationale: f.rationale || null,
        before_body: p.body, proposed_body: f.body ?? '', status: 'pending_review', created_by: user.id, created_by_ai: 0, created_at: nowIso(),
      });
      logActivity({ userId: user.id, entityType: 'cms_page', entityId: id, action: 'draft_created', detail: `Draft for review: ${f.title || 'page edit'}` });
      return 'Draft created and sent for review.';
    });
    return draftId ? c.redirect(`/cms/drafts/${draftId}`, 303) : res;
  });

  app.post('/cms/pages/:id/meta', async (c) => {
    const user = c.get('user');
    const id = Number(c.req.param('id'));
    return act(c, async () => {
      if (!can(user, 'cms', 'edit')) throw new Error('You can’t edit website pages.');
      const f = await formData(c);
      const meta = (f.meta_description ?? '').trim();
      update('cms_pages', id, { meta_description: meta || null, updated_at: nowIso(), updated_by: user.id });
      logActivity({ userId: user.id, entityType: 'cms_page', entityId: id, action: 'meta_updated', detail: meta ? `Meta description set (${meta.length} chars)` : 'Meta description cleared' });
      return 'Meta description saved.';
    });
  });

  app.post('/cms/images/:id/alt', async (c) => {
    const user = c.get('user');
    const id = Number(c.req.param('id'));
    return act(c, async () => {
      if (!can(user, 'cms', 'edit')) throw new Error('You can’t edit website images.');
      const f = await formData(c);
      const img = get<any>(`SELECT * FROM cms_images WHERE id = ?`, id);
      if (!img) throw new Error('Image not found');
      const alt = (f.alt ?? '').trim();
      update('cms_images', id, { alt: alt || null });
      logActivity({ userId: user.id, entityType: 'cms_page', entityId: img.page_id, action: 'alt_updated', detail: `Alt text for ${img.file}: ${alt || '(cleared)'}` });
      return alt ? `Description saved for ${img.file}.` : `Description cleared for ${img.file}.`;
    });
  });

  // ── new page draft
  app.get('/cms/new', (c) => {
    const user = c.get('user');
    if (!allowed(c, 'cms', 'edit')) return c.html(<Forbidden user={user} module="cms" />, 403);
    return c.html(
      <Layout title="New page draft" user={user} active="cms" flash={c.get('flash')} subtitle="New pages start as drafts and go live only after review." actions={<a class="btn" href="/cms">← Back</a>}>
        <Card>
          <form method="post" action="/cms/new" class="stack-form">
            <div class="form-grid">
              <label class="field">Path<input type="text" name="path" required placeholder="/blog/my-new-article" /></label>
              <label class="field">Page title<input type="text" name="page_title" required /></label>
              <label class="field">Type
                <select name="type"><option value="blog">Blog</option><option value="faq">FAQ</option><option value="page">Page</option><option value="product">Product</option></select>
              </label>
            </div>
            <label class="field">Body<textarea name="body" class="tall" required placeholder={'## The short answer\n…'} /></label>
            <label class="field">Why <span class="hint">What customer need does this page answer?</span><textarea name="rationale" /></label>
            <div><button class="btn primary">Send for review</button></div>
          </form>
        </Card>
      </Layout>,
    );
  });

  app.post('/cms/new', async (c) => {
    const user = c.get('user');
    const f = await formData(c);
    let draftId = 0;
    const res = await act(c, () => {
      if (!can(user, 'cms', 'edit')) throw new Error('You can’t create website pages.');
      const path = '/' + (f.path ?? '').trim().replace(/^\/+/, '');
      if (path === '/' || !/^\/[a-z0-9\-/]+$/.test(path)) throw new Error('Path must look like /blog/my-article (lowercase letters, numbers, dashes).');
      if (get(`SELECT id FROM cms_pages WHERE path = ?`, path)) throw new Error(`A page already exists at ${path}.`);
      draftId = insert('cms_drafts', {
        page_id: null, kind: 'new_page', new_path: path, new_title: f.page_title, new_type: f.type || 'page', title: `New page: ${f.page_title}`, rationale: f.rationale || null,
        before_body: null, proposed_body: f.body ?? '', status: 'pending_review', created_by: user.id, created_by_ai: 0, created_at: nowIso(),
      });
      logActivity({ userId: user.id, entityType: 'cms_draft', entityId: draftId, action: 'draft_created', detail: `New page draft ${path}` });
      return 'New page draft sent for review.';
    }, '/cms?tab=drafts');
    return draftId ? c.redirect(`/cms/drafts/${draftId}`, 303) : res;
  });

  // ── draft detail & review
  app.get('/cms/drafts/:id', (c) => {
    const user = c.get('user');
    if (!allowed(c, 'cms')) return c.html(<Forbidden user={user} module="cms" />, 403);
    const id = Number(c.req.param('id'));
    const d = draftsQuery('WHERE d.id = ?', id)[0];
    if (!d) return c.notFound();
    const page = d.page_id ? get<any>(`SELECT * FROM cms_pages WHERE id = ?`, d.page_id) : null;
    const current = page?.body ?? '';
    const before = d.kind === 'edit' ? (d.status === 'published' ? d.before_body ?? '' : current) : '';
    const changedSince = d.kind === 'edit' && d.status !== 'published' && d.before_body !== null && d.before_body !== current;
    const opp = d.content_opportunity_id ? get<any>(`SELECT * FROM content_opportunities WHERE id = ?`, d.content_opportunity_id) : null;
    const review = canReview(user, d);
    const open = d.status === 'pending_review' || d.status === 'approved';

    return c.html(
      <Layout
        title={d.title}
        user={user}
        active="cms"
        flash={c.get('flash')}
        subtitle={<>
          <Status s={d.status} /> {d.created_by_ai ? <Badge tone="ai">AI draft</Badge> : null} · {d.kind === 'new_page' ? <>new page <span class="mono">{d.new_path}</span></> : <>edit of {page ? <a href={`/cms/pages/${page.id}`} class="mono">{page.path}</a> : 'a page'}</>} · created {fmtDateTime(d.created_at)}{d.creator ? ` by ${d.creator}` : ''}
        </>}
        actions={<a class="btn" href="/cms?tab=drafts">← Review queue</a>}
      >
        {changedSince ? <div class="callout warn"><strong>The live page changed after this draft was written</strong>The diff below compares the draft with the page as it is now — check nothing newer gets overwritten.</div> : null}

        <div class="split">
          <div>
            <Card title="What changes" sub={d.kind === 'new_page' ? 'Entire page is new.' : 'Green lines are added, red lines removed (compared with the live page).'}>
              <Diff before={before} after={d.proposed_body} />
            </Card>
            <div class={d.kind === 'edit' ? 'split-even' : ''}>
              {d.kind === 'edit' ? (
                <Card title={d.status === 'published' ? 'Before' : 'Live now'}><Markdown src={before} /></Card>
              ) : null}
              <Card title={d.status === 'published' ? 'After (published)' : 'After this draft'} sub={d.new_title ? `Title: ${d.new_title}` : undefined}><Markdown src={d.proposed_body} /></Card>
            </div>
          </div>
          <div>
            <Card title="Why this change" class={d.created_by_ai ? 'ai' : ''}>
              <p>{d.rationale ?? <span class="muted">No rationale given.</span>}</p>
              {opp ? (
                <div class="callout ai small">
                  <strong>From Search & AI</strong>
                  <a href={`/ai/search/opportunities/${opp.id}`}>{opp.title}</a> — <Status s={opp.status} />
                  {opp.status === 'published' ? <div>Publishing froze the “before” numbers; results show on the opportunity page.</div> : <div>Publishing will start measuring whether these questions drop.</div>}
                </div>
              ) : null}
              {d.created_by_ai ? <p class="small muted">AI drafts use only facts already in HQ (product contents, prices, handbook). Check numbers and wording before approving.</p> : null}
            </Card>

            <Card title="Review">
              {d.reviewer ? <p class="small">Reviewed by <strong>{d.reviewer}</strong> {d.reviewed_at ? fmtDateTime(d.reviewed_at) : ''}{d.review_note ? <>: “{d.review_note}”</> : null}</p> : null}
              {d.published_at ? <p class="small">Published {fmtDateTime(d.published_at)}</p> : null}
              {open ? (
                review.ok ? (
                  <div class="stack">
                    {d.status === 'pending_review' ? (
                      <form method="post" action={`/cms/drafts/${id}/approve`} class="stack-form">
                        <label class="field">Review note <span class="hint">optional</span><input type="text" name="note" placeholder="e.g. Checked against box label" /></label>
                        <div class="row"><button class="btn primary">Approve</button></div>
                      </form>
                    ) : null}
                    <form method="post" action={`/cms/drafts/${id}/publish`}>
                      <button class="btn ai">{d.status === 'approved' ? 'Publish now' : 'Approve & publish now'}</button>
                    </form>
                    <form method="post" action={`/cms/drafts/${id}/reject`} class="stack-form">
                      <label class="field">Reject with a note<input type="text" name="note" required placeholder="What needs to change?" /></label>
                      <div><button class="btn danger small">Reject</button></div>
                    </form>
                  </div>
                ) : <div class="callout info small">{review.why}</div>
              ) : null}
            </Card>
          </div>
        </div>
      </Layout>,
    );
  });

  const reviewAction = (path: string, fn: (user: User, d: DraftRow, note: string) => string) =>
    app.post(path, async (c) => {
      const user = c.get('user');
      const id = Number(c.req.param('id'));
      const f = await formData(c);
      return act(c, () => {
        const d = draftsQuery('WHERE d.id = ?', id)[0];
        if (!d) throw new Error('Draft not found');
        const r = canReview(user, d);
        if (!r.ok) throw new Error(r.why);
        return fn(user, d, (f.note ?? '').trim());
      }, `/cms/drafts/${id}`);
    });

  reviewAction('/cms/drafts/:id/approve', (user, d, note) => {
    if (d.status !== 'pending_review') throw new Error('Only drafts waiting for review can be approved.');
    update('cms_drafts', d.id, { status: 'approved', reviewed_by: user.id, reviewed_at: nowIso(), review_note: note || null });
    logActivity({ userId: user.id, entityType: 'cms_draft', entityId: d.id, action: 'draft_approved', detail: `Approved: ${d.title}` });
    return 'Draft approved. Publish it when you’re ready.';
  });

  reviewAction('/cms/drafts/:id/reject', (user, d, note) => {
    if (!['pending_review', 'approved'].includes(d.status)) throw new Error('This draft is already closed.');
    if (!note) throw new Error('Say what needs to change so the author can fix it.');
    update('cms_drafts', d.id, { status: 'rejected', reviewed_by: user.id, reviewed_at: nowIso(), review_note: note });
    if (d.content_opportunity_id) update('content_opportunities', d.content_opportunity_id, { status: 'new', draft_id: null });
    logActivity({ userId: user.id, entityType: 'cms_draft', entityId: d.id, action: 'draft_rejected', detail: `Rejected: ${d.title} — ${note}` });
    return 'Draft rejected.';
  });

  reviewAction('/cms/drafts/:id/publish', (user, d) => {
    if (!['pending_review', 'approved'].includes(d.status)) throw new Error('This draft is already closed.');
    return tx(() => {
      let pageId = d.page_id;
      let liveBefore: string | null = null;
      if (d.kind === 'new_page') {
        if (!d.new_path) throw new Error('Draft has no path.');
        if (get(`SELECT id FROM cms_pages WHERE path = ?`, d.new_path)) throw new Error(`A page already exists at ${d.new_path}.`);
        pageId = insert('cms_pages', { path: d.new_path, title: d.new_title ?? d.title, type: d.new_type ?? 'page', body: d.proposed_body, status: 'published', updated_at: nowIso(), updated_by: user.id });
      } else {
        if (!pageId) throw new Error('Draft is not linked to a page.');
        liveBefore = get<any>(`SELECT body FROM cms_pages WHERE id = ?`, pageId)?.body ?? null;
        const patch: Record<string, unknown> = { body: d.proposed_body, updated_at: nowIso(), updated_by: user.id };
        if (d.new_title) patch.title = d.new_title;
        update('cms_pages', pageId, patch);
      }
      update('cms_drafts', d.id, {
        status: 'published', published_at: nowIso(), page_id: pageId,
        reviewed_by: d.reviewed_by ?? user.id, reviewed_at: d.reviewed_at ?? nowIso(),
        before_body: d.kind === 'edit' ? liveBefore : null, // the real "before": the page as it was at publish time
      });
      if (d.content_opportunity_id) markPublished(d.content_opportunity_id);
      logActivity({ userId: user.id, entityType: 'cms_page', entityId: pageId!, action: 'published', detail: `Published: ${d.title}` });
      return d.content_opportunity_id ? 'Published. Search & AI is now measuring whether the related customer questions drop.' : 'Published — the page is live.';
    });
  });
}

