// Outgoing email. Every message — typed by a person or sent by an Autopilot rule — goes through here,
// so there is one place that enforces contact rules and one record of what left the building.
// Transport: HQ_MAIL_TRANSPORT=log (default) records the email without sending anything (dry run);
// HQ_MAIL_TRANSPORT=gmail sends through the connected Gmail mailbox, in the customer's thread.
import { get, insert, update, run, all, tx } from '../db/db.ts';
import { now, nowIso, localHour, localWeekday, localDate, atLocal, addDays } from '../lib/time.ts';
import { logActivity } from '../lib/activity.ts';
import { setting, gmailConfig } from '../integrations/settings.ts';

export type Transport = 'log' | 'gmail';
export function transport(): Transport {
  return setting('HQ_MAIL_TRANSPORT') === 'gmail' ? 'gmail' : 'log';
}
export const transportLabel = () => (transport() === 'gmail' ? `Gmail (${gmailConfig().salesAddresses[0] ?? gmailConfig().account ?? 'not connected'})` : 'dry run — nothing leaves HQ');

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
  if (transport() === 'gmail' && !gmailConfig().connected) return { ok: false, reason: 'Sending is set to Gmail but Gmail is not connected' };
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

export interface QueueResult { outboxId: number; status: 'sent' | 'queued' | 'sending' | 'blocked'; reason?: string; scheduledFor?: string }

export function queueEmail(q: QueueInput): QueueResult {
  const c = get<{ email: string | null }>(`SELECT email FROM customers WHERE id = ?`, q.customerId);
  const guard = contactGuard(q.customerId, { automated: q.mode === 'auto', commercial: q.commercial ?? true, conversationId: q.conversationId });
  const base = {
    conversation_id: q.conversationId, customer_id: q.customerId, to_addr: c?.email ?? '(none)', subject: q.subject, body: q.body,
    mode: q.mode, rule_key: q.ruleKey ?? null, created_by: q.createdBy ?? null, created_at: nowIso(), decision_id: q.decisionId ?? null, transport: transport(),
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
  return { outboxId: id, status: deliver(id) };
}

/** Hand one queued email to the transport. Dry run completes now; Gmail sends in the background. */
function deliver(outboxId: number): 'sent' | 'sending' {
  const o = get<any>(`SELECT * FROM outbox WHERE id = ?`, outboxId);
  if (!o || o.status !== 'queued') return 'sent';
  if (transport() === 'gmail') {
    update('outbox', outboxId, { status: 'sending', transport: 'gmail' });
    void sendPending();
    return 'sending';
  }
  recordDelivered(o, null);
  return 'sent';
}

/** Write the sent email onto the conversation and close the loop on the decision that produced it. */
function recordDelivered(o: any, external: { id: string; threadId: string } | null) {
  tx(() => {
    update('outbox', o.id, { status: 'sent', sent_at: nowIso(), external_id: external?.id ?? null });
    if (o.conversation_id) {
      insert('messages', {
        conversation_id: o.conversation_id, direction: 'out', author_user_id: o.created_by, from_addr: gmailConfig().salesAddresses[0] ?? 'sales@', to_addr: o.to_addr,
        subject: o.subject, body: o.body + (o.mode === 'auto' ? '\n\n[Sent by Follow-up Autopilot]' : ''), sent_at: nowIso(), status: 'sent', external_id: external?.id ?? null,
      });
      run(`UPDATE conversations SET last_outbound_at = ?, waiting_on = 'customer', gmail_thread_id = COALESCE(gmail_thread_id, ?) WHERE id = ?`, nowIso(), external?.threadId ?? null, o.conversation_id);
    }
    logActivity({ userId: o.created_by, entityType: o.conversation_id ? 'conversation' : 'customer', entityId: o.conversation_id ?? o.customer_id, action: o.mode === 'auto' ? 'email_auto_sent' : 'email_sent', detail: `${o.subject}${external ? '' : ' (dry run)'}`, customerId: o.customer_id });
    if (o.decision_id) run(`UPDATE followup_decisions SET status = 'sent', outbox_id = ? WHERE id = ?`, o.id, o.decision_id);
  });
}

let sending: Promise<void> | null = null;
/** Send everything marked 'sending' through Gmail. Safe to call repeatedly. */
export function sendPending(): Promise<void> {
  if (sending) return sending;
  sending = (async () => {
    const { sendViaGmail } = await import('../integrations/gmail.ts');
    for (const o of all<any>(`SELECT * FROM outbox WHERE status = 'sending' ORDER BY id`)) {
      try {
        const r = await sendViaGmail({ conversationId: o.conversation_id, to: o.to_addr, subject: o.subject, body: o.body });
        recordDelivered(o, r);
      } catch (e: any) {
        update('outbox', o.id, { status: 'failed', block_reason: `Gmail send failed: ${String(e?.message ?? e).slice(0, 300)}` });
      }
    }
  })().finally(() => { sending = null; });
  return sending;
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
  if (all(`SELECT id FROM outbox WHERE status = 'sending' LIMIT 1`).length) void sendPending();
  return { sent, blocked };
}

export function cancelQueued(outboxId: number, reason: string) {
  run(`UPDATE outbox SET status = 'cancelled', block_reason = ? WHERE id = ? AND status = 'queued'`, reason, outboxId);
}
