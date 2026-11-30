// Outreach: find people worth contacting from real records, say WHY, suggest WHAT to talk about,
// and exclude anyone we shouldn't email — with the reason shown, not hidden.
import { all, get, insert, update, run } from '../db/db.ts';
import { addDays, now, nowIso, fmtDate, dayDiff, rel } from '../lib/time.ts';
import { money } from '../lib/format.ts';
import { logActivity } from '../lib/activity.ts';
import { llmEnabled, draftOutreachEmail } from './llm.ts';
import { journeySummary } from './journey.ts';
import { getUser, type User } from '../lib/auth.ts';

export interface Segment { key: string; name: string; purpose: string; how: string }
export const SEGMENTS: Segment[] = [
  { key: 'quoted_undecided', name: 'Quoted but undecided', purpose: 'People who asked for a price and went quiet — a personal nudge with a real reason (stock, expiry, an answer to their question).', how: 'Open quote sent 7+ days ago, no order since, no reply since our last message, not already handled by Autopilot in the last/next 5 days.' },
  { key: 'training_after_purchase', name: 'Bought a drone, then asked about training', purpose: 'Owners who already trust us and have told us they want a certificate.', how: 'Has a drone order, then a later conversation about courses/certificates, and has not bought a training seat.' },
  { key: 'single_battery_owners', name: 'Base-kit owners (one battery)', purpose: 'Bought a kit with one battery 3–12 weeks ago; spare batteries or a Fly More upgrade are genuinely useful.', how: 'Order with Mini 5 Pro RC-N3 / RC 2 kit in the last 21–90 days and no battery purchase since.' },
  { key: 'ag_preseason', name: 'Ag customers before spray season', purpose: 'Farms with past ag interest who have no open opportunity — check in before budgets are set.', how: 'Agriculture segment, no open opportunity, or an opportunity closed lost more than 30 days ago.' },
];

export interface Candidate {
  customerId: number;
  name: string;
  email: string | null;
  ownerId: number | null;
  ownerName: string | null;
  reason: string;
  talkingPoints: string[];
  evidence: Array<{ label: string; href: string | null }>;
  excluded: string | null;
  journey: string;
}

function consentExclusion(c: any, marketing: boolean): string | null {
  if (c.do_not_contact) return 'Do-not-contact: asked us not to email (call only if they reach out)';
  if (c.email_consent === 'revoked') return 'Unsubscribed — no marketing email';
  if (marketing && c.email_consent !== 'granted') return `No marketing consent on file (${c.email_consent}) — phone or in-store only`;
  if (!c.email) return 'No email address';
  return null;
}
function openIssue(customerId: number): string | null {
  const r = get<any>(`SELECT o.number FROM refunds r JOIN orders o ON o.id = r.order_id WHERE o.customer_id = ? AND r.status IN ('requested','verified')`, customerId);
  if (r) return `Open refund/complaint on ${r.number} — fix that first`;
  const w = get<any>(`SELECT subject FROM conversations WHERE customer_id = ? AND status = 'open' AND waiting_on = 'us'`, customerId);
  if (w) return `Already waiting on us for a reply (“${w.subject}”) — answer that instead`;
  return null;
}

function stockLine(skuId: number): string | null {
  const rows = all<any>(`SELECT l.name, i.on_hand - i.reserved AS av FROM inventory_levels i JOIN locations l ON l.id = i.location_id WHERE i.sku_id = ? AND i.on_hand - i.reserved > 0`, skuId);
  if (!rows.length) return null;
  return `In stock: ${rows.map((r) => `${r.name} (${r.av})`).join(', ')}`;
}

