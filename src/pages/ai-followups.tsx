/** @jsxImportSource hono/jsx */
// Follow-up Autopilot: the queue of next-step decisions on sales conversations, the rules that
// decide what happens automatically, and the outbox of everything sent.
import type { FC } from 'hono/jsx';
import type { App } from '../http.ts';
import { allowed, act, formData, num } from '../http.ts';
import { Layout, Forbidden } from '../ui/layout.tsx';
import { Card, Kpi, Badge, Person, Empty, When, Status, Tabs, Evidence, Text } from '../ui/components.tsx';
import { decisionsList, rules, approveDecision, dismissDecision, runFollowups, DECISION_LABEL, DEFAULT_RULES, type Decision } from '../ai/followups.ts';
import { cancelQueued, transport, transportLabel } from '../ai/outbox.ts';
import { all, get, update } from '../db/db.ts';
import { fmtDateTime, fmtDate, addDays, now, rel } from '../lib/time.ts';
import { money, titleCase, parseJson } from '../lib/format.ts';
import { llmEnabled, MODEL } from '../ai/llm.ts';

const TONE: Record<Decision, 'info' | 'ai' | 'muted' | 'bad' | 'warn'> = { send_follow_up: 'info', remind_on_date: 'ai', stop_chasing: 'muted', reply_needed: 'warn', blocked: 'bad' };
const APPROVE_LABEL: Record<Decision, string> = { send_follow_up: 'Approve & send', remind_on_date: 'Set reminder', stop_chasing: 'Stop chasing', reply_needed: 'Put draft in conversation', blocked: 'Create a call task' };

const DecisionCard: FC<{ d: any; canAct: boolean }> = ({ d, canAct }) => (
  <div class="card" id={`d${d.id}`}>
    <div class="card-head">
      <div>
        <div class="row" style="gap:8px">
          <Badge tone={TONE[d.decision as Decision]}>{DECISION_LABEL[d.decision as Decision]}</Badge>
          <a href={`/inbox/${d.conversation_id}`}><strong>{d.customer}</strong></a>
          <span class="muted">— {d.subject}</span>
        </div>
        <div class="item-meta">
          <Person name={d.owner_name} />
          {d.quote_number ? <span>{d.quote_number} · {money(d.quote_total)}</span> : null}
          <span>Rule: {titleCase(d.rule_key)}</span>
          <Badge tone="ai">{d.engine === 'claude' ? 'Claude' : 'Rules engine'}</Badge>
          <span>· <When d={d.created_at} /></span>
        </div>
      </div>
      <Status s={d.status} />
    </div>
    <p><strong>{d.reason}</strong></p>
    <details open={d.status === 'proposed'}>
      <summary>Why — the evidence ({d.evidence.length})</summary>
      <Evidence items={d.evidence} />
    </details>
    {d.status === 'proposed' && canAct ? (
      <form method="post" action={`/ai/followups/${d.id}/approve`} class="stack-form" style="margin-top:10px">
        {d.draft_body ? (
          <>
            <label class="field">Subject<input type="text" name="subject" value={d.draft_subject ?? ''} /></label>
            <label class="field">Draft <span class="hint">edit freely — only facts from the record were used</span><textarea name="body" style="min-height:200px">{d.draft_body}</textarea></label>
          </>
        ) : null}
        <div class="row">
          <button class={`btn ${d.decision === 'send_follow_up' ? 'primary' : ''}`}>{APPROVE_LABEL[d.decision as Decision]}</button>
          <input type="text" name="note" placeholder="Reason, if dismissing" style="width:240px" />
          <button class="btn ghost" formaction={`/ai/followups/${d.id}/dismiss`}>Dismiss</button>
        </div>
      </form>
    ) : d.draft_body ? (
      <details>
        <summary>{d.status === 'sent' ? 'Email that was sent' : 'Draft'}</summary>
        <div class="msg out"><div class="msg-head"><span>{d.draft_subject}</span></div><div class="msg-body">{d.draft_body}</div></div>
      </details>
    ) : null}
    {d.status === 'approved' && d.outbox_status === 'queued' ? (
      <div class="callout info small" style="margin-top:8px"><strong>Queued for automatic sending</strong>Will send {fmtDateTime(d.scheduled_for)} (business hours only). Contact rules are checked again at send time — if the customer replies first, it is cancelled.
        {canAct ? <form method="post" action={`/ai/followups/${d.id}/dismiss`} class="inline"> <button class="btn small">Cancel this send</button></form> : null}
      </div>
    ) : null}
    {d.status === 'blocked' && d.block_reason ? <div class="callout bad small">{d.block_reason}</div> : null}
    {d.decided_by_name ? <div class="muted small" style="margin-top:6px">Decided by {d.decided_by_name} · {fmtDateTime(d.decided_at)}</div> : d.status === 'applied' ? <div class="muted small" style="margin-top:6px">Applied automatically · {fmtDateTime(d.decided_at)}</div> : null}
  </div>
);

