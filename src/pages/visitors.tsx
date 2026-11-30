/** @jsxImportSource hono/jsx */
// Visitor Insights — where visitors come from, where they land, and which visits are verifiably
// tied to an inquiry or customer. Links are only shown when proven (form email, tracked quote link,
// same visitor ID as a verified session); everything else stays anonymous.
import type { App } from '../http.ts';
import { allowed } from '../http.ts';
import { Layout, Forbidden } from '../ui/layout.tsx';
import { Card, Kpi, Badge, Empty, When, Bar, Tabs } from '../ui/components.tsx';
import { all, get } from '../db/db.ts';
import { addDays, now, fmtDate, fmtDateTime } from '../lib/time.ts';
import { pct, truncate } from '../lib/format.ts';
import { source } from '../domain/dataHealth.ts';

const AI_SOURCES = /chatgpt|perplexity|copilot|gemini|claude\.ai/i;
const isAi = (s?: string | null) => !!s && AI_SOURCES.test(s);

export function register(app: App) {
  app.get('/visitors', (c) => {
    const user = c.get('user');
    if (!allowed(c, 'visitors')) return c.html(<Forbidden user={user} module="visitors" />, 403);
    const days = c.req.query('days') === '7' ? 7 : c.req.query('days') === '60' ? 60 : 30;
    const since = addDays(now(), -days).toISOString();
    const ga4 = source('ga4');

    const totals = get<{ sessions: number; pv: number; linked: number }>(
      `SELECT COUNT(*) sessions, COALESCE(SUM(pageviews),0) pv, SUM(CASE WHEN customer_id IS NOT NULL THEN 1 ELSE 0 END) linked FROM web_sessions WHERE started_at >= ?`, since,
    )!;
    const forms = get<{ n: number; matched: number }>(`SELECT COUNT(*) n, SUM(CASE WHEN customer_id IS NOT NULL THEN 1 ELSE 0 END) matched FROM form_submissions WHERE submitted_at >= ?`, since)!;
    const aiSessions = all<{ source: string; n: number }>(`SELECT source, COUNT(*) n FROM web_sessions WHERE started_at >= ? GROUP BY source`, since).filter((r) => isAi(r.source)).reduce((s, r) => s + r.n, 0);

    const bySource = all<{ source: string; medium: string; sessions: number; pv: number; linked: number; mobile: number }>(
      `SELECT COALESCE(source,'(unknown)') source, COALESCE(medium,'(none)') medium, COUNT(*) sessions, COALESCE(SUM(pageviews),0) pv,
              SUM(CASE WHEN customer_id IS NOT NULL THEN 1 ELSE 0 END) linked, SUM(CASE WHEN device = 'mobile' THEN 1 ELSE 0 END) mobile
       FROM web_sessions WHERE started_at >= ? GROUP BY source, medium ORDER BY sessions DESC`, since,
    );
    const maxSource = Math.max(1, ...bySource.map((r) => r.sessions));

    const landings = all<{ landing_path: string; sessions: number; pv: number; linked: number }>(
      `SELECT landing_path, COUNT(*) sessions, COALESCE(SUM(pageviews),0) pv, SUM(CASE WHEN customer_id IS NOT NULL THEN 1 ELSE 0 END) linked
       FROM web_sessions WHERE started_at >= ? GROUP BY landing_path ORDER BY sessions DESC LIMIT 20`, since,
    );
    const formsByPath = new Map(all<{ path: string; n: number }>(`SELECT path, COUNT(*) n FROM form_submissions WHERE submitted_at >= ? GROUP BY path`, since).map((r) => [r.path, r.n]));
    const pageIds = new Map(all<{ path: string; id: number }>(`SELECT path, id FROM cms_pages`).map((r) => [r.path, r.id]));
    const maxLanding = Math.max(1, ...landings.map((r) => r.sessions));

    const devices = all<{ device: string; n: number }>(`SELECT COALESCE(device,'unknown') device, COUNT(*) n FROM web_sessions WHERE started_at >= ? GROUP BY device ORDER BY n DESC`, since);

    const verified = all<any>(
      `SELECT s.*, c.name AS customer FROM web_sessions s JOIN customers c ON c.id = s.customer_id WHERE s.customer_id IS NOT NULL AND s.started_at >= ? ORDER BY s.started_at DESC`, since,
    );
    const pathsFor = (sid: string) => all<{ path: string }>(`SELECT path FROM pageviews WHERE session_id = ? ORDER BY viewed_at`, sid).map((p) => p.path);

    const submissions = all<any>(
      `SELECT f.*, c.name AS customer, s.source, s.medium FROM form_submissions f LEFT JOIN customers c ON c.id = f.customer_id LEFT JOIN web_sessions s ON s.id = f.session_id
       WHERE f.submitted_at >= ? ORDER BY f.submitted_at DESC`, since,
    );

    return c.html(
      <Layout
        title="Visitor Insights"
        user={user}
        active="visitors"
        flash={c.get('flash')}
        subtitle="Where website visitors come from, which page they land on first, and which visits we can prove turned into an inquiry. We never guess a link from timing or city."
        actions={<Tabs active={String(days)} tabs={[{ key: '7', label: 'Last 7 days', href: '/visitors?days=7' }, { key: '30', label: 'Last 30 days', href: '/visitors?days=30' }, { key: '60', label: 'Last 60 days', href: '/visitors?days=60' }]} />}
      >
        {ga4 ? (
          <div class={`callout ${ga4.fresh.state === 'fresh' ? 'info' : 'warn'}`}>
            <strong>Website data is imported once a day from GA4 — {ga4.fresh.label.toLowerCase()}</strong>
            Visits after {fmtDateTime(ga4.last_success_at)} (including today) are not in these numbers yet. A quiet morning here means “not imported”, not “no visitors”. Form submissions come straight from the website and are current.
          </div>
        ) : null}

        <div class="kpis">
          <Kpi label="Sessions" value={totals.sessions.toLocaleString()} hint={`${days} days · ${(totals.pv / Math.max(1, totals.sessions)).toFixed(1)} pages per visit`} />
          <Kpi label="Page views" value={totals.pv.toLocaleString()} />
          <Kpi label="From AI assistants" value={aiSessions} tone="info" hint={`${pct(aiSessions, totals.sessions)} of sessions (ChatGPT, Perplexity…)`} />
          <Kpi label="Website inquiries" value={forms.n} tone="ok" hint={`${forms.matched ?? 0} matched to a customer by email`} />
          <Kpi label="Visits tied to a customer" value={totals.linked ?? 0} tone="neutral" hint="Verified links only — see below" />
        </div>

        <div class="split">
          <div>
            <Card title="Where visitors come from" sub="Source / medium as reported by GA4. AI-assistant referrals are highlighted." class="flush">
              <div class="table-wrap">
                <table class="table">
                  <thead><tr><th>Source / medium</th><th class="num">Sessions</th><th style="width:28%">Share</th><th class="num">Pages / visit</th><th class="num">Mobile</th><th class="num">Tied to customer</th></tr></thead>
                  <tbody>
                    {bySource.map((r) => (
                      <tr>
                        <td class="nowrap">
                          <strong>{r.source}</strong> <span class="muted">/ {r.medium}</span> {isAi(r.source) ? <Badge tone="ai">AI</Badge> : null}
                        </td>
                        <td class="num">{r.sessions}</td>
                        <td><Bar value={r.sessions} max={maxSource} tone={isAi(r.source) ? 'ai' : 'accent'} label={pct(r.sessions, totals.sessions)} /></td>
                        <td class="num">{(r.pv / Math.max(1, r.sessions)).toFixed(1)}</td>
                        <td class="num">{pct(r.mobile, r.sessions)}</td>
                        <td class="num">{r.linked || <span class="muted">0</span>}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {!bySource.length ? <Empty>No sessions imported for this period.</Empty> : null}
            </Card>

            <Card title="First page people see" sub="Landing pages, with the website inquiries submitted from that page in the same period." class="flush">
              <div class="table-wrap">
                <table class="table">
                  <thead><tr><th>Landing page</th><th class="num">Sessions</th><th style="width:24%"></th><th class="num">Pages / visit</th><th class="num">Inquiries from page</th><th class="num">Inquiry rate</th></tr></thead>
                  <tbody>
                    {landings.map((r) => {
                      const inq = formsByPath.get(r.landing_path) ?? 0;
                      const pid = pageIds.get(r.landing_path);
                      return (
                        <tr>
                          <td class="nowrap small mono">{pid ? <a href={`/cms/pages/${pid}`}>{r.landing_path}</a> : r.landing_path}</td>
                          <td class="num">{r.sessions}</td>
                          <td><Bar value={r.sessions} max={maxLanding} /></td>
                          <td class="num">{(r.pv / Math.max(1, r.sessions)).toFixed(1)}</td>
                          <td class="num">{inq || <span class="muted">0</span>}</td>
                          <td class="num">{inq ? pct(inq, r.sessions) : <span class="muted">—</span>}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </Card>

            <Card title="Visits we can tie to a customer" sub="Each row says how the link is proven. Sessions without proof stay anonymous." class="flush">
              {verified.length ? (
                <div class="table-wrap">
                  <table class="table">
                    <thead><tr><th>When</th><th>Customer</th><th>Came from</th><th>Pages</th><th>How we know</th></tr></thead>
                    <tbody>
                      {verified.map((s) => (
                        <tr>
                          <td class="nowrap">{fmtDate(s.started_at)}<span class="sub"><When d={s.started_at} /></span></td>
                          <td><a href={`/customers/${s.customer_id}`}><strong>{s.customer}</strong></a></td>
                          <td>{s.source} <span class="muted">/ {s.medium}</span>{isAi(s.source) ? <> <Badge tone="ai">AI</Badge></> : null}{s.campaign ? <span class="sub">Campaign: {s.campaign}</span> : null}</td>
                          <td class="small">{pathsFor(s.id).join(' → ')}</td>
                          <td class="small"><Badge tone="ok">Verified</Badge> {s.link_evidence}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : <Empty>No verified visitor links in this period.</Empty>}
            </Card>
          </div>

          <div>
            <Card title="Website inquiries" sub="Forms submitted on the site — the only website step that names a person.">
              {submissions.length ? (
                <ul class="list">
                  {submissions.map((f) => (
                    <li>
                      <div class="row between">
                        <strong>{f.form}</strong>
                        <span class="small muted"><When d={f.submitted_at} /></span>
                      </div>
                      <div class="item-meta">
                        <span>on {f.path}</span>
                        {f.source ? <span>· via {f.source}/{f.medium}</span> : <span>· session not captured</span>}
                      </div>
                      <div class="small" style="margin-top:4px">“{truncate(f.message, 140)}”</div>
                      <div class="item-meta">
                        {f.customer_id ? <><Badge tone="ok">Email matches customer</Badge><a href={`/customers/${f.customer_id}`}>{f.customer}</a></> : <Badge tone="warn">No customer match</Badge>}
                        {f.conversation_id ? <a href={`/inbox/${f.conversation_id}`}>Open conversation →</a> : null}
                      </div>
                    </li>
                  ))}
                </ul>
              ) : <Empty>No website inquiries in this period.</Empty>}
            </Card>

            <Card title="Devices">
              <ul class="list">
                {devices.map((d) => (
                  <li>
                    <div class="row between"><span>{d.device}</span><span class="num">{d.n} · {pct(d.n, totals.sessions)}</span></div>
                    <Bar value={d.n} max={Math.max(1, totals.sessions)} tone="info" />
                  </li>
                ))}
              </ul>
            </Card>

            <Card title="How visits get linked to people">
              <ul class="evidence">
                <li><strong>Form submitted in the session</strong> — the email typed on the form matches a customer record.</li>
                <li><strong>Tracked link</strong> — the visitor clicked a link from one of our quote emails.</li>
                <li><strong>Same visitor ID</strong> as a session that was already verified one of the ways above.</li>
              </ul>
              <p class="small muted" style="margin-top:8px">Not used: matching by city, device, or “visited just before an email arrived”. Those guesses are often wrong and would make the journey in Customer 360 untrustworthy.</p>
            </Card>
          </div>
        </div>
      </Layout>,
    );
  });
}
