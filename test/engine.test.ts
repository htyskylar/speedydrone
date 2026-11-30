// End-to-end tests of the business logic on the demo data, with the clock frozen on a Monday morning.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';

process.env.HQ_DB = ':memory:';
process.env.HQ_NOW = '2026-11-30T15:00:00.000Z'; // Monday 10:00 in Toronto
process.env.HQ_LLM = 'off';

let m: any = {};
before(async () => {
  const db = await import('../src/db/db.ts');
  const seed = await import('../src/db/seed.ts');
  seed.seed({ reset: true });
  m = {
    db,
    reply: await import('../src/ai/reply.ts'),
    fu: await import('../src/ai/followups.ts'),
    outbox: await import('../src/ai/outbox.ts'),
    orders: await import('../src/domain/orders.ts'),
    inv: await import('../src/domain/inventory.ts'),
    tasks: await import('../src/domain/tasks.ts'),
    today: await import('../src/domain/today.ts'),
    content: await import('../src/ai/content.ts'),
    insights: await import('../src/ai/insights.ts'),
    outreach: await import('../src/ai/outreach.ts'),
    journey: await import('../src/ai/journey.ts'),
    auth: await import('../src/lib/auth.ts'),
  };
  m.summary = await m.fu.runFollowups();
});

const cust = (name: string) => m.db.get(`SELECT * FROM customers WHERE name = ?`, name);
const convOf = (name: string, subjectLike = '%') => m.db.get(`SELECT cv.* FROM conversations cv JOIN customers c ON c.id = cv.customer_id WHERE c.name = ? AND cv.subject LIKE ? ORDER BY cv.created_at DESC`, name, subjectLike);
const decisionFor = (convId: number) => m.db.get(`SELECT * FROM followup_decisions WHERE conversation_id = ? AND status <> 'superseded' ORDER BY id DESC`, convId);

// ───────── reading replies
test('a vacation with a return date becomes a dated deferral, reminding the day after', () => {
  const r = m.reply.readReply("Thanks Priya, the quote looks reasonable. Our operations supervisor, Luc, is on vacation until December 8 — we'll make a decision once he's back. Please hold off until then.", '2026-11-27T19:20:00Z');
  assert.equal(r.intent, 'deferral');
  assert.equal(r.date, '2026-12-08');
  assert.equal(r.dateText, 'until December 8');
  assert.equal(r.resumeAt, '2026-12-09T14:00:00.000Z'); // Dec 9, 9:00 Toronto
});

test('a question that mentions a date still needs a person', () => {
  const r = m.reply.readReply('The purchase has to be approved at the December council meeting. Can you hold this pricing until December 15?', '2026-11-28T20:45:00Z');
  assert.equal(r.intent, 'question');
  assert.equal(r.date, '2026-12-15');
});

test('reply readings: undated deferral, declined, stop, and "bought it in August" is not an order', () => {
  assert.equal(m.reply.readReply("Thanks, I'll check dates with work and get back to you.", '2026-11-26T23:00:00Z').intent, 'deferral_undated');
  assert.equal(m.reply.readReply('We went with another dealer, no longer interested.', '2026-11-26T23:00:00Z').intent, 'declined');
  assert.equal(m.reply.readReply('Please stop emailing me.', '2026-11-26T23:00:00Z').intent, 'stop_contact');
  assert.equal(m.reply.readReply('I bought it from you in August. Is this covered by warranty?', '2026-11-26T23:00:00Z').intent, 'question');
  assert.equal(m.reply.readReply("Next month works better, we'll decide then.", '2026-11-26T23:00:00Z').date, '2026-12-01');
});

// ───────── follow-up autopilot on the seeded stories
test('customer who said "wait until <date>" gets a reminder, not a follow-up', () => {
  const cv = convOf('Michelle Fournier');
  const d = decisionFor(cv.id);
  assert.equal(d.decision, 'remind_on_date');
  assert.equal(d.status, 'applied');
  const after = m.db.get(`SELECT * FROM conversations WHERE id = ?`, cv.id);
  assert.equal(after.waiting_on, 'customer');
  assert.equal(after.next_follow_up_at, d.resume_at);
  const task = m.db.get(`SELECT * FROM tasks WHERE id = ?`, d.task_id);
  assert.equal(task.due_at, d.resume_at);
  assert.equal(task.owner_id, m.db.get(`SELECT id FROM users WHERE name = 'Priya Patel'`).id);
  assert.equal(m.db.get(`SELECT COUNT(*) n FROM outbox WHERE conversation_id = ?`, cv.id).n, 0);
});

test('customer who ordered after the quote: chase stops, order linked, opportunity won', () => {
  const cv = convOf("Kevin O'Brien");
  const d = decisionFor(cv.id);
  assert.equal(d.decision, 'stop_chasing');
  assert.equal(d.status, 'applied');
  const q = m.db.get(`SELECT * FROM quotes WHERE number = 'Q-2049'`);
  assert.equal(q.status, 'accepted');
  assert.equal(q.follow_up_at, null);
  assert.equal(m.db.get(`SELECT quote_id FROM orders WHERE number = 'SD-10422'`).quote_id, q.id);
  assert.equal(m.db.get(`SELECT stage FROM opportunities WHERE id = ?`, cv.opportunity_id).stage, 'won');
  assert.match(JSON.parse(d.evidence).join(' '), /Quoted but not ordered: Advanced RPAS/);
});

