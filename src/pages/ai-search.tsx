/** @jsxImportSource hono/jsx */
// Search & AI — the content loop: real customer questions (sales inbox) + page traffic + search demand
// → decide the right fix (move existing info, add an FAQ, or write a comparison) → AI draft for review
// in the CMS → publish → measure whether the same questions drop and inquiries/orders move.
import type { FC } from 'hono/jsx';
import type { App } from '../http.ts';
import { allowed, act, formData } from '../http.ts';
import { Layout, Forbidden } from '../ui/layout.tsx';
import { Card, Kpi, Badge, Status, Empty, When, Markdown } from '../ui/components.tsx';
import { NewTaskForm } from '../ui/taskform.tsx';
import { all, get, update } from '../db/db.ts';
import { fmtDate, fmtDateTime, nowIso } from '../lib/time.ts';
import { parseJson, truncate } from '../lib/format.ts';
import { logActivity } from '../lib/activity.ts';
import { can } from '../lib/auth.ts';
import { TOPICS, topicStats, refreshOpportunities, createDraft, measure, type Topic } from '../ai/content.ts';
import { llmEnabled } from '../ai/llm.ts';

const REC_LABEL: Record<string, string> = { placement_fix: 'Move existing info', faq: 'Add an FAQ / section', comparison: 'Comparison article', new_page: 'New page' };
const REC_TONE: Record<string, 'warn' | 'info' | 'ai' | 'neutral'> = { placement_fix: 'warn', faq: 'info', comparison: 'ai', new_page: 'neutral' };
const AI_PROMPT: Record<string, RegExp> = { fmc_batteries: /batteries.*fly more/i, fmc_vs_plus: /combo plus/i, agras_financing: /agras/i, pickup_today: /buy .*toronto/i, training: /certificate/i };

const EVIDENCE_LABEL: Record<string, string> = {
  questions30: 'Customer questions, last 30 days', questionsPrev30: 'Customer questions, 30 days before', pageViews30: 'Page views, last 30 days', searchImpr: 'Search impressions (this topic)',
  searchClicks: 'Search clicks (this topic)', siteZeroResults: 'Site searches with no results', aiMentioned: 'AI answers mentioning us', aiChecks: 'AI answers checked', answerOnPage: 'Page check', score: 'Priority score',
};

const RecBadge: FC<{ r: string }> = ({ r }) => <Badge tone={REC_TONE[r] ?? 'neutral'}>{REC_LABEL[r] ?? r}</Badge>;

const Trend: FC<{ now: number; prev: number }> = ({ now, prev }) => {
  if (!prev && !now) return <span class="muted">—</span>;
  const diff = now - prev;
  return <span class="small" style={`color:var(--${diff > 0 ? 'bad' : diff < 0 ? 'ok' : 'muted'})`}>{diff > 0 ? `▲ ${diff}` : diff < 0 ? `▼ ${-diff}` : '='} vs prev 30d</span>;
};

function aiRowsFor(t: Topic) {
  const re = AI_PROMPT[t.key];
  if (!re) return [];
  return all<any>(`SELECT * FROM ai_visibility ORDER BY prompt, engine`).filter((r) => re.test(r.prompt));
}

