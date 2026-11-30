/** @jsxImportSource hono/jsx */
// Website & SEO — what people search for, which pages get shown, and which pages need work.
// "Needs work" is rule-based and every flag says which rule fired and the numbers behind it.
import type { App } from '../http.ts';
import { allowed } from '../http.ts';
import { Layout, Forbidden } from '../ui/layout.tsx';
import { Card, Kpi, Badge, Empty, Bar, Tabs } from '../ui/components.tsx';
import { NewTaskForm } from '../ui/taskform.tsx';
import { all } from '../db/db.ts';
import { addDays, now, fmtDate } from '../lib/time.ts';
import { titleCase } from '../lib/format.ts';
import { source } from '../domain/dataHealth.ts';

interface QueryRow { id: number; query: string; page_path: string | null; impressions: number; clicks: number; position: number; source: string; period_start: string; period_end: string }
interface PageAgg {
  id: number; path: string; title: string; type: string; meta_description: string | null;
  impressions: number; clicks: number; posWeighted: number; queries: number; views30: number; inquiries30: number; missingAlt: number;
}
interface Issue { rule: string; tone: 'bad' | 'warn' | 'info'; path: string | null; pageId: number | null; detail: string; fix: string }

const ctr = (clicks: number, imp: number) => (imp ? (clicks / imp) * 100 : 0);