export function register(app: App) {
  app.get('/ai/followups', (c) => {
    const user = c.get('user');
    if (!allowed(c, 'followups')) return c.html(<Forbidden user={user} module="followups" />, 403);
    const tab = c.req.query('tab') ?? 'open';
    const canAct = allowed(c, 'followups', 'edit');
    const canManage = allowed(c, 'followups', 'manage');
    const all_ = decisionsList();
    const open = all_.filter((d) => d.status === 'proposed');
    const auto = all_.filter((d) => (d.status === 'applied' && !d.decided_by) || (d.decided_by === null && ['sent', 'approved'].includes(d.status)));
    const history = all_.filter((d) => !['proposed'].includes(d.status));
    const R = rules();
    const outbox = all<any>(`SELECT o.*, c.name AS customer, u.name AS created_by_name FROM outbox o LEFT JOIN customers c ON c.id = o.customer_id LEFT JOIN users u ON u.id = o.created_by ORDER BY o.created_at DESC LIMIT 100`);
    const order: Decision[] = ['reply_needed', 'send_follow_up', 'blocked', 'stop_chasing', 'remind_on_date'];
    const lastRun = get<{ value: string }>(`SELECT value FROM meta WHERE key = 'engine_last_run'`)?.value;

    return c.html(
      <Layout title="Follow-up Autopilot" user={user} active="followups" flash={c.get('flash')}
        subtitle="For every open sales conversation HQ decides: follow up now, wait for the date the customer gave, stop because they ordered, or hand to a person because they asked something. Reminders and stops apply automatically; emails go out automatically only where a rule allows it."
        actions={<form method="post" action="/ai/followups/run" class="inline"><button class="btn ai">Re-check all conversations</button></form>}>
        <div class="kpis">
          <Kpi label="Waiting for a person" value={open.length} tone={open.length ? 'warn' : 'ok'} href="/ai/followups?tab=open" />
          <Kpi label="Handled automatically" value={auto.length} tone="ok" hint="Reminders set, chases stopped, follow-ups sent" href="/ai/followups?tab=history" />
          <Kpi label="Blocked by contact rules" value={all_.filter((d) => d.decision === 'blocked' && d.status === 'proposed').length + outbox.filter((o) => o.status === 'blocked').length} tone="bad" hint="Unsubscribed, do-not-contact, open complaint" />
          <Kpi label="Queued to send" value={outbox.filter((o) => o.status === 'queued').length} tone="info" hint={`Sending: ${transportLabel()}`} href="/ai/followups?tab=outbox" />
        </div>
        <div class="callout ai small">
          <strong>How it decides</strong>
          1. Ordered after the quote? → stop chasing, link the order, mark won. 2. Customer wrote last? → a date (“back on Dec 8”) sets a reminder; a question goes to a person with the facts and a draft; “no thanks” proposes closing. 3. We wrote last and the follow-up date passed? → draft (or send, if the rule allows) a follow-up that references their quote — unless contact rules say no.
          {' '}Engine: {llmEnabled() ? `Claude (${MODEL}) for reading replies and drafting, rules as fallback` : 'rules only — set ANTHROPIC_API_KEY to let Claude read replies and write drafts'}. {lastRun ? `Last check ${rel(lastRun)}.` : ''}
        </div>
        <Tabs active={tab} tabs={[
          { key: 'open', label: 'Needs a person', count: open.length, href: '/ai/followups?tab=open' },
          { key: 'history', label: 'History', count: history.length, href: '/ai/followups?tab=history' },
          { key: 'rules', label: 'Rules', href: '/ai/followups?tab=rules' },
          { key: 'outbox', label: 'Outbox', count: outbox.length, href: '/ai/followups?tab=outbox' },
        ]} />

        {tab === 'open' ? (
          open.length ? order.map((k) => {
            const ds = open.filter((d) => d.decision === k);
            return ds.length ? (
              <div>
                <div class="section-title">{DECISION_LABEL[k]} ({ds.length})</div>
                {ds.map((d) => <DecisionCard d={d} canAct={canAct} />)}
              </div>
            ) : null;
          }) : <div class="card empty">Nothing waiting. Autopilot will add items as follow-up dates pass and customers reply.</div>
        ) : null}

        {tab === 'history' ? (history.length ? history.map((d) => <DecisionCard d={d} canAct={canAct} />) : <div class="card empty">No history yet.</div>) : null}

        {tab === 'rules' ? (
          <div>
            <div class="callout info small">
              <strong>Contact rules every email must pass (manual or automatic)</strong>
              No email to do-not-contact customers · no commercial email after an unsubscribe · automatic emails also need a recorded consent basis, no open refund/complaint, and no unanswered customer message · automatic emails only Mon–Fri 9:00–18:00, re-checked at send time.
            </div>
            {Object.values(R).map((r) => (
              <Card title={r.name} sub={r.description} actions={<><Status s={r.enabled ? 'approved' : 'dismissed'} label={r.enabled ? 'On' : 'Off'} /> <Badge tone={r.mode === 'auto_send' ? 'bad' : r.mode === 'auto_apply' ? 'ai' : 'neutral'}>{MODE_LABEL[r.mode]}</Badge></>}>
                {canManage ? (
                  <form method="post" action={`/ai/followups/rules/${r.key}`} class="form-grid">
                    <label class="field">Enabled<select name="enabled"><option value="1" selected={!!r.enabled}>On</option><option value="0" selected={!r.enabled}>Off</option></select></label>
                    <label class="field">What happens<select name="mode">
                      {allowedModes(r.key).map((m) => <option value={m} selected={m === r.mode}>{MODE_LABEL[m]}</option>)}
                    </select></label>
                    {Object.entries(r.params).map(([k, v]) => <label class="field">{titleCase(k)}<input type="number" name={`p_${k}`} value={String(v)} /></label>)}
                    <div class="field" style="align-self:end"><button class="btn">Save rule</button></div>
                  </form>
                ) : <p class="muted small">Only managers can change rules.</p>}
              </Card>
            ))}
          </div>
        ) : null}

        {tab === 'outbox' ? (
          <Card class="flush" title="Outbox" sub={transport() === 'log' ? 'Dry run: emails are recorded on the conversation but not delivered. Connect Gmail and set HQ_MAIL_TRANSPORT=gmail to send for real.' : `Sending through ${transportLabel()}.`}>
            {outbox.length ? (
              <div class="table-wrap">
                <table class="table">
                  <thead><tr><th>To</th><th>Subject</th><th>How</th><th>Status</th><th>When</th><th></th></tr></thead>
                  <tbody>
                    {outbox.map((o) => (
                      <tr>
                        <td>{o.customer}<span class="sub">{o.to_addr}</span></td>
                        <td>{o.conversation_id ? <a href={`/inbox/${o.conversation_id}`}>{o.subject}</a> : o.subject}{o.block_reason ? <span class="sub" style="color:var(--bad)">{o.block_reason}</span> : null}</td>
                        <td>{o.mode === 'auto' ? <Badge tone="ai">Auto · {titleCase(o.rule_key)}</Badge> : <span>{o.created_by_name ?? 'Staff'}</span>}</td>
                        <td><Status s={o.status} /></td>
                        <td class="nowrap">{o.status === 'queued' ? `Scheduled ${fmtDateTime(o.scheduled_for)}` : fmtDateTime(o.sent_at ?? o.created_at)}</td>
                        <td>{o.status === 'queued' && canAct ? <form method="post" action={`/ai/followups/outbox/${o.id}/cancel`} class="inline"><button class="btn small">Cancel</button></form> : null}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : <Empty>No emails yet.</Empty>}
          </Card>
        ) : null}
      </Layout>,
    );
  });

  app.post('/ai/followups/run', async (c) => act(c, async () => {
    const s = await runFollowups();
    return `Checked ${s.evaluated} conversations: ${s.created} new decisions (${s.applied} applied automatically, ${s.autoSent} sent, ${s.queued} queued, ${s.proposed} for a person, ${s.blocked} blocked).`;
  }));

  app.post('/ai/followups/:id/approve', async (c) => {
    const f = await formData(c);
    const id = Number(c.req.param('id'));
    return act(c, () => {
      if (!allowed(c, 'followups', 'edit') && !allowed(c, 'inbox', 'edit')) throw new Error('Your role cannot act on Autopilot decisions.');
      return approveDecision(id, c.get('user'), { subject: f.subject || undefined, body: f.body || undefined }).message;
    });
  });

  app.post('/ai/followups/:id/dismiss', async (c) => {
    const f = await formData(c);
    return act(c, () => {
      if (!allowed(c, 'followups', 'edit') && !allowed(c, 'inbox', 'edit')) throw new Error('Your role cannot act on Autopilot decisions.');
      dismissDecision(Number(c.req.param('id')), c.get('user'), f.note);
      return 'Dismissed.';
    });
  });

  app.post('/ai/followups/rules/:key', async (c) => {
    const f = await formData(c);
    return act(c, () => {
      if (!allowed(c, 'followups', 'manage')) throw new Error('Only managers can change Autopilot rules.');
      const key = c.req.param('key');
      const r = get<any>(`SELECT * FROM followup_rules WHERE key = ?`, key);
      if (!r) throw new Error('Unknown rule');
      if (!allowedModes(key).includes(f.mode as any)) throw new Error('That mode is not allowed for this rule.');
      const params = parseJson<Record<string, number>>(r.params, {});
      for (const k of Object.keys(params)) if (f[`p_${k}`] !== undefined && f[`p_${k}`] !== '') params[k] = Number(f[`p_${k}`]);
      update('followup_rules', r.id, { enabled: f.enabled === '1' ? 1 : 0, mode: f.mode, params: JSON.stringify(params) });
      return `Rule “${r.name}” saved.`;
    }, '/ai/followups?tab=rules');
  });

  app.post('/ai/followups/outbox/:id/cancel', async (c) => act(c, () => {
    if (!allowed(c, 'followups', 'edit')) throw new Error('Not allowed.');
    const id = Number(c.req.param('id'));
    cancelQueued(id, `Cancelled by ${c.get('user').name}`);
    const o = get<any>(`SELECT decision_id FROM outbox WHERE id = ?`, id);
    if (o?.decision_id) update('followup_decisions', o.decision_id, { status: 'dismissed' });
    return 'Cancelled.';
  }));
}

const MODE_LABEL: Record<string, string> = { suggest: 'Suggest only', draft: 'Draft for approval', auto_send: 'Send automatically', auto_apply: 'Apply automatically' };
/** Customer-facing rules can be drafts or auto-send; internal-only rules can auto-apply. */
function allowedModes(key: string): Array<'suggest' | 'draft' | 'auto_send' | 'auto_apply'> {
  if (key === 'stop_on_order' || key === 'respect_deferral') return ['auto_apply', 'suggest'];
  if (key === 'reply_needed' || key === 'expired_quote') return ['draft', 'suggest'];
  return ['draft', 'auto_send', 'suggest'];
}

export { DEFAULT_RULES, fmtDate, addDays, now, num, Text };
