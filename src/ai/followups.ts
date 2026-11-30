// Follow-up Autopilot: for every open sales conversation decide — follow up now, wait for a date
// the customer gave, stop because they ordered, or hand to a person because they asked something.
// Internal, reversible actions (reminders, stopping a chase) can be applied automatically;
// customer-facing emails are drafted for approval unless a rule explicitly allows auto-send.
import { all, get, insert, update, run, tx } from '../db/db.ts';
import { addDays, now, nowIso, fmtDate, fmtLong, localDate, rel, dayDiff } from '../lib/time.ts';
import { money, parseJson } from '../lib/format.ts';
import { logActivity } from '../lib/activity.ts';
import { createTask } from '../domain/tasks.ts';
import { canPickupToday, stockBySku } from '../domain/inventory.ts';
import { readReply, type ReplyReading, INTENT_LABEL } from './reply.ts';
import { queueEmail, contactGuard, cancelQueued, transport } from './outbox.ts';
import { llmEnabled, classifyLatestReply, draftFollowUpEmail, type ThreadMessage } from './llm.ts';
import { getUser, type User } from '../lib/auth.ts';

export type Mode = 'suggest' | 'draft' | 'auto_send' | 'auto_apply';
export interface Rule { id: number; key: string; name: string; description: string; enabled: number; mode: Mode; params: Record<string, any> }

export const DEFAULT_RULES: Array<Omit<Rule, 'id'>> = [
  { key: 'stop_on_order', name: 'Stop chasing when the customer orders', description: 'If the customer places an order containing a quoted item after the quote was sent, stop follow-ups, link the order to the quote and mark the opportunity won.', enabled: 1, mode: 'auto_apply', params: { match_window_days: 45 } },
  { key: 'respect_deferral', name: 'Wait when the customer gives a date', description: 'If the latest customer message asks us to wait until a date ("back on December 8"), pause follow-ups and remind the owner on that date.', enabled: 1, mode: 'auto_apply', params: {} },
  { key: 'reply_needed', name: 'Customer asked something — a person replies', description: 'If the customer wrote last and asked a question, never send an automated follow-up; prepare the facts and a reply draft for the owner.', enabled: 1, mode: 'draft', params: { suggest_owner: true } },
  { key: 'quote_follow_up_small', name: 'Quote follow-up — consumer quotes up to CAD 5,000', description: 'When the follow-up date passes with no reply, send a short follow-up that references the quote. Sends automatically inside business hours if every contact rule passes.', enabled: 1, mode: 'auto_send', params: { max_total: 5000, repeat_every_days: 7, max_follow_ups: 3 } },
  { key: 'quote_follow_up_large', name: 'Quote follow-up — larger and B2B quotes', description: 'Same trigger, but the draft goes to the owner for approval. Bigger deals deserve a human touch.', enabled: 1, mode: 'draft', params: { repeat_every_days: 7, max_follow_ups: 4 } },
  { key: 'general_follow_up', name: 'Follow-up on conversations without a quote', description: 'When a scheduled follow-up date passes on a conversation with no open quote, draft a check-in for the owner.', enabled: 1, mode: 'draft', params: { repeat_every_days: 7, max_follow_ups: 2 } },
  { key: 'expired_quote', name: 'Quote expired — ask the owner to re-quote or close', description: 'Never chase an expired quote automatically; flag it so the owner re-quotes or closes the opportunity.', enabled: 1, mode: 'suggest', params: {} },
];

export function ensureRules() {
  for (const r of DEFAULT_RULES) {
    if (!get(`SELECT id FROM followup_rules WHERE key = ?`, r.key)) insert('followup_rules', { ...r, params: JSON.stringify(r.params) });
  }
}
export function rules(): Record<string, Rule> {
  ensureRules();
  return Object.fromEntries(all<any>(`SELECT * FROM followup_rules ORDER BY id`).map((r) => [r.key, { ...r, params: parseJson(r.params, {}) }]));
}

export type Decision = 'send_follow_up' | 'remind_on_date' | 'stop_chasing' | 'reply_needed' | 'blocked';
export const DECISION_LABEL: Record<Decision, string> = {
  send_follow_up: 'Follow up now', remind_on_date: 'Wait — remind on date', stop_chasing: 'Stop chasing', reply_needed: 'Customer needs a reply', blocked: 'Blocked by contact rules',
};

interface Ctx {
  conv: any;
  customer: any;
  owner: User | undefined;
  thread: Array<{ id: number; direction: 'in' | 'out' | 'note'; body: string; sent_at: string; author: string | null }>;
  quote: any | null;
  quoteLines: Array<{ sku_id: number; description: string; qty: number }>;
}

export interface Candidate {
  conversationId: number;
  quoteId: number | null;
  decision: Decision;
  reason: string;
  evidence: string[];
  evidenceMessageId: number | null;
  resumeAt: string | null;
  draft: { subject: string; body: string } | null;
  ruleKey: string;
  engine: 'rules' | 'claude';
  fingerprint: string;
  orderId?: number;
  reading?: ReplyReading;
}