export function register(app: App) {
  app.get('/seo', (c) => {
    const user = c.get('user');
    if (!allowed(c, 'seo')) return c.html(<Forbidden user={user} module="seo" />, 403);
    const engine = c.req.query('engine') === 'bing' ? 'bing' : c.req.query('engine') === 'all' ? 'all' : 'google';
    const gsc = source('gsc');
    const since30 = addDays(now(), -30).toISOString();

    const queries = all<QueryRow>(
      `SELECT * FROM search_queries WHERE source IN ('google','bing') ${engine === 'all' ? '' : 'AND source = ?'} ORDER BY impressions DESC`,
      ...(engine === 'all' ? [] : [engine]),
    );
    const period = queries[0] ? `${fmtDate(queries[0].period_start)} – ${fmtDate(queries[0].period_end)}` : '—';
    const totImp = queries.reduce((s, q) => s + q.impressions, 0);
    const totClicks = queries.reduce((s, q) => s + q.clicks, 0);
    const avgPos = totImp ? queries.reduce((s, q) => s + q.position * q.impressions, 0) / totImp : 0;
    const noPage = queries.filter((q) => !q.page_path);

    const pages: PageAgg[] = all<any>(`SELECT id, path, title, type, meta_description FROM cms_pages WHERE status = 'published' ORDER BY path`).map((p) => {
      const qs = queries.filter((q) => q.page_path === p.path);
      const imp = qs.reduce((s, q) => s + q.impressions, 0);
      return {
        ...p,
        impressions: imp,
        clicks: qs.reduce((s, q) => s + q.clicks, 0),
        posWeighted: imp ? qs.reduce((s, q) => s + q.position * q.impressions, 0) / imp : 0,
        queries: qs.length,
        views30: all<{ n: number }>(`SELECT COUNT(*) n FROM pageviews WHERE path = ? AND viewed_at >= ?`, p.path, since30)[0].n,
        inquiries30: all<{ n: number }>(`SELECT COUNT(*) n FROM form_submissions WHERE path = ? AND submitted_at >= ?`, p.path, since30)[0].n,
        missingAlt: all<{ n: number }>(`SELECT COUNT(*) n FROM cms_images WHERE page_id = ? AND (alt IS NULL OR alt = '')`, p.id)[0].n,
      };
    });
    pages.sort((a, b) => b.impressions - a.impressions || b.views30 - a.views30);
    const maxImp = Math.max(1, ...pages.map((p) => p.impressions));

    // ── rule-based "needs work"
    const issues: Issue[] = [];
    const pageByPath = new Map(pages.map((p) => [p.path, p]));
    for (const q of queries) {
      const p = q.page_path ? pageByPath.get(q.page_path) : null;
      const r = ctr(q.clicks, q.impressions);
      if (!q.page_path) {
        if (q.impressions >= 200) issues.push({ rule: 'Search demand with no page', tone: 'bad', path: null, pageId: null, detail: `“${q.query}” — ${q.impressions.toLocaleString()} impressions, position ${q.position.toFixed(1)}, ${q.clicks} clicks. Nothing on the site answers it.`, fix: 'Write a page or FAQ that answers this query, or point an existing page at it.' });
        continue;
      }
      if (q.impressions >= 500 && r < 2) issues.push({ rule: 'Shown a lot, rarely clicked', tone: 'bad', path: q.page_path, pageId: p?.id ?? null, detail: `“${q.query}” — ${q.impressions.toLocaleString()} impressions but only ${r.toFixed(1)}% click (position ${q.position.toFixed(1)}).`, fix: 'The search result snippet doesn’t promise the answer. Put the answer (e.g. what’s in the box) high on the page and in the meta description.' });
      else if (q.position >= 8 && q.position <= 20 && q.impressions >= 300) issues.push({ rule: 'Almost on page one', tone: 'warn', path: q.page_path, pageId: p?.id ?? null, detail: `“${q.query}” — average position ${q.position.toFixed(1)} with ${q.impressions.toLocaleString()} impressions.`, fix: 'A clearer heading, a short answer near the top and an internal link from a related page can lift this into the top results.' });
    }
    for (const p of pages) {
      if (!p.meta_description) issues.push({ rule: 'Missing meta description', tone: 'warn', path: p.path, pageId: p.id, detail: `${p.title} has no meta description${p.impressions ? ` (${p.impressions.toLocaleString()} search impressions)` : ''} — search engines invent a snippet.`, fix: 'Write a 140–160 character description that answers the main question for this page.' });
      if (p.missingAlt) issues.push({ rule: 'Images without a description', tone: 'info', path: p.path, pageId: p.id, detail: `${p.missingAlt} image${p.missingAlt === 1 ? '' : 's'} on ${p.path} have no alt text.`, fix: 'Add short, specific alt text in Website CMS → Images.' });
      if (['product', 'blog'].includes(p.type) && !p.impressions && engine !== 'bing') issues.push({ rule: 'No search exposure', tone: 'info', path: p.path, pageId: p.id, detail: `${p.title} had no search impressions in the reporting period${p.views30 ? ` (but ${p.views30} page views from other sources)` : ''}.`, fix: 'Check the page title matches how customers search (model name + kit), and link to it from the parent product page.' });
    }
    const toneOrder = { bad: 0, warn: 1, info: 2 } as const;
    issues.sort((a, b) => toneOrder[a.tone] - toneOrder[b.tone]);
    const rules = [...new Set(issues.map((i) => i.rule))];

    return c.html(
      <Layout
        title="Website & SEO"
        user={user}
        active="seo"
        flash={c.get('flash')}
        subtitle="What customers type into search engines, which of our pages get shown, and a rule-based list of pages that need work. Search & AI turns real customer emails into page fixes."
        actions={<Tabs active={engine} tabs={[{ key: 'google', label: 'Google', href: '/seo?engine=google' }, { key: 'bing', label: 'Bing', href: '/seo?engine=bing' }, { key: 'all', label: 'All engines', href: '/seo?engine=all' }]} />}
      >
        {gsc ? (
          <div class="callout info">
            <strong>Search data covers {period}</strong>
            Search Console reports with a normal 2–3 day delay (last import {gsc.fresh.label.toLowerCase()}). Recent changes to a page won’t show here for a few days.
          </div>
        ) : null}

        <div class="kpis">
          <Kpi label="Search impressions" value={totImp.toLocaleString()} hint={period} />
          <Kpi label="Clicks" value={totClicks.toLocaleString()} hint={`${ctr(totClicks, totImp).toFixed(1)}% click-through`} />
          <Kpi label="Avg position" value={avgPos ? avgPos.toFixed(1) : '—'} hint="Weighted by impressions" />
          <Kpi label="Queries with no page" value={noPage.length} tone={noPage.length ? 'bad' : 'ok'} hint={noPage.length ? `${noPage.reduce((s, q) => s + q.impressions, 0).toLocaleString()} impressions unanswered` : 'Every query lands somewhere'} />
          <Kpi label="Pages flagged" value={new Set(issues.map((i) => i.path ?? i.detail)).size} tone={issues.some((i) => i.tone === 'bad') ? 'warn' : 'neutral'} hint={`${rules.length} rules fired`} href="#needs-work" />
        </div>

        <Card title={`Pages that need work (${issues.length})`} id="needs-work" sub="Each flag names the rule and the numbers behind it. Fix in Website CMS — changes go to review before they publish.">
          {issues.length ? (
            <div class="table-wrap">
              <table class="table">
                <thead><tr><th>Rule</th><th>Page</th><th>What we see</th><th>Suggested fix</th></tr></thead>
                <tbody>
                  {issues.map((i) => (
                    <tr class={i.tone === 'bad' ? 'row-bad' : i.tone === 'warn' ? 'row-warn' : ''}>
                      <td class="nowrap"><Badge tone={i.tone}>{i.rule}</Badge></td>
                      <td class="nowrap">{i.pageId ? <a href={`/cms/pages/${i.pageId}`}>{i.path}</a> : i.path ?? <span class="muted">— no page —</span>}</td>
                      <td>{i.detail}</td>
                      <td class="small">{i.fix}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : <Empty>No rule fired.</Empty>}
          <div style="margin-top:12px">
            <NewTaskForm returnTo="/seo#needs-work" label="Assign SEO work as a task" title="Fix SEO issues on " doneCriteria="List the pages changed, what was changed (title, meta description, section moved), and the draft IDs sent for review in Website CMS." />
          </div>
        </Card>

        <div class="split-even">
          <Card title="What people search for" sub={`${queries.length} queries · ${engine === 'all' ? 'Google + Bing' : titleCase(engine)}`} class="flush">
            <div class="table-wrap">
              <table class="table">
                <thead><tr><th>Query</th><th>Our page</th><th class="num">Impressions</th><th class="num">Clicks</th><th class="num">CTR</th><th class="num">Position</th><th></th></tr></thead>
                <tbody>
                  {queries.map((q) => {
                    const r = ctr(q.clicks, q.impressions);
                    const p = q.page_path ? pageByPath.get(q.page_path) : null;
                    return (
                      <tr>
                        <td><strong>{q.query}</strong>{engine === 'all' ? <span class="sub">{q.source}</span> : null}</td>
                        <td class="small">{q.page_path ? p ? <a href={`/cms/pages/${p.id}`}>{q.page_path}</a> : q.page_path : <Badge tone="bad">No page</Badge>}</td>
                        <td class="num">{q.impressions.toLocaleString()}</td>
                        <td class="num">{q.clicks}</td>
                        <td class="num" style={r < 2 && q.impressions >= 500 ? 'color:var(--bad);font-weight:600' : ''}>{r.toFixed(1)}%</td>
                        <td class="num">{q.position.toFixed(1)}</td>
                        <td class="nowrap">
                          {r < 2 && q.impressions >= 500 ? <Badge tone="bad">Low CTR</Badge> : null}
                          {q.position >= 8 && q.position <= 20 ? <Badge tone="warn">Page 1–2 edge</Badge> : null}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            {!queries.length ? <Empty>No search data imported.</Empty> : null}
          </Card>

          <Card title="Page exposure" sub="Search impressions (reporting period), page views and website inquiries (last 30 days)." class="flush">
            <div class="table-wrap">
              <table class="table compact">
                <thead><tr><th>Page</th><th style="width:22%">Impressions</th><th class="num">CTR</th><th class="num">Views</th><th class="num">Inq.</th></tr></thead>
                <tbody>
                  {pages.map((p) => (
                    <tr>
                      <td>
                        <a href={`/cms/pages/${p.id}`}>{p.path}</a>
                        <span class="sub">
                          {p.type}{p.queries ? ` · ${p.queries} quer${p.queries === 1 ? 'y' : 'ies'} · pos ${p.posWeighted.toFixed(1)}` : ''}
                          {!p.meta_description ? ' · no meta' : ''}{p.missingAlt ? ` · ${p.missingAlt} img no alt` : ''}
                        </span>
                      </td>
                      <td><Bar value={p.impressions} max={maxImp} label={p.impressions.toLocaleString()} /><span class="sub">{p.impressions.toLocaleString()}</span></td>
                      <td class="num">{p.impressions ? `${ctr(p.clicks, p.impressions).toFixed(1)}%` : '—'}</td>
                      <td class="num">{p.views30}</td>
                      <td class="num">{p.inquiries30 || <span class="muted">0</span>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Card>
        </div>
        <p class="small muted">Inquiry counts use website form submissions on that page; inquiry rate vs. views is in <a href="/visitors">Visitor Insights</a>. Customer questions by email are analysed in <a href="/ai/search">Search & AI</a> — real questions, not keyword guesses.</p>
      </Layout>,
    );
  });
}
