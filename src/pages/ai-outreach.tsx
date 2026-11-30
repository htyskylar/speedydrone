/** @jsxImportSource hono/jsx */
// Outreach: segments built from real records (with the reason each person is on the list and who
// was left out and why), contact lists, drafts, assignment, sending and recorded outcomes.
import type { App } from '../http.ts';
import { allowed, act, formData, num } from '../http.ts';
import { Layout, Forbidden } from '../ui/layout.tsx';
import { Card, Kpi, Badge, Person, Empty, Status, UserSelect, When } from '../ui/components.tsx';
import { SEGMENTS, candidates, createListFromSegment, draftForMember, setMemberOutcome, listStats } from '../ai/outreach.ts';
import { queueEmail, transport } from '../ai/outbox.ts';
import { listUsers } from '../lib/auth.ts';
import { all, get, insert, update } from '../db/db.ts';
import { addDays, now, nowIso, fmtDate, rel } from '../lib/time.ts';
import { money, parseJson } from '../lib/format.ts';
import { logActivity } from '../lib/activity.ts';
import { llmEnabled } from '../ai/llm.ts';

export function register(app: App) {
  app.get('/ai/outreach', (c) => {
    const user = c.get('user');
    if (!allowed(c, 'outreach')) return c.html(<Forbidden user={user} module="outreach" />, 403);
    const lists = all<any>(`SELECT l.*, u.name AS owner_name FROM outreach_lists l LEFT JOIN users u ON u.id = l.owner_id ORDER BY l.created_at DESC`);
    const segs = SEGMENTS.map((s) => {
      const cs = candidates(s.key);
      return { ...s, eligible: cs.filter((x) => !x.excluded).length, excluded: cs.filter((x) => x.excluded).length };
    });
    return c.html(
      <Layout title="Outreach" user={user} active="outreach" flash={c.get('flash')}
        subtitle="Who is worth contacting, why, and what to talk about — built from quotes, orders, conversations and verified website visits. People we must not email are shown with the reason, not silently dropped.">
        <div class="grid-2">
          {segs.map((s) => (
            <Card title={s.name} sub={s.purpose} class="ai" actions={<a class="btn small" href={`/ai/outreach/segments/${s.key}`}>Preview</a>}>
              <div class="row">
                <Badge tone="ok">{s.eligible} worth contacting</Badge>
                <Badge tone="muted">{s.excluded} left out (with reason)</Badge>
              </div>
              <p class="muted small" style="margin-top:8px">How they’re found: {s.how}</p>
            </Card>
          ))}
        </div>
        <Card title="Contact lists" class="flush">
          {lists.length ? (
            <div class="table-wrap">
              <table class="table">
                <thead><tr><th>List</th><th>Owner</th><th>Created</th><th>To contact</th><th>Contacted</th><th>Replied</th><th>Converted</th></tr></thead>
                <tbody>
                  {lists.map((l) => {
                    const st = listStats(l.id);
                    return (
                      <tr>
                        <td><a href={`/ai/outreach/${l.id}`}><strong>{l.name}</strong></a><span class="sub">{l.purpose}</span></td>
                        <td><Person name={l.owner_name} /></td>
                        <td>{fmtDate(l.created_at)}</td>
                        <td class="num">{(st.to_contact ?? 0) + (st.drafted ?? 0)}</td>
                        <td class="num">{st.contacted ?? 0}</td>
                        <td class="num">{st.replied ?? 0}</td>
                        <td class="num">{st.converted ?? 0}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          ) : <Empty>No lists yet — preview a segment and create one.</Empty>}
        </Card>
      </Layout>,
    );
  });

  app.get('/ai/outreach/segments/:key', (c) => {
    const user = c.get('user');
    if (!allowed(c, 'outreach')) return c.html(<Forbidden user={user} module="outreach" />, 403);
    const seg = SEGMENTS.find((s) => s.key === c.req.param('key'));
    if (!seg) return c.notFound();
    const cs = candidates(seg.key);
    const ok = cs.filter((x) => !x.excluded);
    const out = cs.filter((x) => x.excluded);
    return c.html(
      <Layout title={seg.name} user={user} active="outreach" flash={c.get('flash')} subtitle={seg.purpose}
        actions={allowed(c, 'outreach', 'edit') && ok.length ? (
          <form method="post" action="/ai/outreach/lists" class="row">
            <input type="hidden" name="segment" value={seg.key} />
            <input type="text" name="name" value={`${seg.name} — ${fmtDate(nowIso())}`} style="width:260px" />
            <button class="btn primary">Create list from {ok.length}</button>
          </form>
        ) : <a href="/ai/outreach" class="btn">Back</a>}>
        <div class="callout info small"><strong>How they’re found</strong>{seg.how}</div>
        <Card title={`Worth contacting (${ok.length})`} class="flush">
          {ok.length ? (
            <div class="table-wrap">
              <table class="table">
                <thead><tr><th>Customer</th><th>Why now</th><th>What to talk about</th><th>Owner</th></tr></thead>
                <tbody>
                  {ok.map((x) => (
                    <tr>
                      <td><a href={`/customers/${x.customerId}`}><strong>{x.name}</strong></a><span class="sub">{x.journey}</span></td>
                      <td>{x.reason}<span class="sub">{x.evidence.map((e) => (e.href ? <><a href={e.href}>{e.label}</a> </> : <>{e.label} </>))}</span></td>
                      <td><ul class="evidence" style="margin:0">{x.talkingPoints.map((p) => <li>{p}</li>)}</ul></td>
                      <td><Person name={x.ownerName} /></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : <Empty>Nobody fits right now.</Empty>}
        </Card>
        <Card title={`Left out (${out.length})`} sub="Shown so nobody contacts them by accident — each with the reason." class="flush">
          {out.length ? (
            <table class="table compact">
              <tbody>{out.map((x) => <tr><td><a href={`/customers/${x.customerId}`}>{x.name}</a></td><td class="muted">{x.reason}</td><td><Badge tone="bad">{x.excluded}</Badge></td></tr>)}</tbody>
            </table>
          ) : <Empty>Nobody left out.</Empty>}
        </Card>
      </Layout>,
    );
  });

  app.post('/ai/outreach/lists', async (c) => {
    const f = await formData(c);
    let id = 0;
    const r = await act(c, () => {
      if (!allowed(c, 'outreach', 'edit')) throw new Error('Not allowed.');
      id = createListFromSegment(f.segment, c.get('user'), f.name);
      return 'List created — each person is assigned to their owner.';
    });
    return id ? c.redirect(`/ai/outreach/${id}`, 303) : r;
  });

  app.get('/ai/outreach/:id', (c) => {
    const user = c.get('user');
    if (!allowed(c, 'outreach')) return c.html(<Forbidden user={user} module="outreach" />, 403);
    const list = get<any>(`SELECT l.*, u.name AS owner_name FROM outreach_lists l LEFT JOIN users u ON u.id = l.owner_id WHERE l.id = ?`, Number(c.req.param('id')));
    if (!list) return c.notFound();
    const members = all<any>(`SELECT m.*, c.name, c.email, c.email_consent, c.do_not_contact, u.name AS assignee FROM outreach_members m JOIN customers c ON c.id = m.customer_id LEFT JOIN users u ON u.id = m.assigned_to WHERE m.list_id = ? ORDER BY CASE m.status WHEN 'to_contact' THEN 0 WHEN 'drafted' THEN 1 WHEN 'contacted' THEN 2 WHEN 'replied' THEN 3 ELSE 4 END, c.name`, list.id);
    const st = listStats(list.id);
    const users = listUsers();
    const canAct = allowed(c, 'outreach', 'edit');
    return c.html(
      <Layout title={list.name} user={user} active="outreach" flash={c.get('flash')} subtitle={list.purpose} actions={<a href="/ai/outreach" class="btn">All lists</a>}>
        <div class="kpis">
          <Kpi label="To contact" value={(st.to_contact ?? 0) + (st.drafted ?? 0)} tone="warn" />
          <Kpi label="Contacted" value={st.contacted ?? 0} tone="info" />
          <Kpi label="Replied" value={st.replied ?? 0} tone="info" />
          <Kpi label="Converted" value={st.converted ?? 0} tone="ok" hint="Recorded by staff; orders since contact shown per person" />
        </div>
        {members.length ? members.map((m) => {
          const ordersSince = m.status !== 'to_contact' && m.status !== 'drafted' ? all<any>(`SELECT id, number, total FROM orders WHERE customer_id = ? AND placed_at >= ?`, m.customer_id, m.updated_at) : [];
          return (
            <section class="card">
              <div class="card-head">
                <div>
                  <div class="row"><a href={`/customers/${m.customer_id}`}><strong>{m.name}</strong></a><Status s={m.status} /><span class="muted small">updated <When d={m.updated_at} /></span></div>
                  <p style="margin:4px 0 0">{m.reason}</p>
                </div>
                <Person name={m.assignee} />
              </div>
              {m.talking_points ? <ul class="evidence">{String(m.talking_points).split('\n').map((p: string) => <li>{p}</li>)}</ul> : null}
              {ordersSince.length ? <div class="callout ok small"><strong>Ordered since contact</strong>{ordersSince.map((o) => <a href={`/orders/${o.id}`}>{o.number} ({money(o.total)}) </a>)}</div> : null}
              {m.outcome ? <p class="small"><strong>Outcome:</strong> {m.outcome}</p> : null}
              {canAct ? (
                <div class="stack" style="margin-top:8px">
                  {m.draft_body && ['to_contact', 'drafted'].includes(m.status) ? (
                    <form method="post" action={`/ai/outreach/members/${m.id}/send`} class="stack-form">
                      <label class="field">Subject<input type="text" name="subject" value={m.draft_subject} /></label>
                      <label class="field">Message<textarea name="body" style="min-height:160px">{m.draft_body}</textarea></label>
                      <div class="row"><button class="btn primary">Send email</button><span class="muted small">Goes through the contact rules and opens a conversation so the reply lands in the Sales Inbox.</span></div>
                    </form>
                  ) : null}
                  <div class="row">
                    {['to_contact', 'drafted'].includes(m.status) ? <form method="post" action={`/ai/outreach/members/${m.id}/draft`} class="inline"><button class="btn ai small">{m.draft_body ? 'Redraft' : 'Draft a message'}{llmEnabled() ? ' (Claude)' : ''}</button></form> : null}
                    <form method="post" action={`/ai/outreach/members/${m.id}/outcome`} class="row">
                      <select name="status">{['to_contact', 'contacted', 'replied', 'converted', 'skipped'].map((s) => <option value={s} selected={s === m.status}>{s.replace('_', ' ')}</option>)}</select>
                      <input type="text" name="outcome" placeholder="What happened (e.g. called, booked a seat)" style="width:280px" />
                      <button class="btn small">Record</button>
                    </form>
                    <form method="post" action={`/ai/outreach/members/${m.id}/assign`} class="row">
                      <UserSelect name="assigned_to" users={users} value={m.assigned_to} />
                      <button class="btn small">Assign</button>
                    </form>
                  </div>
                </div>
              ) : null}
            </section>
          );
        }) : <div class="card empty">This list is empty.</div>}
      </Layout>,
    );
  });

  app.post('/ai/outreach/members/:id/draft', async (c) => act(c, async () => {
    if (!allowed(c, 'outreach', 'edit')) throw new Error('Not allowed.');
    const r = await draftForMember(Number(c.req.param('id')), c.get('user'));
    return `Draft ready (${r.engine === 'claude' ? 'Claude' : 'rules engine'}). Edit before sending.`;
  }));

  app.post('/ai/outreach/members/:id/send', async (c) => {
    const f = await formData(c);
    return act(c, () => {
      if (!allowed(c, 'outreach', 'edit')) throw new Error('Not allowed.');
      const user = c.get('user');
      const m = get<any>(`SELECT * FROM outreach_members WHERE id = ?`, Number(c.req.param('id')));
      const list = get<any>(`SELECT name FROM outreach_lists WHERE id = ?`, m.list_id);
      const convId = insert('conversations', { customer_id: m.customer_id, subject: f.subject, channel: 'email', mailbox: 'sales@', status: 'open', waiting_on: 'customer', assigned_to: m.assigned_to ?? user.id, topic: 'outreach', created_at: nowIso(), next_follow_up_at: addDays(now(), 7).toISOString(), follow_up_note: `Outreach: ${list.name}` });
      const res = queueEmail({ conversationId: convId, customerId: m.customer_id, subject: f.subject, body: f.body, mode: 'manual', createdBy: user.id, commercial: true });
      if (res.status === 'blocked') {
        update('conversations', convId, { status: 'closed', closed_reason: `Not sent: ${res.reason}` });
        throw new Error(`Not sent: ${res.reason}`);
      }
      update('outreach_members', m.id, { status: 'contacted', draft_subject: f.subject, draft_body: f.body, updated_at: nowIso() });
      logActivity({ userId: user.id, entityType: 'conversation', entityId: convId, action: 'outreach_sent', detail: `Outreach (${list.name}): ${f.subject}`, customerId: m.customer_id });
      return `${transport() === 'log' ? 'Recorded (dry run — not delivered)' : 'Sent through Gmail'}. A follow-up date is set for 7 days from now.`;
    });
  });

  app.post('/ai/outreach/members/:id/outcome', async (c) => {
    const f = await formData(c);
    return act(c, () => {
      if (!allowed(c, 'outreach', 'edit')) throw new Error('Not allowed.');
      setMemberOutcome(Number(c.req.param('id')), c.get('user'), f.status, f.outcome);
      return 'Outcome recorded.';
    });
  });

  app.post('/ai/outreach/members/:id/assign', async (c) => {
    const f = await formData(c);
    return act(c, () => {
      if (!allowed(c, 'outreach', 'edit')) throw new Error('Not allowed.');
      update('outreach_members', Number(c.req.param('id')), { assigned_to: num(f.assigned_to), updated_at: nowIso() });
      return 'Assigned.';
    });
  });
}

export { rel, parseJson };