function loadCtx(convId: number): Ctx | null {
  const conv = get<any>(`SELECT * FROM conversations WHERE id = ?`, convId);
  if (!conv) return null;
  const customer = get<any>(`SELECT * FROM customers WHERE id = ?`, conv.customer_id);
  const thread = all<any>(`SELECT m.id, m.direction, m.body, m.sent_at, u.name AS author FROM messages m LEFT JOIN users u ON u.id = m.author_user_id WHERE m.conversation_id = ? AND m.status = 'sent' ORDER BY m.sent_at, m.id`, convId);
  const quote = get<any>(`SELECT * FROM quotes WHERE (conversation_id = ? OR (customer_id = ? AND conversation_id IS NULL)) AND status = 'sent' ORDER BY sent_at DESC LIMIT 1`, convId, conv.customer_id) ?? null;
  const quoteLines = quote ? all<any>(`SELECT sku_id, description, qty FROM quote_lines WHERE quote_id = ?`, quote.id) : [];
  const owner = getUser(conv.assigned_to ?? customer.owner_id);
  return { conv, customer, owner, thread, quote, quoteLines };
}

const first = (name: string) => name.split(' ')[0];
/** Which store region a city belongs to (so we never offer a Toronto customer a Vancouver pickup). */
const metro = (city?: string | null) => (/vancouver|burnaby|surrey|richmond|victoria|kelowna/i.test(city ?? '') ? 'west' : /calgary|edmonton|winnipeg|saskatoon|rosetown|regina/i.test(city ?? '') ? 'prairies' : 'east');
/** The message without greeting/sign-off lines, for one-line summaries. */
export const meaningful = (body: string) => body.split('\n').map((l) => l.trim()).filter((l) => l && !/^(hi|hello|hey|bonjour|dear)\b[^.?!]*,?$/i.test(l) && !/^(thanks|thank you|cheers|regards|best)[,!.]?$/i.test(l) && !/^[—–-]/.test(l)).join(' ');
const ruleLabel = (r: Rule) => `${r.name} (${r.mode === 'auto_send' ? 'sends automatically' : r.mode === 'auto_apply' ? 'applies automatically' : r.mode === 'draft' ? 'draft for approval' : 'suggestion only'})`;

/** An order that proves the customer bought what was quoted (or what they asked about). */
export function findMatchingOrder(ctx: Ctx, windowDays = 45): { order: any; matched: string[]; notOrdered: string[]; evidence: string } | null {
  const since = ctx.quote?.sent_at ?? ctx.conv.created_at;
  const skuIds = ctx.quote ? ctx.quoteLines.map((l) => l.sku_id) : ctx.conv.product_sku_id ? [ctx.conv.product_sku_id] : [];
  const orders = all<any>(`SELECT * FROM orders WHERE customer_id = ? AND placed_at >= ? AND placed_at <= ? AND status <> 'cancelled' ORDER BY placed_at`, ctx.conv.customer_id, since, addDays(since, windowDays).toISOString());
  for (const o of orders) {
    if (ctx.quote && o.quote_id === ctx.quote.id) return { order: o, matched: ctx.quoteLines.map((l) => l.description), notOrdered: [], evidence: `Order ${o.number} references quote ${ctx.quote.number}` };
    const lines = all<{ sku_id: number }>(`SELECT sku_id FROM order_lines WHERE order_id = ?`, o.id).map((l) => l.sku_id);
    const hit = skuIds.filter((s) => lines.includes(s));
    if (hit.length) {
      const matched = ctx.quote ? ctx.quoteLines.filter((l) => hit.includes(l.sku_id)).map((l) => l.description) : [get<any>('SELECT name FROM skus WHERE id=?', hit[0]).name];
      const notOrdered = ctx.quote ? ctx.quoteLines.filter((l) => !hit.includes(l.sku_id)).map((l) => l.description) : [];
      return { order: o, matched, notOrdered, evidence: `Same customer (${ctx.customer.email}) ordered ${matched.join(', ')} in ${o.number}, ${dayDiff(since, o.placed_at)} days after ${ctx.quote ? `quote ${ctx.quote.number} was sent` : 'the inquiry'}` };
    }
  }
  return null;
}

function suggestOwner(ctx: Ctx): User | undefined {
  if (ctx.owner) return ctx.owner;
  const seg = ctx.customer.segment;
  const byEmail = (p: string) => get<User>(`SELECT * FROM users WHERE email LIKE ? AND active = 1`, `${p}@%`);
  const demo = ['agriculture', 'enterprise', 'public_safety'].includes(seg) ? byEmail('priya') : /Vancouver|Burnaby|Surrey|Victoria|Calgary|Richmond|Kelowna|Edmonton/.test(ctx.customer.city ?? '') ? byEmail('sofia') : byEmail('daniel');
  // live data: any active salesperson (least busy first), else a manager/owner
  return demo ?? get<User>(`SELECT u.* FROM users u WHERE u.active = 1 AND u.role = 'sales' ORDER BY (SELECT COUNT(*) FROM conversations cv WHERE cv.assigned_to = u.id AND cv.status = 'open') LIMIT 1`)
    ?? get<User>(`SELECT * FROM users WHERE active = 1 AND role IN ('manager','owner') ORDER BY role = 'manager' DESC LIMIT 1`);
}