export function candidates(segmentKey: string): Candidate[] {
  const out: Candidate[] = [];
  const cust = (id: number) => get<any>(`SELECT c.*, u.name AS owner_name FROM customers c LEFT JOIN users u ON u.id = c.owner_id WHERE c.id = ?`, id);
  const base = (c: any) => ({ customerId: c.id, name: c.name, email: c.email, ownerId: c.owner_id, ownerName: c.owner_name, journey: journeySummary(c.id) });

  if (segmentKey === 'quoted_undecided') {
    const quotes = all<any>(`SELECT q.*, cv.last_inbound_at, cv.last_outbound_at, cv.next_follow_up_at, cv.id AS conv_id FROM quotes q LEFT JOIN conversations cv ON cv.id = q.conversation_id
      WHERE q.status = 'sent' AND q.sent_at <= ? AND (q.valid_until IS NULL OR q.valid_until > ?)`, addDays(now(), -7).toISOString(), nowIso());
    for (const q of quotes) {
      const c = cust(q.customer_id);
      if (get(`SELECT id FROM orders WHERE customer_id = ? AND placed_at >= ?`, c.id, q.sent_at)) continue;
      if (q.last_inbound_at && q.last_inbound_at > (q.last_outbound_at ?? '')) continue; // they replied → not "undecided", it's a reply
      const lines = all<any>(`SELECT ql.*, s.id AS sid FROM quote_lines ql LEFT JOIN skus s ON s.id = ql.sku_id WHERE quote_id = ?`, q.id);
      const recentAuto = get<any>(`SELECT created_at FROM followup_decisions WHERE quote_id = ? AND status IN ('sent','approved','proposed') AND created_at >= ?`, q.id, addDays(now(), -5).toISOString());
      const soonAuto = q.follow_up_at && q.follow_up_at <= addDays(now(), 5).toISOString() && q.follow_up_at >= nowIso();
      const points = [`Quote ${q.number}: ${lines.map((l) => l.description).join(', ')} — ${money(q.total)}, valid until ${fmtDate(q.valid_until)}`];
      const st = lines[0]?.sid ? stockLine(lines[0].sid) : null;
      if (st) points.push(st);
      const firstQ = get<any>(`SELECT body FROM messages WHERE conversation_id = ? AND direction = 'in' ORDER BY sent_at LIMIT 1`, q.conv_id);
      if (firstQ) points.push(`Their original question: “${firstQ.body.split('\n')[0].slice(0, 120)}”`);
      out.push({
        ...base(c), reason: `Asked for a price ${dayDiff(q.sent_at, now())} days ago (${q.number}), ${q.follow_up_count} follow-up${q.follow_up_count === 1 ? '' : 's'}, no reply and no order.`,
        talkingPoints: points, evidence: [{ label: q.number, href: `/inbox/quotes/${q.id}` }, ...(q.conv_id ? [{ label: 'Conversation', href: `/inbox/${q.conv_id}` }] : [])],
        excluded: consentExclusion(c, false) ?? openIssue(c.id) ?? (recentAuto ? `Autopilot handled this quote ${rel(recentAuto.created_at)} — avoid double contact` : soonAuto ? `Autopilot follow-up already scheduled ${rel(q.follow_up_at)}` : null),
      });
    }
  }

  if (segmentKey === 'training_after_purchase') {
    const rows = all<any>(`SELECT DISTINCT cv.customer_id, cv.id AS conv_id, cv.created_at, cv.subject FROM conversations cv WHERE cv.topic = 'training'
      OR EXISTS (SELECT 1 FROM messages m WHERE m.conversation_id = cv.id AND m.direction = 'in' AND (m.body LIKE '%certificate%' OR m.body LIKE '%course%' OR m.body LIKE '%licen%'))`);
    const seen = new Set<number>();
    for (const r of rows) {
      if (seen.has(r.customer_id)) continue;
      const drone = get<any>(`SELECT o.id, o.number, o.placed_at, s.name FROM orders o JOIN order_lines l ON l.order_id = o.id JOIN skus s ON s.id = l.sku_id JOIN products p ON p.id = s.product_id
        WHERE o.customer_id = ? AND p.category IN ('consumer','enterprise') AND s.kind IN ('unit','bundle') AND o.placed_at < ? ORDER BY o.placed_at DESC LIMIT 1`, r.customer_id, r.created_at);
      if (!drone) continue;
      const boughtTraining = get(`SELECT 1 FROM orders o JOIN order_lines l ON l.order_id = o.id JOIN skus s ON s.id = l.sku_id WHERE o.customer_id = ? AND s.sku LIKE 'TRAIN-%'`, r.customer_id);
      if (boughtTraining) continue;
      seen.add(r.customer_id);
      const c = cust(r.customer_id);
      const said = all<any>(`SELECT body FROM messages WHERE conversation_id = ? AND direction = 'in' ORDER BY sent_at`, r.conv_id).map((m) => m.body).join(' ');
      const advanced = /real.?estate|paid|commercial|client|near (people|buildings)|advanced|business/i.test(said);
      const course = advanced ? 'Advanced RPAS Certificate Prep + Flight Review (CAD 649)' : 'Basic RPAS Ground School (CAD 299)';
      out.push({
        ...base(c), reason: `Bought ${drone.name} (${drone.number}, ${fmtDate(drone.placed_at)}), then asked about training on ${fmtDate(r.created_at)} — hasn't booked a course.`,
        talkingPoints: [`Recommend: ${course} — ${advanced ? 'they mentioned paid / near-people work' : 'hobby / recreational use'}`, 'Offer to hold a seat in the next session; mention the flight review can be done on their own drone', `Their words: “${said.split(/(?<=[.!?])\s+/).find((s: string) => /course|certificate|licen/i.test(s))?.slice(0, 140) ?? ''}”`],
        evidence: [{ label: drone.number, href: `/orders/${drone.id}` }, { label: r.subject, href: `/inbox/${r.conv_id}` }],
        excluded: consentExclusion(c, false) ?? openIssue(c.id),
      });
    }
  }

  if (segmentKey === 'single_battery_owners') {
    const rows = all<any>(`SELECT o.customer_id, o.id, o.number, o.placed_at, s.name FROM orders o JOIN order_lines l ON l.order_id = o.id JOIN skus s ON s.id = l.sku_id
      WHERE s.sku IN ('MINI5P-RCN3','MINI5P-RC2') AND o.customer_id IS NOT NULL AND o.placed_at BETWEEN ? AND ? ORDER BY o.placed_at DESC`, addDays(now(), -90).toISOString(), addDays(now(), -21).toISOString());
    const seen = new Set<number>();
    for (const r of rows) {
      if (seen.has(r.customer_id)) continue;
      seen.add(r.customer_id);
      if (get(`SELECT 1 FROM orders o JOIN order_lines l ON l.order_id = o.id JOIN skus s ON s.id = l.sku_id WHERE o.customer_id = ? AND s.sku IN ('MINI5P-BATT','MINI5P-BATT-PLUS','MINI5P-FMC-RC2','MINI5P-FMCP-RC2') AND o.placed_at >= ?`, r.customer_id, r.placed_at)) continue;
      const c = cust(r.customer_id);
      out.push({
        ...base(c), reason: `Bought ${r.name} ${dayDiff(r.placed_at, now())} days ago — that kit has one battery, and they haven't bought a spare.`,
        talkingPoints: ['Spare Intelligent Flight Battery CAD 129 (or Plus CAD 169 — note: Plus takes the aircraft over 250 g)', stockLine(get<any>(`SELECT id FROM skus WHERE sku='MINI5P-BATT'`).id) ?? 'Check stock', 'Ask how the first weeks of flying went — invite them to the free Saturday flight clinic'],
        evidence: [{ label: r.number, href: `/orders/${r.id}` }],
        excluded: consentExclusion(c, true) ?? openIssue(c.id),
      });
    }
  }

  if (segmentKey === 'ag_preseason') {
    for (const c of all<any>(`SELECT c.*, u.name AS owner_name FROM customers c LEFT JOIN users u ON u.id = c.owner_id WHERE c.segment = 'agriculture'`)) {
      const open = get<any>(`SELECT title, stage FROM opportunities WHERE customer_id = ? AND stage NOT IN ('won','lost')`, c.id);
      if (open) { out.push({ ...base(c), reason: 'Agriculture customer', talkingPoints: [], evidence: [], excluded: `Already in an active deal (“${open.title}”, ${open.stage}) — let the owner handle it` }); continue; }
      const conv = get<any>(`SELECT id, subject FROM conversations WHERE customer_id = ? ORDER BY created_at DESC LIMIT 1`, c.id);
      out.push({
        ...base(c), reason: 'Ag customer with no active opportunity — spray season budgets are being set now.',
        talkingPoints: ['Invite to the Agras demo day', 'Ask about acreage and crops for next season', 'Mention 24/36-month financing (confirm current rate sheet)'],
        evidence: conv ? [{ label: conv.subject, href: `/inbox/${conv.id}` }] : [],
        excluded: consentExclusion(c, true) ?? openIssue(c.id),
      });
    }
  }
  return out.sort((a, b) => Number(!!a.excluded) - Number(!!b.excluded));
}

