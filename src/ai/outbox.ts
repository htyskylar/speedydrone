// Outgoing email. Every message — typed by a person or sent by an Autopilot rule — goes through here,
// so there is one place that enforces contact rules and one record of what left the building.
// Transport: HQ_MAIL_TRANSPORT=log (default) records the email without sending anything (dry run).
import { get, insert, update, run, all, tx } from '../db/db.ts';
import { now, nowIso, localHour, localWeekday, localDate, atLocal, addDays } from '../lib/time.ts';
import { logActivity } from '../lib/activity.ts';

export const TRANSPORT = process.env.HQ_MAIL_TRANSPORT ?? 'log';

export interface Guard { ok: boolean; reason?: string }

/** Rules every outgoing sales email must pass. `automated` adds the stricter Autopilot checks. */
export function contactGuard(customerId: number, opts: { automated: boolean; commercial: boolean; conversationId?: number | null }): Guard {
  const c = get<{ email: string | null; email_consent: string; do_not_contact: number; name: string }>(`SELECT email, email_consent, do_not_contact, name FROM customers WHERE id = ?`, customerId);
  if (!c) return { ok: false, reason: 'Customer not found' };
  if (!c.email) return { ok: false, reason: 'No email address on file' };
  if (c.do_not_contact) return { ok: false, reason: 'Customer asked not to be emailed (do-not-contact) — call instead' };
  if (opts.commercial && c.email_consent === 'revoked') return { ok: false, reason: 'Customer unsubscribed (consent revoked) — no commercial emails' };
  if (opts.automated) {
    if (c.email_consent === 'unknown') return { ok: false, reason: 'Consent unknown — automated emails need a recorded consent basis' };
    const openIssue = get<{ n: number }>(
      `SELECT COUNT(*) n FROM refunds r JOIN orders o ON o.id = r.order_id WHERE o.customer_id = ? AND r.status IN ('requested','verified')`, customerId,
    )!.n;
    if (openIssue) return { ok: false, reason: 'Customer has an open refund/complaint — no automated sales emails' };
    if (opts.conversationId) {
      const lastIn = get<{ last_inbound_at: string | null; last_outbound_at: string | null }>(`SELECT last_inbound_at, last_outbound_at FROM conversations WHERE id = ?`, opts.conversationId);
      if (lastIn?.last_inbound_at && (!lastIn.last_outbound_at || lastIn.last_inbound_at > lastIn.last_outbound_at)) {
        return { ok: false, reason: 'Customer replied since our last message — a person must answer' };
      }
    }
  }
  return { ok: true };
}

/** Business hours for automated sends: Mon–Fri 9:00–18:00 local. */
export function inBusinessHours(d = now()): boolean {
  const wd = localWeekday(d);
  const h = localHour(d);
  return wd >= 1 && wd <= 5 && h >= 9 && h < 18;
}
export function nextBusinessMorning(d = now()): Date {
  for (let i = 0; i < 8; i++) {
    const cand = atLocal(localDate(addDays(d, i)), 9, 30);
    if (cand > d && inBusinessHours(cand)) return cand;
  }
  return addDays(d, 1);
}

export interface QueueInput {
  conversationId: number | null;
  customerId: number;
  subject: string;
  body: string;
  mode: 'manual' | 'auto';
  ruleKey?: string | null;
  createdBy?: number | null;
  decisionId?: number | null;
  commercial?: boolean;
  /** For auto mode: only send inside business hours (queue otherwise). */
  respectHours?: boolean;
}

export interface QueueResult { outboxId: number; status: 'sent' | 'queued' | 'blocked'; reason?: string; scheduledFor?: string }

export function queueEmail(q: QueueInput): QueueResult {
  const c = get<{ email: string | null }>(`SELECT email FROM customers WHERE id = ?`, q.customerId);
  const guard = contactGuard(q.customerId, { automated: q.mode === 'auto', commercial: q.commercial ?? true, conversationId: q.conversationId });
  const base = {
    conversation_id: q.conversationId, customer_id: q.customerId, to_addr: c?.email ?? '(none)', subject: q.subject, body: q.body,
    mode: q.mode, rule_key: q.ruleKey ?? null, created_by: q.createdBy ?? null, created_at: nowIso(), decision_id: q.decisionId ?? null, transport: TRANSPORT,
  };
  if (!guard.ok) {
    const id = insert('outbox', { ...base, status: 'blocked', block_reason: guard.reason });
    return { outboxId: id, status: 'blocked', reason: guard.reason };
  }
  if (q.mode === 'auto' && q.respectHours !== false && !inBusinessHours()) {
    const when = nextBusinessMorning().toISOString();
    const id = insert('outbox', { ...base, status: 'queued', scheduled_for: when });
    return { outboxId: id, status: 'queued', scheduledFor: when };
  }
  const id = insert('outbox', { ...base, status: 'queued', scheduled_for: nowIso() });
  deliver(id);
  return { outboxId: id, status: 'sent' };
}

/** Hand one queued email to the transport and record it on the conversation. */
function deliver(outboxId: number) {
  const o = get<any>(`SELECT * FROM outbox WHERE id = ?`, outboxId);
  if (!o || o.status !== 'queued') return;
  tx(() => {
    // TRANSPORT === 'log': dry run — the email is recorded but nothing leaves the system.
    update('outbox', outboxId, { status: 'sent', sent_at: nowIso() });
    if (o.conversation_id) {
      insert('messages', {
        conversation_id: o.conversation_id, direction: 'out', author_user_id: o.created_by, from_addr: 'sales@speedydrone.example', to_addr: o.to_addr,
        subject: o.subject, body: o.body + (o.mode === 'auto' ? '\n\n[Sent by Follow-up Autopilot]' : ''), sent_at: nowIso(), status: 'sent',
      });
      run(`UPDATE conversations SET last_outbound_at = ?, waiting_on = 'customer' WHERE id = ?`, nowIso(), o.conversation_id);
    }
    logActivity({ userId: o.created_by, entityType: o.conversation_id ? 'conversation' : 'customer', entityId: o.conversation_id ?? o.customer_id, action: o.mode === 'auto' ? 'email_auto_sent' : 'email_sent', detail: `${o.subject}${TRANSPORT === 'log' ? ' (dry run)' : ''}`, customerId: o.customer_id });
    if (o.decision_id) run(`UPDATE followup_decisions SET status = 'sent', outbox_id = ? WHERE id = ?`, outboxId, o.decision_id);
  });
}

/** Send queued emails whose time has come — re-checking the rules, because things change overnight. */
export function processOutbox(): { sent: number; blocked: number } {
  let sent = 0;
  let blocked = 0;
  for (const o of all<any>(`SELECT * FROM outbox WHERE status = 'queued' AND scheduled_for <= ?`, nowIso())) {
    if (o.mode === 'auto' && !inBusinessHours()) continue;
    const guard = contactGuard(o.customer_id, { automated: o.mode === 'auto', commercial: true, conversationId: o.conversation_id });
    if (!guard.ok) {
      update('outbox', o.id, { status: 'cancelled', block_reason: `Cancelled at send time: ${guard.reason}` });
      if (o.decision_id) run(`UPDATE followup_decisions SET status = 'superseded' WHERE id = ?`, o.decision_id);
      blocked++;
      continue;
    }
    deliver(o.id);
    sent++;
  }
  return { sent, blocked };
}

export function cancelQueued(outboxId: number, reason: string) {
  run(`UPDATE outbox SET status = 'cancelled', block_reason = ? WHERE id = ? AND status = 'queued'`, reason, outboxId);
}