/** Facts HQ can vouch for, to ground a reply (stock, refunds, finished internal checks, handbook). */
export function groundingFacts(ctx: Ctx): { facts: string[]; stockAnswer: ReturnType<typeof canPickupToday> | null } {
  const facts: string[] = [];
  let stockAnswer: ReturnType<typeof canPickupToday> | null = null;
  const lastIn = [...ctx.thread].reverse().find((m) => m.direction === 'in');
  const text = (lastIn?.body ?? '').toLowerCase();
  if (ctx.conv.product_sku_id && /(in stock|pick (it )?up|pickup|available|have .* today)/.test(text)) {
    const stores = all<{ id: number; name: string; city: string | null }>(`SELECT id, name, city FROM locations WHERE pickup = 1 ORDER BY id`);
    const mentioned = stores.find((s) => (s.city && text.includes(s.city.toLowerCase())) || text.includes(s.name.toLowerCase()));
    const locId = (mentioned ?? stores.find((s) => metro(s.city) === metro(ctx.customer.city)) ?? stores[0])?.id;
    if (locId) {
    stockAnswer = canPickupToday(ctx.conv.product_sku_id, locId);
    facts.push(`Stock: ${stockAnswer.headline}`, ...stockAnswer.reasons.map((r) => `  · ${r}`), ...stockAnswer.alternatives.map((a) => `  · Option: ${a}`));
    }
  }
  for (const t of all<any>(`SELECT title, result_note, status FROM tasks WHERE entity_type = 'conversation' AND entity_id = ? AND result_note IS NOT NULL ORDER BY updated_at DESC`, ctx.conv.id)) {
    facts.push(`Internal check (${t.status === 'done' ? 'approved' : t.status === 'in_review' ? 'submitted, awaiting review' : t.status}): “${t.title}” → ${t.result_note}`);
  }
  for (const r of all<any>(`SELECT r.*, o.number FROM refunds r JOIN orders o ON o.id = r.order_id WHERE o.customer_id = ? AND r.status IN ('requested','verified')`, ctx.conv.customer_id)) {
    const task = get<any>(`SELECT t.title, t.status, t.due_at, u.name owner FROM tasks t LEFT JOIN users u ON u.id = t.owner_id WHERE t.entity_type = 'order' AND t.entity_id = ? AND t.status <> 'cancelled' ORDER BY t.id DESC LIMIT 1`, r.order_id);
    facts.push(`Refund ${money(r.amount)} on ${r.number}: ${r.status}${task ? ` — “${task.title}” is ${task.status.replace('_', ' ')} (owner ${task.owner}, due ${fmtDate(task.due_at)})` : ' — no one is assigned to verify it'}`);
  }
  if (ctx.quote) facts.push(`Open quote ${ctx.quote.number}: ${money(ctx.quote.total)}, valid until ${fmtDate(ctx.quote.valid_until)}`);
  const topicWords: Record<string, string> = { warranty: 'warranty', 'care refresh': 'warranty', return: 'returns', refund: 'returns', certificate: 'training', course: 'training', licen: 'training', compatible: 'compatibility', controller: 'compatibility', battery: 'compatibility', batteries: 'compatibility', pickup: 'operations', 'in stock': 'operations', spray: 'training' };
  const cats = new Set(Object.entries(topicWords).filter(([w]) => text.includes(w)).map(([, c]) => c));
  for (const h of all<any>(`SELECT id, title, answer FROM handbook_articles WHERE status = 'approved'`)) {
    const cat = get<any>(`SELECT category FROM handbook_articles WHERE id = ?`, h.id).category;
    if (cats.has(cat)) facts.push(`Handbook (approved): “${h.title}” — ${h.answer.slice(0, 220)}${h.answer.length > 220 ? '…' : ''}`);
  }
  return { facts, stockAnswer };
}

function composeReplyDraft(ctx: Ctx, reading: ReplyReading, grounding: ReturnType<typeof groundingFacts>, owner: User | undefined): { subject: string; body: string } {
  const name = first(ctx.customer.name);
  const sign = owner ? first(owner.name) : 'The SpeedyDrone team';
  const lines: string[] = [`Hi ${name},`, '', 'Thanks for your message.'];
  if (grounding.stockAnswer) {
    const a = grounding.stockAnswer;
    const sku = get<any>(`SELECT name FROM skus WHERE id = ?`, ctx.conv.product_sku_id)!.name;
    if (a.answer === 'yes') lines.push('', `Good news — we have the ${sku} available at our store today. I can hold one for you under your name; just confirm and bring photo ID when you pick it up.`);
    else {
      lines.push('', `Unfortunately we don't have an unreserved ${sku} at that store today, so I don't want to promise a pickup that falls through. Here's what I can offer:`);
      const opts = a.options.filter((o) => o.kind !== 'other_store' || metro(o.city) === metro(ctx.customer.city));
      for (const o of opts.slice(0, 4)) lines.push(`- ${o.text}`);
    }
  } else {
    const approved = all<any>(`SELECT result_note FROM tasks WHERE entity_type = 'conversation' AND entity_id = ? AND status = 'done' AND result_note IS NOT NULL ORDER BY completed_at DESC LIMIT 1`, ctx.conv.id)[0];
    if (approved) lines.push('', `[Based on our internal check: ${approved.result_note}]`);
    else lines.push('', '[Answer the customer’s question here — see the facts HQ found below.]');
    if (reading.dateText) lines.push('', `[They mentioned “${reading.dateText}”. Confirm what you can commit to for that date — e.g. quote validity is ${ctx.quote ? fmtDate(ctx.quote.valid_until) : 'n/a'}.]`);
  }
  lines.push('', sign);
  return { subject: `Re: ${ctx.conv.subject}`, body: lines.join('\n') };
}