test('large B2B quote past its follow-up date gets a draft for approval that cites the quote', () => {
  const d = decisionFor(convOf('Ray Kowalski').id);
  assert.equal(d.decision, 'send_follow_up');
  assert.equal(d.status, 'proposed');
  assert.equal(d.rule_key, 'quote_follow_up_large');
  assert.match(d.draft_body, /Q-2051/);
  assert.match(d.draft_body, /well before spring/);
  assert.match(JSON.parse(d.evidence).join(' '), /promised.*rate sheet/);
});

test('small consumer quote is sent automatically inside business hours', () => {
  const cv = convOf('Chloé Dubois');
  const d = decisionFor(cv.id);
  assert.equal(d.decision, 'send_follow_up');
  assert.equal(d.status, 'sent');
  const o = m.db.get(`SELECT * FROM outbox WHERE id = ?`, d.outbox_id);
  assert.equal(o.status, 'sent');
  assert.equal(o.mode, 'auto');
  assert.equal(m.db.get(`SELECT follow_up_count FROM quotes WHERE number = 'Q-2046'`).follow_up_count, 1);
  assert.match(m.db.get(`SELECT body FROM messages WHERE conversation_id = ? ORDER BY id DESC`, cv.id).body, /Follow-up Autopilot/);
});

test('contact rules block unsubscribed and do-not-contact customers', () => {
  const ol = decisionFor(convOf('Olivia Brown').id);
  assert.equal(ol.decision, 'blocked');
  assert.match(ol.reason, /unsubscribed/i);
  const ma = decisionFor(convOf('Mateo Rossi').id);
  assert.equal(ma.decision, 'blocked');
  assert.match(ma.reason, /call instead/);
});

