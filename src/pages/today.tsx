/** @jsxImportSource hono/jsx */
// Today — the manager's morning view: what is overdue, what is coming in the next 15 days,
// and what nobody owns or has no date. Everything links to the record it is about.
import type { FC } from 'hono/jsx';
import type { App } from '../http.ts';
import { allowed } from '../http.ts';
import { Layout, Forbidden } from '../ui/layout.tsx';
import { Card, Kpi, Badge, Due, Person, Empty, When, Status } from '../ui/components.tsx';
import { todayData, KIND_LABEL, type WorkItem } from '../domain/today.ts';
import { channelsToday } from '../domain/orders.ts';
import { problemSources } from '../domain/dataHealth.ts';
import { fmtWeekday, localDate, now, fmtDateTime, rel } from '../lib/time.ts';
import { money, truncate } from '../lib/format.ts';
import { get, meta } from '../db/db.ts';

const KIND_TONE: Record<string, 'bad' | 'warn' | 'info' | 'neutral' | 'ai'> = { reply: 'bad', follow_up: 'info', refund: 'warn', po: 'neutral', quote_expiry: 'neutral', handbook: 'neutral', task: 'neutral', reminder: 'ai' };

const ItemRow: FC<{ i: WorkItem; showDue?: boolean }> = ({ i, showDue = true }) => (
  <tr>
    <td class="nowrap"><Badge tone={KIND_TONE[i.kind]}>{KIND_LABEL[i.kind]}</Badge></td>
    <td>
      <a href={i.href}><strong>{i.title}</strong></a>
      {i.context ? <span class="sub">{truncate(i.context, 160)}</span> : null}
    </td>
    <td><Person name={i.ownerName} /></td>
    {showDue ? <td class="nowrap"><Due d={i.due} /></td> : null}
  </tr>
);