/** Rule-based follow-up email built only from facts in the record. */
function composeFollowUp(ctx: Ctx, count: number): { subject: string; body: string; heads: string[] } {
  const name = first(ctx.customer.name);
  const sign = ctx.owner ? first(ctx.owner.name) : 'The SpeedyDrone team';
  const heads: string[] = [];
  const out: string[] = [`Hi ${name},`, ''];
  const items = ctx.quoteLines.map((l) => (l.qty > 1 ? `${l.qty}× ${l.description}` : l.description));
  if (ctx.quote) {
    if (count === 0) out.push(`I wanted to check in on quote ${ctx.quote.number} that I sent on ${fmtLong(ctx.quote.sent_at)} — ${listJoin(items)}.`);
    else if (count === 1) out.push(`Following up once more on quote ${ctx.quote.number} (${listJoin(items)}). I know these decisions take time.`);
    else out.push(`One last check-in on quote ${ctx.quote.number} — I'll close it on our side unless you'd like me to keep it open.`);
  } else {
    out.push(`Just checking in on your question about ${ctx.conv.subject.replace(/\?$/, '').toLowerCase()}.`);
  }
  // reference the customer's own words (verbatim, never paraphrased into a promise)
  const custMsgs = ctx.thread.filter((m) => m.direction === 'in');
  const timeline = custMsgs.map((m) => m.body.split(/(?<=[.!?])\s+/).find((s) => /\b(aiming|need|before|by|season|spring|plan|want|would like|looking)\b/i.test(s) && s.length < 140)).filter(Boolean).pop();
  if (timeline && ctx.quote && ctx.quote.total > 5000) out.push('', `You mentioned: “${timeline!.trim()}” — so I wanted to make sure you have everything you need to decide.`);
  // honest stock line: only when the quoted kit is in stock somewhere a customer can pick it up
  const mainSku = ctx.quoteLines[0]?.sku_id ?? ctx.conv.product_sku_id;
  if (mainSku) {
    const pick = stockBySku(mainSku).filter((r) => r.pickup && r.available > 0 && !r.stale).map((r) => ({ name: r.location }));
    if (pick.length && ctx.customer.segment !== 'agriculture') out.push('', `It's in stock at our ${pick.map((p) => p.name.replace(' Store', '')).join(' and ')} store if you'd like to see it in person.`);
  }
  if (ctx.quote) out.push('', `The quote is valid until ${fmtLong(ctx.quote.valid_until)}. No pressure either way — just reply if you'd like to go ahead or have any questions.`);
  else out.push('', 'Happy to help whenever you are ready — just reply to this email.');
  out.push('', sign);
  // remind the reviewer about promises made in our last email
  const lastOut = [...ctx.thread].reverse().find((m) => m.direction === 'out');
  const promise = lastOut?.body.split(/(?<=[.!?])\s+/).find((s) => /\b(i'll|i will|will (send|forward)|still waiting on|as soon as)\b/i.test(s));
  if (promise) heads.push(`Your last email promised: “${promise.trim()}” — mention it if you have an update.`);
  return { subject: ctx.quote ? `Your SpeedyDrone quote ${ctx.quote.number}` : `Re: ${ctx.conv.subject}`, body: out.join('\n'), heads };
}

function listJoin(xs: string[]) {
  if (xs.length <= 1) return xs.join('');
  return xs.slice(0, -1).join(', ') + ' and ' + xs[xs.length - 1];
}

async function readLatest(ctx: Ctx, lastIn: { body: string; sent_at: string }): Promise<{ reading: ReplyReading; engine: 'rules' | 'claude' }> {
  const reading = readReply(lastIn.body, lastIn.sent_at);
  if (!llmEnabled()) return { reading, engine: 'rules' };
  try {
    const r = await classifyLatestReply(ctx.thread as ThreadMessage[], localDate());
    const merged: ReplyReading = { ...reading, intent: r.intent, date: r.date ?? reading.date, dateText: r.date_text ?? reading.dateText, signals: [...reading.signals, `Claude: ${r.summary}`] };
    if (r.intent === 'deferral' && r.date && !reading.resumeAt) merged.resumeAt = addDays(new Date(`${r.date}T13:00:00Z`), 1).toISOString();
    return { reading: merged, engine: 'claude' };
  } catch {
    return { reading, engine: 'rules' };
  }
}

/** Decide the next step for one conversation. Pure decision — nothing is written here. */
export async function evaluate(convId: number, R = rules()): Promise<Candidate | null> {
  const ctx = loadCtx(convId);
  if (!ctx || ctx.conv.status !== 'open') return null;
  const spoken = ctx.thread.filter((m) => m.direction !== 'note');
  const last = spoken[spoken.length - 1];
  const base = { conversationId: convId, quoteId: ctx.quote?.id ?? null, evidenceMessageId: last?.id ?? null, resumeAt: null, draft: null, engine: 'rules' as const };
  const consentLine = `Contact basis: ${ctx.customer.email_consent}${ctx.customer.consent_source ? ` (${ctx.customer.consent_source})` : ''}${ctx.customer.do_not_contact ? ' · DO NOT CONTACT' : ''}`;

  // 1 — they bought it: stop chasing
  if (R.stop_on_order.enabled && (ctx.quote || ctx.conv.waiting_on === 'customer')) {
    const m = findMatchingOrder(ctx, R.stop_on_order.params.match_window_days ?? 45);
    if (m) {
      const ev = [m.evidence, `Order ${m.order.number}: ${money(m.order.total)}, placed ${fmtDate(m.order.placed_at)} (${m.order.channel})`];
      if (m.notOrdered.length) ev.push(`Quoted but not ordered: ${m.notOrdered.join(', ')} — worth a separate conversation later`);
      ev.push(`Rule: ${ruleLabel(R.stop_on_order)}`);
      return { ...base, decision: 'stop_chasing', reason: `${first(ctx.customer.name)} ordered (${m.order.number}). Stop quote follow-ups and close the chase.`, evidence: ev, ruleKey: 'stop_on_order', fingerprint: `stop:${convId}:${m.order.id}`, orderId: m.order.id };
    }
  }
  // 2 — the customer spoke last: read what they said
  if (last && last.direction === 'in') {
    const { reading, engine } = await readLatest(ctx, last);
    const gist = meaningful(last.body);
    const ev = [`Latest message from customer, ${rel(last.sent_at)}: “${gist.slice(0, 170)}${gist.length > 170 ? '…' : ''}”`, `Read as: ${INTENT_LABEL[reading.intent]}${reading.signals.length ? ` (${reading.signals.join('; ')})` : ''}`];
    if (reading.intent === 'stop_contact') {
      return { ...base, engine, reading, decision: 'blocked', reason: 'Customer asked us to stop emailing. Update their contact preference; no follow-ups.', evidence: [...ev, consentLine], ruleKey: 'reply_needed', fingerprint: `stopc:${convId}:${last.id}` };
    }
    if (reading.intent === 'declined') {
      return { ...base, engine, reading, decision: 'stop_chasing', reason: 'Customer declined. Close the opportunity as lost (record the reason) and stop follow-ups.', evidence: [...ev, `Rule: ${ruleLabel(R.reply_needed)}`], ruleKey: 'reply_needed', fingerprint: `decl:${convId}:${last.id}` };
    }
    if (reading.intent === 'deferral' && reading.resumeAt && R.respect_deferral.enabled) {
      return { ...base, engine, reading, decision: 'remind_on_date', resumeAt: reading.resumeAt, reason: `Customer asked us to wait (“${reading.dateText}”). Pause follow-ups and remind ${ctx.owner ? first(ctx.owner.name) : 'the owner'} on ${fmtLong(reading.resumeAt)}.`, evidence: [...ev, `Rule: ${ruleLabel(R.respect_deferral)}`], ruleKey: 'respect_deferral', fingerprint: `defer:${convId}:${last.id}` };
    }
    if (reading.intent === 'deferral_undated' && ctx.conv.waiting_on !== 'us') return null; // they'll come back; keep the existing date
    // question / other / undated deferral while waiting on us → a person must reply
    const owner = suggestOwner(ctx);
    const grounding = groundingFacts(ctx);
    const draft = composeReplyDraft(ctx, reading, grounding, owner);
    const evid = [...ev, ...(ctx.conv.assigned_to ? [] : [`Nobody is assigned — suggested owner: ${owner?.name ?? '—'} (${ctx.customer.segment ?? 'customer'}${ctx.customer.city ? `, ${ctx.customer.city}` : ''})`]), ...grounding.facts.map((f) => `Fact: ${f}`)];
    return { ...base, engine, reading, decision: 'reply_needed', reason: `${first(ctx.customer.name)} is waiting on us (${rel(last.sent_at)}). A person needs to answer — no automated follow-up.`, evidence: evid, draft, ruleKey: 'reply_needed', fingerprint: `reply:${convId}:${last.id}` };
  }

  // 3 — we spoke last: is a follow-up due?
  const due = ctx.conv.next_follow_up_at ?? ctx.quote?.follow_up_at ?? null;
  if (!due || due > nowIso()) return null;
  if (ctx.quote && ctx.quote.valid_until && ctx.quote.valid_until < nowIso()) {
    return { ...base, decision: 'stop_chasing', reason: `Quote ${ctx.quote.number} expired on ${fmtDate(ctx.quote.valid_until)}. Re-quote at current pricing or close the opportunity — don't chase an expired price.`, evidence: [`Follow-up was due ${fmtDate(due)}`, `Rule: ${ruleLabel(R.expired_quote)}`], ruleKey: 'expired_quote', fingerprint: `exp:${convId}:${ctx.quote.id}` };
  }
  const ruleKey = ctx.quote ? (ctx.quote.total <= (R.quote_follow_up_small.params.max_total ?? 5000) && !['agriculture', 'enterprise', 'public_safety'].includes(ctx.customer.segment) ? 'quote_follow_up_small' : 'quote_follow_up_large') : 'general_follow_up';
  const rule = R[ruleKey];
  if (!rule.enabled) return null;
  const count = ctx.quote?.follow_up_count ?? 0;
  const ev = [
    ctx.quote ? `Quote ${ctx.quote.number} (${money(ctx.quote.total)}) sent ${fmtDate(ctx.quote.sent_at)}; ${count} follow-up${count === 1 ? '' : 's'} so far` : `Scheduled follow-up: ${ctx.conv.follow_up_note ?? ctx.conv.subject}`,
    last ? `Follow-up date ${fmtDate(due)} has passed; last message was ours, ${rel(last.sent_at)} — no reply since` : `Follow-up date ${fmtDate(due)} has passed; no emails in this thread yet (${ctx.conv.channel === 'phone' ? 'phone inquiry' : ctx.conv.channel === 'walk_in' ? 'store visit' : 'logged by staff'})`,
    consentLine,
  ];
  if (count >= (rule.params.max_follow_ups ?? 3)) {
    return { ...base, decision: 'stop_chasing', reason: `${count} follow-ups with no reply. Suggest a phone call or closing the opportunity as “no response”.`, evidence: [...ev, `Rule: ${ruleLabel(rule)} — max ${rule.params.max_follow_ups}`], ruleKey, fingerprint: `max:${convId}:${count}` };
  }
  const guard = contactGuard(ctx.customer.id, { automated: false, commercial: true, conversationId: convId });
  if (!guard.ok) {
    return { ...base, decision: 'blocked', reason: `Follow-up is due, but email is not allowed: ${guard.reason}.`, evidence: [...ev, `Rule: ${ruleLabel(rule)}`], ruleKey, fingerprint: `blk:${convId}:${localDate(due)}:${count}` };
  }
  const composed = composeFollowUp(ctx, count);
  let draft = { subject: composed.subject, body: composed.body };
  let engine: 'rules' | 'claude' = 'rules';
  if (llmEnabled()) {
    try {
      const facts = [ctx.quote ? `Quote ${ctx.quote.number}: ${listJoin(ctx.quoteLines.map((l) => `${l.qty}× ${l.description}`))}, total ${money(ctx.quote.total)}, valid until ${fmtLong(ctx.quote.valid_until)}` : '', `This is follow-up #${count + 1}.`, ...composed.heads].filter(Boolean).join('\n');
      draft = await draftFollowUpEmail({ thread: ctx.thread as ThreadMessage[], facts, staffName: ctx.owner?.name ?? 'SpeedyDrone sales', customerFirstName: first(ctx.customer.name), purpose: 'Check in on an open quote with no reply since the follow-up date.' });
      engine = 'claude';
    } catch { /* keep rule draft */ }
  }
  return { ...base, engine, decision: 'send_follow_up', reason: `Follow-up date passed with no reply. ${rule.mode === 'auto_send' ? 'Rule allows automatic sending within contact rules.' : 'Draft ready for the owner to approve.'}`, evidence: [...ev, ...composed.heads.map((h) => `Heads-up: ${h}`), `Rule: ${ruleLabel(rule)}`], draft, ruleKey, fingerprint: `fu:${convId}:${count}:${localDate(due)}` };
}

// ───────────────────────── applying decisions

function supersedeOthers(convId: number, keepId: number) {
  run(`UPDATE followup_decisions SET status = 'superseded' WHERE conversation_id = ? AND id <> ? AND status = 'proposed'`, convId, keepId);
}
function cancelQueuedFor(convId: number, why: string) {
  for (const o of all<{ id: number }>(`SELECT id FROM outbox WHERE conversation_id = ? AND status = 'queued'`, convId)) cancelQueued(o.id, why);
}

function applyStop(decisionId: number, c: Candidate, actorId: number | null, lost = false) {
  const conv = get<any>(`SELECT * FROM conversations WHERE id = ?`, c.conversationId);
  tx(() => {
    if (c.orderId) {
      const order = get<any>(`SELECT * FROM orders WHERE id = ?`, c.orderId);
      if (c.quoteId) {
        update('quotes', c.quoteId, { status: 'accepted', follow_up_at: null, chase_stopped_reason: `Customer ordered ${order.number}` });
        run(`UPDATE orders SET quote_id = COALESCE(quote_id, ?), opportunity_id = COALESCE(opportunity_id, ?) WHERE id = ?`, c.quoteId, conv.opportunity_id, c.orderId);
      }
      if (conv.opportunity_id) run(`UPDATE opportunities SET stage = 'won', closed_at = COALESCE(closed_at, ?), next_step = NULL WHERE id = ? AND stage NOT IN ('won','lost')`, order.placed_at, conv.opportunity_id);
      update('conversations', c.conversationId, { waiting_on: 'none', next_follow_up_at: null, status: 'closed', closed_reason: `Ordered ${order.number}`, follow_up_note: null });
      logActivity({ userId: actorId, entityType: 'conversation', entityId: c.conversationId, action: 'chase_stopped', detail: `Autopilot: ordered ${order.number} — quote follow-ups stopped`, customerId: conv.customer_id });
    } else {
      if (c.quoteId) update('quotes', c.quoteId, { status: lost ? 'declined' : 'expired', follow_up_at: null, chase_stopped_reason: c.reason });
      if (lost && conv.opportunity_id) run(`UPDATE opportunities SET stage = 'lost', closed_at = ?, lost_reason = ? WHERE id = ? AND stage NOT IN ('won','lost')`, nowIso(), 'Customer declined', conv.opportunity_id);
      update('conversations', c.conversationId, { waiting_on: 'none', next_follow_up_at: null, status: 'closed', closed_reason: lost ? 'Customer declined' : 'Stopped chasing' });
      logActivity({ userId: actorId, entityType: 'conversation', entityId: c.conversationId, action: 'chase_stopped', detail: c.reason, customerId: conv.customer_id });
    }
    cancelQueuedFor(c.conversationId, 'Chase stopped');
    update('followup_decisions', decisionId, { status: 'applied', decided_by: actorId, decided_at: nowIso() });
    supersedeOthers(c.conversationId, decisionId);
  });
}

function applyRemind(decisionId: number, c: Candidate, actorId: number | null) {
  const conv = get<any>(`SELECT cv.*, c.name AS customer, c.owner_id AS cust_owner FROM conversations cv JOIN customers c ON c.id = cv.customer_id WHERE cv.id = ?`, c.conversationId);
  tx(() => {
    const note = `Customer asked to wait: “${c.reading?.dateText ?? fmtLong(c.resumeAt!)}”`;
    update('conversations', c.conversationId, { waiting_on: 'customer', next_follow_up_at: c.resumeAt, follow_up_note: note });
    if (c.quoteId) update('quotes', c.quoteId, { follow_up_at: c.resumeAt });
    const lastIn = get<any>(`SELECT body FROM messages WHERE id = ?`, c.evidenceMessageId);
    const taskId = createTask({
      title: `Follow up with ${conv.customer} — they asked to wait until ${fmtLong(c.reading?.date ? `${c.reading.date}T12:00:00` : c.resumeAt!)}`,
      description: `Customer wrote: “${lastIn?.body?.trim() ?? ''}”`,
      done_criteria: 'Reply referencing their timeline and the open quote. Record the outcome: ordered / new date / lost (with reason).',
      owner_id: conv.assigned_to ?? conv.cust_owner ?? null, due_at: c.resumeAt, entity_type: 'conversation', entity_id: c.conversationId, source: 'followup', source_ref: String(decisionId), priority: 'normal',
    }, null);
    cancelQueuedFor(c.conversationId, 'Customer asked to wait');
    update('followup_decisions', decisionId, { status: 'applied', task_id: taskId, decided_by: actorId, decided_at: nowIso() });
    supersedeOthers(c.conversationId, decisionId);
    logActivity({ userId: actorId, entityType: 'conversation', entityId: c.conversationId, action: 'follow_up_paused', detail: `${note} — reminder set for ${fmtDate(c.resumeAt)}`, customerId: conv.customer_id });
  });
}

/** After a follow-up email goes out, move the quote/conversation clocks forward. */
function afterFollowUpSent(c: Pick<Candidate, 'conversationId' | 'quoteId' | 'ruleKey'>, R: Record<string, Rule>) {
  const every = R[c.ruleKey]?.params.repeat_every_days ?? 7;
  const next = addDays(now(), every).toISOString();
  if (c.quoteId) run(`UPDATE quotes SET follow_up_count = follow_up_count + 1, follow_up_at = ? WHERE id = ?`, next, c.quoteId);
  run(`UPDATE conversations SET next_follow_up_at = ?, waiting_on = 'customer' WHERE id = ?`, next, c.conversationId);
}

function store(c: Candidate, status: string): number {
  return insert('followup_decisions', {
    conversation_id: c.conversationId, quote_id: c.quoteId, decision: c.decision, reason: c.reason, evidence: JSON.stringify(c.evidence),
    evidence_message_id: c.evidenceMessageId, resume_at: c.resumeAt, draft_subject: c.draft?.subject ?? null, draft_body: c.draft?.body ?? null,
    status, rule_key: c.ruleKey, engine: c.engine, fingerprint: c.fingerprint, created_at: nowIso(),
  });
}

export interface RunSummary { evaluated: number; created: number; applied: number; autoSent: number; queued: number; proposed: number; blocked: number }

/** Evaluate every open conversation and act according to each rule's mode. */
export async function runFollowups(opts: { conversationIds?: number[] } = {}): Promise<RunSummary> {
  const R = rules();
  const ids = opts.conversationIds ?? all<{ id: number }>(`SELECT id FROM conversations WHERE status = 'open'`).map((r) => r.id);
  const s: RunSummary = { evaluated: 0, created: 0, applied: 0, autoSent: 0, queued: 0, proposed: 0, blocked: 0 };
  for (const id of ids) {
    s.evaluated++;
    const c = await evaluate(id, R);
    if (!c) continue;
    if (get(`SELECT id FROM followup_decisions WHERE fingerprint = ? AND status <> 'superseded'`, c.fingerprint)) continue;
    s.created++;
    const rule = R[c.ruleKey];
    if ((c.decision === 'stop_chasing' && c.ruleKey === 'stop_on_order') || c.decision === 'remind_on_date') {
      if (rule.mode === 'auto_apply') {
        const did = store(c, 'proposed');
        if (c.decision === 'stop_chasing') applyStop(did, c, null);
        else applyRemind(did, c, null);
        s.applied++;
        continue;
      }
    }
    if (c.decision === 'send_follow_up' && rule.mode === 'auto_send' && c.draft) {
      const did = store(c, 'approved');
      supersedeOthers(c.conversationId, did);
      const conv = get<any>(`SELECT customer_id, assigned_to FROM conversations WHERE id = ?`, c.conversationId);
      const res = queueEmail({ conversationId: c.conversationId, customerId: conv.customer_id, subject: c.draft.subject, body: c.draft.body, mode: 'auto', ruleKey: c.ruleKey, createdBy: null, decisionId: did });
      update('followup_decisions', did, { outbox_id: res.outboxId });
      if (res.status === 'blocked') {
        update('followup_decisions', did, { status: 'blocked', reason: `${c.reason} Blocked: ${res.reason}` });
        s.blocked++;
      } else {
        afterFollowUpSent(c, R);
        if (res.status === 'sent') s.autoSent++;
        else s.queued++;
      }
      continue;
    }
    const did = store(c, 'proposed');
    supersedeOthers(c.conversationId, did);
    if (c.decision === 'blocked') s.blocked++;
    else s.proposed++;
  }
  return s;
}

// ───────────────────────── human actions on proposals

export function getDecision(id: number) {
  return get<any>(`SELECT * FROM followup_decisions WHERE id = ?`, id);
}

export class DecisionError extends Error {}

/** Approve a proposal: send the (possibly edited) email, apply the stop, or set up the reply. */
export function approveDecision(id: number, actor: User, edits: { subject?: string; body?: string } = {}) {
  const d = getDecision(id);
  if (!d || d.status !== 'proposed') throw new DecisionError('This proposal is no longer open.');
  const c: Candidate = {
    conversationId: d.conversation_id, quoteId: d.quote_id, decision: d.decision, reason: d.reason, evidence: parseJson(d.evidence, []), evidenceMessageId: d.evidence_message_id,
    resumeAt: d.resume_at, draft: d.draft_body ? { subject: edits.subject ?? d.draft_subject, body: edits.body ?? d.draft_body } : null, ruleKey: d.rule_key, engine: d.engine, fingerprint: d.fingerprint,
  };
  const conv = get<any>(`SELECT * FROM conversations WHERE id = ?`, d.conversation_id);
  switch (c.decision) {
    case 'send_follow_up': {
      const res = queueEmail({ conversationId: c.conversationId, customerId: conv.customer_id, subject: c.draft!.subject, body: c.draft!.body, mode: 'manual', ruleKey: c.ruleKey, createdBy: actor.id, decisionId: id });
      if (res.status === 'blocked') throw new DecisionError(`Not sent: ${res.reason}`);
      update('followup_decisions', id, { decided_by: actor.id, decided_at: nowIso(), outbox_id: res.outboxId, draft_subject: c.draft!.subject, draft_body: c.draft!.body });
      afterFollowUpSent(c, rules());
      return { message: res.status === 'sending' ? 'Follow-up is being sent through Gmail.' : transport() === 'log' ? 'Follow-up recorded (dry run — not delivered).' : 'Follow-up sent.' };
    }
    case 'stop_chasing': {
      const lost = (c.evidence.join(' ') + c.reason).includes('declined');
      applyStop(id, c, actor.id, lost);
      return { message: lost ? 'Opportunity closed as lost; follow-ups stopped.' : 'Follow-ups stopped.' };
    }
    case 'remind_on_date':
      applyRemind(id, c, actor.id);
      return { message: 'Reminder set.' };
    case 'reply_needed': {
      const owner = conv.assigned_to ?? (c.evidence.find((e) => e.startsWith('Nobody is assigned')) ? suggestOwnerId(conv) : null);
      tx(() => {
        if (!conv.assigned_to && owner) {
          update('conversations', conv.id, { assigned_to: owner });
          logActivity({ userId: actor.id, entityType: 'conversation', entityId: conv.id, action: 'assigned', detail: `Assigned to ${getUser(owner)?.name} (Autopilot suggestion)`, customerId: conv.customer_id });
        }
        if (c.draft) insert('messages', { conversation_id: conv.id, direction: 'out', author_user_id: owner ?? actor.id, subject: c.draft.subject, body: c.draft.body, sent_at: nowIso(), status: 'draft' });
        update('followup_decisions', id, { status: 'applied', decided_by: actor.id, decided_at: nowIso() });
      });
      return { message: 'Reply draft placed in the conversation for the owner to finish and send.' };
    }
    case 'blocked': {
      const taskId = createTask({ title: `Call ${get<any>('SELECT name FROM customers WHERE id=?', conv.customer_id).name} instead of emailing`, description: c.reason, done_criteria: 'Phone call made; outcome recorded on the conversation (interested / new date / lost).', owner_id: conv.assigned_to, due_at: addDays(now(), 1).toISOString(), entity_type: 'conversation', entity_id: conv.id, source: 'followup', source_ref: String(id) }, actor);
      update('followup_decisions', id, { status: 'applied', task_id: taskId, decided_by: actor.id, decided_at: nowIso() });
      return { message: 'Call task created for the owner.' };
    }
  }
  throw new DecisionError('Unknown decision');
}

function suggestOwnerId(conv: any): number | null {
  const ctx = loadCtx(conv.id);
  return ctx ? suggestOwner(ctx)?.id ?? null : null;
}

export function dismissDecision(id: number, actor: User, note?: string) {
  const d = getDecision(id);
  if (!d || !['proposed', 'approved'].includes(d.status)) throw new DecisionError('This proposal is no longer open.');
  if (d.outbox_id) cancelQueued(d.outbox_id, `Dismissed by ${actor.name}`);
  update('followup_decisions', id, { status: 'dismissed', decided_by: actor.id, decided_at: nowIso(), reason: note ? `${d.reason} — Dismissed: ${note}` : d.reason });
}

export function decisionsList(f: { status?: string; conversationId?: number } = {}) {
  const w: string[] = [];
  const p: unknown[] = [];
  if (f.status === 'open') w.push(`d.status IN ('proposed')`);
  else if (f.status) { w.push('d.status = ?'); p.push(f.status); }
  if (f.conversationId) { w.push('d.conversation_id = ?'); p.push(f.conversationId); }
  return all<any>(
    `SELECT d.*, cv.subject, c.name AS customer, c.id AS customer_id, u.name AS owner_name, q.number AS quote_number, q.total AS quote_total, du.name AS decided_by_name, o.status AS outbox_status, o.scheduled_for, o.block_reason
     FROM followup_decisions d JOIN conversations cv ON cv.id = d.conversation_id JOIN customers c ON c.id = cv.customer_id
     LEFT JOIN users u ON u.id = cv.assigned_to LEFT JOIN quotes q ON q.id = d.quote_id LEFT JOIN users du ON du.id = d.decided_by LEFT JOIN outbox o ON o.id = d.outbox_id
     ${w.length ? 'WHERE ' + w.join(' AND ') : ''} ORDER BY d.created_at DESC, d.id DESC`,
    ...p,
  ).map((d) => ({ ...d, evidence: parseJson<string[]>(d.evidence, []) }));
}