test('a customer asking about pickup gets a grounded reply draft, never a Vancouver pickup for a Toronto customer', () => {
  const d = decisionFor(convOf('Jordan Ellis').id);
  assert.equal(d.decision, 'reply_needed');
  assert.match(d.draft_body, /don't have an unreserved Mini 5 Pro with DJI RC 2/);
  assert.doesNotMatch(d.draft_body, /Vancouver/);
  assert.match(JSON.parse(d.evidence).join('\n'), /NOT received: PO-1042/);
});

test('the engine is idempotent', async () => {
  const again = await m.fu.runFollowups();
  assert.equal(again.created, 0);
});

test('approving a follow-up sends it and moves the quote clock forward', () => {
  const marcus = m.auth.getUser(2);
  const d = decisionFor(convOf('Ray Kowalski').id);
  m.fu.approveDecision(d.id, marcus, { body: 'Hi Ray — checking in on Q-2051. Priya' });
  assert.equal(m.db.get(`SELECT status FROM followup_decisions WHERE id = ?`, d.id).status, 'sent');
  assert.equal(m.db.get(`SELECT follow_up_count FROM quotes WHERE number = 'Q-2051'`).follow_up_count, 1);
});

test('automated emails are refused when the customer replied since our last message', () => {
  const cv = convOf('Ben Carter');
  assert.equal(m.outbox.contactGuard(cv.customer_id, { automated: true, commercial: true, conversationId: cv.id }).ok, false);
  assert.equal(m.outbox.contactGuard(cv.customer_id, { automated: false, commercial: true, conversationId: cv.id }).ok, true);
});

// ───────── money
test('order total, refund and net received are separate; bank state is honest about feed lag', () => {
  const o = m.db.get(`SELECT id FROM orders WHERE number = 'SD-10388'`);
  const money = m.orders.orderMoney(o.id);
  assert.equal(money.total, 1200);
  assert.equal(money.paid, 1200);
  assert.equal(money.refunded, 100);
  assert.equal(money.net, 1100);
  assert.equal(money.bank, 'awaiting_feed'); // refund processed after the last bank sync
  const zoe = m.orders.orderMoney(m.db.get(`SELECT id FROM orders WHERE number = 'SD-10419'`).id);
  assert.equal(zoe.bank, 'missing');
});

test('a channel with a broken feed never reports "no orders" as fact', () => {
  const van = m.orders.channelsToday().find((ch: any) => ch.key === 'shopify_pos_van');
  assert.equal(van.trustworthy, false);
  assert.match(van.verdict, /Can't conclude/);
});

// ───────── stock
test('pickup today: reserved stock and open POs do not count; stale stores say "verify"', () => {
  const sku = m.db.get(`SELECT id FROM skus WHERE sku = 'MINI5P-RC2'`).id;
  const tor = m.inv.canPickupToday(sku, m.db.get(`SELECT id FROM locations WHERE code='TOR'`).id);
  assert.equal(tor.answer, 'no');
  assert.equal(tor.states.supplier.available, true);
  assert.equal(tor.states.ordered.yes, true);
  assert.equal(tor.states.received.qty, 0);
  const van = m.inv.canPickupToday(sku, m.db.get(`SELECT id FROM locations WHERE code='VAN'`).id);
  assert.equal(van.answer, 'verify');
});

// ───────── tasks
test('approving internal work keeps the customer conversation open and flags the wait', () => {
  const marcus = m.auth.getUser(2);
  const t = m.db.get(`SELECT * FROM tasks WHERE title LIKE 'Confirm whether Toronto%'`);
  const r = m.tasks.approveTask(t.id, marcus, 'ok');
  assert.ok(r.customerStillWaiting);
  assert.equal(r.customerStillWaiting.customer, 'Jordan Ellis');
  const cv = m.db.get(`SELECT * FROM conversations WHERE id = ?`, t.entity_id);
  assert.equal(cv.status, 'open');
  assert.equal(cv.waiting_on, 'us');
  const today = m.today.todayData();
  assert.ok(today.customerWaitingAfterDone.some((w: any) => w.customer === 'Jordan Ellis'));
});

test('staff cannot approve their own task; returning requires a note', () => {
  const aisha = m.auth.getUser(9);
  const id = m.tasks.createTask({ title: 'Test count', owner_id: 9, reviewer_id: 2 }, m.auth.getUser(2));
  m.tasks.submitForReview(id, aisha, 'Counted 3');
  assert.throws(() => m.tasks.approveTask(id, aisha), /reviewer or a manager/);
  assert.throws(() => m.tasks.returnTask(id, m.auth.getUser(2), ''), /what is missing/);
});

test('Today separates overdue, unowned and undated work', () => {
  const d = m.today.todayData();
  assert.ok(d.overdue.some((i: any) => i.kind === 'refund' && /SD-10405/.test(i.title)));
  assert.ok(d.unowned.some((i: any) => /William Scott/.test(i.title)));
  assert.ok(d.undated.some((i: any) => /Emma Thompson/.test(i.title)));
});

// ───────── insights, content, outreach, journey
test('insights find the stock mismatch and turn it into an assignable task with done criteria', () => {
  m.insights.refreshInsights();
  const i = m.db.get(`SELECT * FROM ai_insights WHERE kind = 'stock_mismatch' AND title LIKE 'MINI5P-FMC-RC2%'`);
  assert.ok(i);
  const s = JSON.parse(i.suggested_task);
  assert.match(s.done_criteria, /MINI5P-FMC-RC2/);
  assert.match(s.done_criteria, /Toronto/);
  const taskId = m.insights.insightToTask(i.id, m.auth.getUser(2));
  assert.equal(m.db.get(`SELECT owner_id FROM tasks WHERE id = ?`, taskId).owner_id, 9); // Aisha, Toronto store
});

test('content: a buried answer gets a placement fix, not a blog post — and the draft moves it next to the price', async () => {
  m.content.refreshOpportunities();
  const o = m.db.get(`SELECT * FROM content_opportunities WHERE topic_key = 'fmc_batteries'`);
  assert.equal(o.recommendation, 'placement_fix');
  const { draftId } = await m.content.createDraft(o.id, m.auth.getUser(8));
  const d = m.db.get(`SELECT * FROM cms_drafts WHERE id = ?`, draftId);
  const body: string = d.proposed_body;
  assert.ok(body.indexOf('What’s in the box') < body.indexOf('## Highlights'));
  assert.match(body, /\*\*In the box:\*\* 3 batteries/);
  assert.equal(m.db.get(`SELECT COUNT(*) n FROM content_opportunities WHERE topic_key = 'fmc_vs_plus' AND recommendation = 'comparison'`).n, 1);
});

test('content measurement compares equal windows before and after publishing', () => {
  const o = m.db.get(`SELECT id FROM content_opportunities WHERE topic_key = 'rc2_vs_rcn3'`);
  const r = m.content.measure(o.id);
  assert.equal(r.questionsBefore, 7);
  assert.equal(r.questionsAfter, 2);
  assert.match(r.verdict, /down 71%/);
});

test('outreach: training interest after purchase is found; unsubscribed people are excluded with a reason', () => {
  const t = m.outreach.candidates('training_after_purchase');
  const names = t.filter((c: any) => !c.excluded).map((c: any) => c.name);
  assert.ok(names.includes('Liam Nguyen') && names.includes('Emma Thompson'));
  assert.match(t.find((c: any) => c.name === 'Liam Nguyen').talkingPoints[0], /Advanced/);
  const q = m.outreach.candidates('quoted_undecided');
  const olivia = q.find((c: any) => c.name === 'Olivia Brown');
  assert.ok(!olivia || olivia.excluded);
});

test('journey links are verifiable: form in the same session, quote in the thread, order references the quote', () => {
  const steps = m.journey.journey(cust('Liam Nguyen').id);
  const stages = steps.map((s: any) => s.stage);
  assert.deepEqual([...new Set(stages)], ['discover', 'inquire', 'quote', 'purchase', 'after_sales']);
  assert.ok(steps.find((s: any) => s.stage === 'inquire').link.includes('matches'));
  assert.ok(steps.find((s: any) => s.stage === 'purchase').link.includes('Q-2040'));
});