export function register(app: App) {
  app.get('/', (c) => {
    const user = c.get('user');
    if (!allowed(c, 'today')) return c.redirect('/my-work');
    const scope = c.req.query('scope') === 'mine' ? 'mine' : 'all';
    const d = todayData(scope === 'mine' ? user.id : null);
    const channels = channelsToday();
    const problems = problemSources();
    const waitingOnUs = get<{ n: number }>(`SELECT COUNT(*) n FROM conversations WHERE status = 'open' AND waiting_on = 'us'`)!.n;
    const proposals = get<{ n: number }>(`SELECT COUNT(*) n FROM followup_decisions WHERE status = 'proposed'`)!.n;
    const insightsNew = get<{ n: number }>(`SELECT COUNT(*) n FROM ai_insights WHERE status = 'new'`)!.n;
    const reviews = get<{ n: number }>(`SELECT COUNT(*) n FROM tasks WHERE status = 'in_review'`)!.n;
    const lastRun = meta('engine_last_run');
    const overdueByKind = d.overdue.reduce<Record<string, number>>((m, i) => ((m[i.kind] = (m[i.kind] ?? 0) + 1), m), {});

    return c.html(
      <Layout
        title={`Today · ${fmtWeekday(now())}`}
        user={user}
        active="today"
        flash={c.get('flash')}
        subtitle="Everything with a date across customers, money, stock, staff tasks and knowledge — overdue first, then the next 15 days, then work nobody owns."
        actions={
          <>
            <a class={`btn ${scope === 'all' ? 'primary' : ''}`} href="/?scope=all">Everyone</a>
            <a class={`btn ${scope === 'mine' ? 'primary' : ''}`} href="/?scope=mine">Just mine</a>
            <form method="post" action="/ai/run" class="inline"><button class="btn ai" title={lastRun ? `Last run ${fmtDateTime(lastRun)}` : ''}>Run AI checks</button></form>
          </>
        }
      >
        <div class="kpis">
          <Kpi label="Overdue" value={d.overdue.length} tone={d.overdue.length ? 'bad' : 'ok'} hint={Object.entries(overdueByKind).map(([k, n]) => `${n} ${KIND_LABEL[k as keyof typeof KIND_LABEL].toLowerCase()}`).join(' · ') || 'Nothing late'} href="#overdue" />
          <Kpi label="Next 15 days" value={d.upcomingCount} tone="info" hint="Tasks, follow-ups, deliveries, expiries" href="#upcoming" />
          <Kpi label="No owner or no date" value={d.unowned.length + d.undated.length} tone={d.unowned.length ? 'warn' : 'neutral'} hint={`${d.unowned.length} unowned · ${d.undated.length} undated`} href="#unowned" />
          <Kpi label="Customers waiting on us" value={waitingOnUs} tone={waitingOnUs ? 'warn' : 'ok'} hint="Open conversations where we owe the reply" href="/inbox?tab=us" />
          <Kpi label="Waiting for review" value={reviews} tone={reviews ? 'warn' : 'neutral'} hint="Submitted staff work" href="/my-work#reviews" />
        </div>

        {problems.length ? (
          <div class="callout warn">
            <strong>Some numbers below may be incomplete</strong>
            {problems.map((p) => (
              <div>
                {p.name}: {p.fresh.label}{p.last_error ? ` (${p.last_error})` : ''} — affects {p.feeds}.{' '}
              </div>
            ))}
            <a href="/data-health">Open Data Health →</a>
          </div>
        ) : null}

        <div class="split">
          <div>
            {d.customerWaitingAfterDone.length ? (
              <Card title="Done internally — but the customer still has no answer" sub="Approving an internal task doesn't reply to the customer. These need a message today." class="ai">
                <ul class="list">
                  {d.customerWaitingAfterDone.map((w) => (
                    <li>
                      <div class="item-title"><a href={`/inbox/${w.conversationId}`}>{w.customer}</a> has been waiting since <When d={w.since} /></div>
                      <div class="item-meta">
                        <span>Task: <a href={`/tasks/${w.taskId}`}>{w.title}</a></span>
                        <span>Conversation owner: <Person name={w.assignedTo} /></span>
                      </div>
                      {w.result ? <div class="muted small" style="margin-top:4px">Result: {truncate(w.result, 220)}</div> : null}
                    </li>
                  ))}
                </ul>
              </Card>
            ) : null}

            <Card title={`Overdue (${d.overdue.length})`} id="overdue" class="flush" sub="Oldest first. Replies are due 4 hours after the customer writes; refunds 48 hours after the request.">
              {d.overdue.length ? (
                <div class="table-wrap">
                  <table class="table">
                    <thead><tr><th>Type</th><th>What</th><th>Owner</th><th>Due</th></tr></thead>
                    <tbody>{d.overdue.map((i) => <ItemRow i={i} />)}</tbody>
                  </table>
                </div>
              ) : <Empty>Nothing overdue. </Empty>}
            </Card>

            <Card title={`Next 15 days (${d.upcomingCount})`} id="upcoming">
              {d.upcoming.length ? d.upcoming.map((day) => (
                <div>
                  <div class="section-title">{day.date === localDate() ? 'Later today' : fmtWeekday(`${day.date}T12:00:00`)}</div>
                  <table class="table compact fixed">
                    <colgroup><col style="width:150px" /><col /><col style="width:170px" /></colgroup>
                    <tbody>{day.items.map((i) => <ItemRow i={i} showDue={false} />)}</tbody>
                  </table>
                </div>
              )) : <Empty>Nothing scheduled in the next 15 days.</Empty>}
            </Card>
          </div>

          <div>
            <Card title="Today’s orders by channel" sub="Each count says whether the data behind it is current.">
              <ul class="list">
                {channels.map((ch) => (
                  <li>
                    <div class="row between">
                      <strong>{ch.label}</strong>
                      <span class="num">{ch.orders} · {money(ch.revenue)}</span>
                    </div>
                    <div class={`small ${ch.trustworthy ? 'muted' : ''}`} style={ch.trustworthy ? '' : 'color:var(--warn)'}>{ch.verdict}</div>
                  </li>
                ))}
              </ul>
              <a href="/orders" class="small">Orders & Cash →</a>
            </Card>

            <Card title="AI next steps" class="ai" sub={lastRun ? `Checked ${rel(lastRun)}` : undefined}>
              <ul class="list">
                <li><a href="/ai/followups"><strong>{proposals}</strong> follow-up decisions waiting for a person</a><div class="muted small">Replies to draft, quotes to chase, chases to stop</div></li>
                <li><a href="/ai/insights"><strong>{insightsNew}</strong> new findings to turn into tasks</a><div class="muted small">Stock mismatches, money not in the bank, customers nobody owns</div></li>
                <li><a href="/ai/search">Customer questions → website fixes</a><div class="muted small">Search & AI</div></li>
              </ul>
            </Card>

            <Card title={`No owner (${d.unowned.length})`} id="unowned" sub="Work that will slip because nobody is responsible.">
              {d.unowned.length ? (
                <ul class="list">
                  {d.unowned.map((i) => (
                    <li>
                      <a href={i.href} class="item-title">{i.title}</a>
                      <div class="item-meta"><Badge tone={KIND_TONE[i.kind]}>{KIND_LABEL[i.kind]}</Badge><span>{i.context}</span>{i.kind === 'reply' && i.due ? <span>since <When d={i.due} /></span> : null}</div>
                    </li>
                  ))}
                </ul>
              ) : <Empty>Everything has an owner.</Empty>}
            </Card>

            <Card title={`No due date (${d.undated.length})`} sub="Open work with no date can't show up as overdue — give it one.">
              {d.undated.length ? (
                <ul class="list">
                  {d.undated.map((i) => (
                    <li>
                      <a href={i.href} class="item-title">{i.title}</a>
                      <div class="item-meta"><Badge tone={KIND_TONE[i.kind]}>{KIND_LABEL[i.kind]}</Badge><Person name={i.ownerName} /><span>{i.context}</span></div>
                    </li>
                  ))}
                </ul>
              ) : <Empty>Everything open has a date.</Empty>}
            </Card>
          </div>
        </div>
      </Layout>,
    );
  });
}

export { Status };