export function createListFromSegment(segmentKey: string, actor: User, name?: string): number {
  const seg = SEGMENTS.find((s) => s.key === segmentKey)!;
  const listId = insert('outreach_lists', { name: name || seg.name, segment_key: segmentKey, purpose: seg.purpose, owner_id: actor.id, status: 'active', created_at: nowIso() });
  for (const c of candidates(segmentKey).filter((x) => !x.excluded)) {
    insert('outreach_members', { list_id: listId, customer_id: c.customerId, reason: c.reason, talking_points: c.talkingPoints.join('\n'), evidence: JSON.stringify(c.evidence), status: 'to_contact', assigned_to: c.ownerId ?? actor.id, updated_at: nowIso() });
  }
  logActivity({ userId: actor.id, entityType: 'outreach_list', entityId: listId, action: 'list_created', detail: `${seg.name} list created` });
  return listId;
}

export async function draftForMember(memberId: number, actor: User): Promise<{ engine: 'rules' | 'claude' }> {
  const m = get<any>(`SELECT om.*, c.name, c.email, c.id AS cid FROM outreach_members om JOIN customers c ON c.id = om.customer_id WHERE om.id = ?`, memberId);
  const staff = getUser(m.assigned_to) ?? actor;
  const firstName = m.name.split(' ')[0];
  const points: string[] = (m.talking_points ?? '').split('\n').filter(Boolean);
  let subject = `A quick note from ${staff.name.split(' ')[0]} at SpeedyDrone`;
  let body = [`Hi ${firstName},`, '', `${m.reason.replace(/\.$/, '')} — so I wanted to reach out personally.`, '', ...points.slice(0, 2).map((p) => `• ${p.replace(/^Recommend: /, '')}`), '', 'If it would help, just reply and I’ll sort it out for you.', '', staff.name.split(' ')[0]].join('\n');
  let engine: 'rules' | 'claude' = 'rules';
  if (llmEnabled()) {
    try {
      const d = await draftOutreachEmail({ staffName: staff.name, customerFirstName: firstName, reason: m.reason, talkingPoints: points.join('; '), history: journeySummary(m.cid) });
      subject = d.subject;
      body = d.body;
      engine = 'claude';
    } catch { /* keep rules draft */ }
  }
  update('outreach_members', memberId, { draft_subject: subject, draft_body: body, status: m.status === 'to_contact' ? 'drafted' : m.status, updated_at: nowIso() });
  return { engine };
}

export function setMemberOutcome(memberId: number, actor: User, status: string, outcome?: string) {
  const m = get<any>(`SELECT * FROM outreach_members WHERE id = ?`, memberId);
  update('outreach_members', memberId, { status, outcome: outcome || m.outcome, updated_at: nowIso() });
  logActivity({ userId: actor.id, entityType: 'customer', entityId: m.customer_id, action: 'outreach_outcome', detail: `Outreach: ${status}${outcome ? ` — ${outcome}` : ''}`, customerId: m.customer_id });
}

export function listStats(listId: number) {
  return get<any>(`SELECT COUNT(*) total, SUM(status='to_contact') to_contact, SUM(status='drafted') drafted, SUM(status='contacted') contacted, SUM(status='replied') replied, SUM(status='converted') converted, SUM(status='skipped') skipped FROM outreach_members WHERE list_id = ?`, listId);
}

export { run };