export function register(app: App) {
  app.get('/ai/search', (c) => {
    const user = c.get('user');
    if (!allowed(c, 'search_ai')) return c.html(<Forbidden user={user} module="search_ai" />, 403);
    const opps = all<any>(
      `SELECT o.*, d.status AS draft_status FROM content_opportunities o LEFT JOIN cms_drafts d ON d.id = o.draft_id
       ORDER BY CASE o.status WHEN 'new' THEN 0 WHEN 'drafted' THEN 1 WHEN 'published' THEN 2 ELSE 3 END, o.created_at DESC`,
    ).map((o) => ({ ...o, ev: parseJson<any>(o.evidence, {}) }));
    const rank: Record<string, number> = { new: 0, drafted: 1, published: 2, dismissed: 3 };
    opps.sort((a, b) => (rank[a.status] ?? 9) - (rank[b.status] ?? 9) || (b.ev.score ?? 0) - (a.ev.score ?? 0));
    const stats = TOPICS.map((t) => ({ t, s: topicStats(t), opp: opps.find((o) => o.topic_key === t.key) }));
    const siteSearch = all<any>(`SELECT * FROM search_queries WHERE source = 'site_search' ORDER BY (results = 0) DESC, impressions DESC`);
    const ai = all<any>(`SELECT * FROM ai_visibility ORDER BY prompt, engine`);
    const prompts = [...new Set(ai.map((r) => r.prompt))];
    const engines = [...new Set(ai.map((r) => r.engine))];
    const mentioned = ai.filter((r) => r.mentioned).length;
    const zero = siteSearch.filter((s) => s.results === 0);
    const canEdit = can(user, 'search_ai', 'edit');
    const lastCheck = ai[0]?.checked_at;

    return c.html(
      <Layout
        title="Search & AI"
        user={user}
        active="search_ai"
        flash={c.get('flash')}
        subtitle="Turns the questions customers actually email us into website fixes. HQ looks at the inbox, page traffic, search demand and AI answers, decides what kind of change would help, drafts it for review — and afterwards checks whether those questions dropped."
        actions={canEdit ? <form method="post" action="/ai/search/refresh" class="inline"><button class="btn ai">Refresh analysis</button></form> : null}
      >
        <div class="kpis">
          <Kpi label="Fixes to decide" value={opps.filter((o) => o.status === 'new').length} tone="warn" hint="Opportunities with no draft yet" />
          <Kpi label="Drafts in review" value={opps.filter((o) => o.status === 'drafted').length} tone="info" href="/cms?tab=drafts" />
          <Kpi label="Published & measuring" value={opps.filter((o) => o.status === 'published').length} tone="ok" />
          <Kpi label="Customer questions tracked" value={stats.reduce((s, x) => s + x.s.questions30, 0)} hint="Emails & forms on these topics, last 30 days" />
          <Kpi label="Site searches with no results" value={zero.reduce((s, q) => s + q.impressions, 0)} tone={zero.length ? 'bad' : 'ok'} hint={`${zero.length} search terms`} />
          <Kpi label="AI answers that mention us" value={`${mentioned}/${ai.length}`} tone={mentioned < ai.length / 2 ? 'warn' : 'ok'} hint={lastCheck ? `Checked ${fmtDate(lastCheck)}` : undefined} />
        </div>

        <div class="callout ai">
          <strong>How a fix is chosen</strong>
          Not every question deserves a blog post. If the answer is already on the page but buried, HQ suggests <em>moving</em> it (e.g. box contents next to the price). If people are choosing between two kits, it suggests a <em>comparison</em>. If the information is missing, an <em>FAQ section</em>. Drafts {llmEnabled() ? 'are written with Claude from' : 'are built from'} facts already in HQ and always go to Website CMS for a person to review and publish.
        </div>

        <Card title="Opportunities" class="flush" sub="Ranked by evidence: customer questions weigh most, then zero-result site searches and search impressions.">
          {opps.length ? (
            <div class="table-wrap">
              <table class="table">
                <thead><tr><th>Fix</th><th>Type</th><th class="num">Score</th><th class="num">Questions (30d)</th><th class="num">Page views</th><th class="num">Search impr.</th><th>Status</th></tr></thead>
                <tbody>
                  {opps.map((o) => (
                    <tr class={o.status === 'new' ? 'row-warn' : ''}>
                      <td><a href={`/ai/search/opportunities/${o.id}`}><strong>{o.title}</strong></a><span class="sub mono">{o.page_path}</span></td>
                      <td><RecBadge r={o.recommendation} /></td>
                      <td class="num">{o.ev.score ?? '—'}</td>
                      <td class="num">{o.ev.questions30 ?? '—'}{o.ev.questionsPrev30 !== undefined ? <span class="sub">prev {o.ev.questionsPrev30}</span> : null}</td>
                      <td class="num">{o.ev.pageViews30 ?? '—'}</td>
                      <td class="num">{o.ev.searchImpr !== undefined ? o.ev.searchImpr.toLocaleString() : '—'}</td>
                      <td class="nowrap">
                        <Status s={o.status} />
                        {o.status === 'drafted' && o.draft_id ? <span class="sub"><a href={`/cms/drafts/${o.draft_id}`}>Draft {o.draft_status === 'pending_review' ? 'in review' : o.draft_status}</a></span> : null}
                        {o.status === 'published' ? <span class="sub">since {fmtDate(o.published_at)}</span> : null}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : <Empty>No opportunities yet — run “Refresh analysis”.</Empty>}
        </Card>

        <Card title="What customers are asking" class="flush" sub="Questions in the sales inbox, grouped by topic. Counts are real emails and web forms, each linked on the opportunity page.">
          <div class="table-wrap">
            <table class="table">
              <thead><tr><th>Topic</th><th class="num">Questions (30d)</th><th>Trend</th><th>Page</th><th>Is the answer on the page?</th><th></th></tr></thead>
              <tbody>
                {stats.map(({ t, s, opp }) => (
                  <tr>
                    <td><strong>{t.label}</strong></td>
                    <td class="num">{s.questions30}</td>
                    <td class="nowrap"><Trend now={s.questions30} prev={s.questionsPrev30} /></td>
                    <td class="small mono">{s.page ? <a href={`/cms/pages/${s.page.id}`}>{t.page}</a> : t.page}</td>
                    <td class="small">{s.answerOnPage.note}</td>
                    <td class="nowrap">{opp ? <a href={`/ai/search/opportunities/${opp.id}`}>Opportunity →</a> : <span class="muted small">No action needed</span>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>

        <div class="split-even">
          <Card title="What people search for on our site" class="flush" sub="Site search, last 30 days. Zero results = we have no page for it.">
            <div class="table-wrap">
              <table class="table compact">
                <thead><tr><th>Search term</th><th class="num">Searches</th><th class="num">Clicked a result</th><th class="num">Results</th></tr></thead>
                <tbody>
                  {siteSearch.map((q) => (
                    <tr class={q.results === 0 ? 'row-bad' : ''}>
                      <td>{q.query}</td>
                      <td class="num">{q.impressions}</td>
                      <td class="num">{q.clicks}{q.impressions ? <span class="sub">{Math.round((q.clicks / q.impressions) * 100)}%</span> : null}</td>
                      <td class="num">{q.results === 0 ? <Badge tone="bad">No results</Badge> : q.results}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Card>

          <Card title="Do AI assistants mention us?" class="flush" sub={lastCheck ? `Weekly check of common customer questions · last run ${fmtDateTime(lastCheck)}` : 'Weekly check of common customer questions'}>
            <div class="table-wrap">
              <table class="table compact">
                <thead><tr><th>Question asked</th>{engines.map((e) => <th class="nowrap">{e}</th>)}</tr></thead>
                <tbody>
                  {prompts.map((p) => {
                    const rows = ai.filter((r) => r.prompt === p);
                    const comp = [...new Set(rows.map((r) => r.competitors).filter(Boolean))].join('; ');
                    return (
                      <tr>
                        <td>{p}{comp ? <span class="sub">Cited instead: {comp}</span> : null}</td>
                        {engines.map((e) => {
                          const r = rows.find((x) => x.engine === e);
                          return <td>{!r ? <span class="muted">—</span> : r.mentioned ? <><Badge tone="ok">Yes</Badge>{r.cited_url ? <span class="sub mono">{r.cited_url}</span> : null}</> : <Badge tone="bad">No</Badge>}</td>;
                        })}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </Card>
        </div>
      </Layout>,
    );
  });

  app.post('/ai/search/refresh', async (c) => {
    const user = c.get('user');
    return act(c, () => {
      if (!can(user, 'search_ai', 'edit')) throw new Error('You can’t run the analysis.');
      const r = refreshOpportunities();
      return `Analysis refreshed: ${r.created} new opportunit${r.created === 1 ? 'y' : 'ies'}, ${r.updated} updated with the latest numbers.`;
    }, '/ai/search');
  });

  app.get('/ai/search/opportunities/:id', (c) => {
    const user = c.get('user');
    if (!allowed(c, 'search_ai')) return c.html(<Forbidden user={user} module="search_ai" />, 403);
    const id = Number(c.req.param('id'));
    const o = get<any>(`SELECT * FROM content_opportunities WHERE id = ?`, id);
    if (!o) return c.notFound();
    const t = TOPICS.find((x) => x.key === o.topic_key);
    if (!t) return c.notFound();
    const s = topicStats(t);
    const draft = o.draft_id ? get<any>(`SELECT d.*, r.name AS reviewer FROM cms_drafts d LEFT JOIN users r ON r.id = d.reviewed_by WHERE d.id = ?`, o.draft_id) : null;
    const m = o.status === 'published' ? measure(id) : null;
    const baseline = parseJson<any>(o.baseline, null);
    const site = all<any>(`SELECT * FROM search_queries WHERE source = 'site_search' ORDER BY impressions DESC`).filter((q) => t.query.test(q.query));
    // search engine queries on this topic anywhere on the site (topicStats only counts the target page)
    const webQueries = all<any>(`SELECT * FROM search_queries WHERE source IN ('google','bing') ORDER BY impressions DESC`).filter((q) => t.query.test(q.query));
    const pageIdByPath = new Map(all<{ path: string; id: number }>(`SELECT path, id FROM cms_pages`).map((r) => [r.path, r.id]));
    const ai = aiRowsFor(t);
    const canEdit = can(user, 'search_ai', 'edit');
    const ctrPct = s.searchImpr ? ((s.searchClicks / s.searchImpr) * 100).toFixed(1) : '0';

    return c.html(
      <Layout
        title={o.title}
        user={user}
        active="search_ai"
        flash={c.get('flash')}
        subtitle={<><RecBadge r={o.recommendation} /> <Status s={o.status} /> · topic: {t.label} · page {s.page ? <a href={`/cms/pages/${s.page.id}`} class="mono">{t.page}</a> : <span class="mono">{t.page}</span>}</>}
        actions={<a class="btn" href="/ai/search">← Search & AI</a>}
      >
        {m ? (
          <Card title="Did it work?" class="ai" sub={`Published ${fmtDateTime(o.published_at)} · comparing the ${m.days} days before with the ${m.days} days after`}>
            <div class="callout ai"><strong>{m.verdict}</strong>Counts only questions on this topic in the sales inbox; inquiries are website forms on {t.page}; orders contain the related kits.</div>
            <div class="table-wrap">
              <table class="table">
                <thead><tr><th></th><th class="num">Before</th><th class="num">After</th><th class="num">Change</th></tr></thead>
                <tbody>
                  <tr><td>Customer questions on this topic</td><td class="num">{m.questionsBefore}</td><td class="num">{m.questionsAfter}</td><td class="num" style={`color:var(--${m.questionsAfter < m.questionsBefore ? 'ok' : m.questionsAfter > m.questionsBefore ? 'bad' : 'muted'})`}>{m.questionsAfter - m.questionsBefore >= 0 ? '+' : ''}{m.questionsAfter - m.questionsBefore}</td></tr>
                  <tr><td>…per week</td><td class="num">{m.perWeekBefore}</td><td class="num">{m.perWeekAfter}</td><td class="num muted">—</td></tr>
                  <tr><td>Website inquiries from the page</td><td class="num">{m.inquiriesBefore}</td><td class="num">{m.inquiriesAfter}</td><td class="num">{m.inquiriesAfter - m.inquiriesBefore >= 0 ? '+' : ''}{m.inquiriesAfter - m.inquiriesBefore}</td></tr>
                  <tr><td>Orders with the related kits</td><td class="num">{m.ordersBefore}</td><td class="num">{m.ordersAfter}</td><td class="num">{m.ordersAfter - m.ordersBefore >= 0 ? '+' : ''}{m.ordersAfter - m.ordersBefore}</td></tr>
                </tbody>
              </table>
            </div>
            {baseline ? <p class="small muted" style="margin-top:8px">Baseline frozen at publish: {baseline.questions_before} questions in the {baseline.window_days} days before.</p> : null}
            <p class="small muted">Orders move for many reasons (season, stock, price) — treat them as a signal, not proof. The question count is the direct measure.</p>
          </Card>
        ) : null}

        <div class="split">
          <div>
            <Card title="Why HQ suggests this" class="ai">
              <p>{o.rationale}</p>
              <div class="callout small"><strong>What the page shows today</strong>{s.answerOnPage.note}</div>
            </Card>

            <div class="kpis">
              <Kpi label="Customer questions (30d)" value={s.questions30} hint={<Trend now={s.questions30} prev={s.questionsPrev30} />} tone={s.questions30 ? 'warn' : 'neutral'} />
              <Kpi label="Page views (30d)" value={s.pageViews30} hint={`${s.pageInquiries30} website inquiries from the page`} />
              <Kpi label="Search impressions (this topic)" value={s.searchImpr.toLocaleString()} hint={`${ctrPct}% click-through`} />
              <Kpi label="Site searches, no result" value={s.siteZeroResults} tone={s.siteZeroResults ? 'bad' : 'neutral'} hint={`of ${s.siteSearches} searches`} />
              <Kpi label="AI answers mention us" value={s.aiChecks ? `${s.aiMentioned}/${s.aiChecks}` : '—'} tone={s.aiChecks && !s.aiMentioned ? 'warn' : 'neutral'} />
            </div>

            <Card title="What customers actually wrote" sub="Most recent questions on this topic in the sales inbox (last 30 days).">
              {s.examples.length ? (
                <ul class="list">
                  {s.examples.map((e) => (
                    <li>
                      <div>“{truncate(e.text, 220)}”</div>
                      <div class="item-meta"><span>{e.customer}</span><When d={e.at} /><a href={`/inbox/${e.conversationId}`}>Open conversation →</a></div>
                    </li>
                  ))}
                </ul>
              ) : <Empty>No questions on this topic in the last 30 days.</Empty>}
            </Card>

            <Card title="Search demand for this topic" class="flush" sub="Search engine queries on this topic, wherever they land, plus our own site search.">
              {webQueries.length ? (
                <table class="table compact">
                  <thead><tr><th>Query ({webQueries.some((q) => q.source === 'bing') ? 'Google/Bing' : 'Google'})</th><th>Lands on</th><th class="num">Impressions</th><th class="num">Clicks</th><th class="num">CTR</th><th class="num">Position</th></tr></thead>
                  <tbody>
                    {webQueries.map((q) => <tr><td>{q.query}{q.source === 'bing' ? <span class="sub">Bing</span> : null}</td><td class="small mono">{q.page_path ? pageIdByPath.get(q.page_path) ? <a href={`/cms/pages/${pageIdByPath.get(q.page_path)}`}>{q.page_path}</a> : q.page_path : <Badge tone="bad">No page</Badge>}</td><td class="num">{q.impressions.toLocaleString()}</td><td class="num">{q.clicks}</td><td class="num">{q.impressions ? ((q.clicks / q.impressions) * 100).toFixed(1) : 0}%</td><td class="num">{q.position.toFixed(1)}</td></tr>)}
                  </tbody>
                </table>
              ) : <Empty>No matching search queries.</Empty>}
              {site.length ? (
                <table class="table compact">
                  <thead><tr><th>Site search term</th><th class="num">Searches</th><th class="num">Results</th></tr></thead>
                  <tbody>{site.map((q) => <tr class={q.results === 0 ? 'row-bad' : ''}><td>{q.query}</td><td class="num">{q.impressions}</td><td class="num">{q.results === 0 ? <Badge tone="bad">None</Badge> : q.results}</td></tr>)}</tbody>
                </table>
              ) : null}
            </Card>

            {ai.length ? (
              <Card title="AI assistant answers" class="flush">
                <table class="table compact">
                  <thead><tr><th>Engine</th><th>Question</th><th>Mentions us?</th><th>Cited instead</th></tr></thead>
                  <tbody>{ai.map((r) => <tr><td class="nowrap">{r.engine}</td><td class="small">{r.prompt}{r.note ? <span class="sub">{r.note}</span> : null}</td><td>{r.mentioned ? <><Badge tone="ok">Yes</Badge>{r.cited_url ? <span class="sub mono">{r.cited_url}</span> : null}</> : <Badge tone="bad">No</Badge>}</td><td class="small">{r.competitors ?? '—'}</td></tr>)}</tbody>
                </table>
              </Card>
            ) : null}

            {s.page ? (
              <Card title="Current page">
                <details>
                  <summary>Show the live page content ({t.page})</summary>
                  <Markdown src={s.page.body} />
                </details>
              </Card>
            ) : null}
          </div>

          <div>
            <Card title="Next step">
              {o.status === 'new' ? (
                canEdit ? (
                  <form method="post" action={`/ai/search/opportunities/${id}/draft`} class="stack-form">
                    <p class="small">HQ will draft the change {llmEnabled() ? 'with Claude, ' : ''}using only facts on file (box contents, prices, approved handbook answers). It goes to <strong>Website CMS → Drafts</strong> for review; nothing is published automatically.</p>
                    <div><button class="btn ai">Create draft for review</button></div>
                  </form>
                ) : <p class="small muted">Marketing or a manager can create the draft.</p>
              ) : null}
              {draft ? (
                <div class="callout info">
                  <strong>Draft: <a href={`/cms/drafts/${draft.id}`}>{draft.title}</a></strong>
                  <Status s={draft.status} /> {draft.created_by_ai ? <Badge tone="ai">AI draft</Badge> : null} · created {fmtDate(draft.created_at)}{draft.reviewer ? ` · reviewed by ${draft.reviewer}` : ''}
                  {draft.status === 'pending_review' ? <div class="small">Waiting for a reviewer in Website CMS.</div> : null}
                </div>
              ) : null}
              {o.status === 'published' ? <p class="small">Published {fmtDateTime(o.published_at)} — results above update as new questions arrive.</p> : null}
              {o.status === 'dismissed' ? (
                <div>
                  <p class="small muted">Dismissed. The numbers keep updating; reopen if the questions keep coming.</p>
                  {canEdit ? <form method="post" action={`/ai/search/opportunities/${id}/reopen`}><button class="btn small">Reopen</button></form> : null}
                </div>
              ) : null}
              {canEdit && (o.status === 'new' || o.status === 'drafted') ? (
                <details style="margin-top:10px">
                  <summary>Not worth doing?</summary>
                  <form method="post" action={`/ai/search/opportunities/${id}/dismiss`} class="stack-form">
                    <label class="field">Why<input type="text" name="note" required placeholder="e.g. Product is being discontinued" /></label>
                    <div><button class="btn danger small">Dismiss</button></div>
                  </form>
                </details>
              ) : null}
            </Card>

            <Card title="Evidence snapshot" sub={`Stored ${fmtDate(o.created_at)}; refreshed with each analysis run.`}>
              <ul class="evidence">
                {Object.entries(parseJson<Record<string, unknown>>(o.evidence, {})).map(([k, v]) => <li><span class="muted">{EVIDENCE_LABEL[k] ?? k}:</span> {typeof v === 'object' ? JSON.stringify(v) : typeof v === 'number' ? v.toLocaleString() : String(v)}</li>)}
              </ul>
            </Card>

            <Card>
              <NewTaskForm entityType="content_opportunity" entityId={id} returnTo={`/ai/search/opportunities/${id}`} title={`Website fix: ${o.title}`} doneCriteria="Draft reviewed and published in Website CMS; note what changed on the page." label="Assign as a task" />
            </Card>
          </div>
        </div>
      </Layout>,
    );
  });

  app.post('/ai/search/opportunities/:id/draft', async (c) => {
    const user = c.get('user');
    const id = Number(c.req.param('id'));
    let draftId = 0;
    const res = await act(c, async () => {
      if (!can(user, 'search_ai', 'edit')) throw new Error('You can’t create drafts.');
      const o = get<any>(`SELECT * FROM content_opportunities WHERE id = ?`, id);
      if (!o) throw new Error('Opportunity not found');
      if (o.status !== 'new') throw new Error('A draft already exists for this opportunity.');
      const r = await createDraft(id, user);
      draftId = r.draftId;
      return `Draft created (${r.engine === 'claude' ? 'written with Claude' : 'built by the rules engine'}) and sent to Website CMS for review.`;
    }, `/ai/search/opportunities/${id}`);
    return draftId ? c.redirect(`/cms/drafts/${draftId}`, 303) : res;
  });

  app.post('/ai/search/opportunities/:id/dismiss', async (c) => {
    const user = c.get('user');
    const id = Number(c.req.param('id'));
    const f = await formData(c);
    return act(c, () => {
      if (!can(user, 'search_ai', 'edit')) throw new Error('You can’t dismiss opportunities.');
      const note = (f.note ?? '').trim();
      if (!note) throw new Error('Give a reason so the next person knows why.');
      const o = get<any>(`SELECT * FROM content_opportunities WHERE id = ?`, id);
      if (!o) throw new Error('Opportunity not found');
      update('content_opportunities', id, { status: 'dismissed', rationale: `${o.rationale ?? ''}\n\nDismissed ${fmtDate(nowIso())} by ${user.name}: ${note}`.trim() });
      logActivity({ userId: user.id, entityType: 'content_opportunity', entityId: id, action: 'dismissed', detail: `Dismissed: ${o.title} — ${note}` });
      return 'Dismissed.';
    }, `/ai/search/opportunities/${id}`);
  });

  app.post('/ai/search/opportunities/:id/reopen', async (c) => {
    const user = c.get('user');
    const id = Number(c.req.param('id'));
    return act(c, () => {
      if (!can(user, 'search_ai', 'edit')) throw new Error('You can’t reopen opportunities.');
      update('content_opportunities', id, { status: 'new', draft_id: null });
      logActivity({ userId: user.id, entityType: 'content_opportunity', entityId: id, action: 'reopened', detail: 'Reopened' });
      return 'Reopened.';
    }, `/ai/search/opportunities/${id}`);
  });
}
