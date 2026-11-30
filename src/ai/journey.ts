// Customer journey: first discovery → inquiry → quote → purchase → after-sales, built ONLY from
// links we can prove (same session, same email, record references). Every step says how it is linked.
import { all, get } from '../db/db.ts';
import { money, truncate } from '../lib/format.ts';
import { fmtDate } from '../lib/time.ts';

export type Stage = 'discover' | 'inquire' | 'quote' | 'purchase' | 'after_sales';
export const STAGE_LABEL: Record<Stage, string> = { discover: 'Discover', inquire: 'Inquire', quote: 'Quote', purchase: 'Purchase', after_sales: 'After-sales' };

export interface JourneyStep {
  at: string;
  stage: Stage;
  title: string;
  detail: string;
  href: string | null;
  link: string;              // how this step is tied to the customer
  strength: 'verified' | 'inferred';
}

export function journey(customerId: number): JourneyStep[] {
  const c = get<{ email: string; name: string }>(`SELECT email, name FROM customers WHERE id = ?`, customerId);
  if (!c) return [];
  const steps: JourneyStep[] = [];
  for (const s of all<any>(`SELECT * FROM web_sessions WHERE customer_id = ? ORDER BY started_at`, customerId)) {
    const pages = all<{ path: string }>(`SELECT path FROM pageviews WHERE session_id = ? ORDER BY viewed_at`, s.id).map((p) => p.path);
    steps.push({ at: s.started_at, stage: 'discover', title: `Website visit from ${s.source}${s.medium && s.medium !== '(none)' ? ` / ${s.medium}` : ''}`, detail: `Landed on ${s.landing_path}${pages.length > 1 ? ` → ${pages.slice(1).join(' → ')}` : ''}`, href: '/visitors', link: s.link_evidence ?? 'Session linked to customer', strength: 'verified' });
  }
  for (const f of all<any>(`SELECT * FROM form_submissions WHERE customer_id = ? ORDER BY submitted_at`, customerId)) {
    steps.push({ at: f.submitted_at, stage: 'inquire', title: `${f.form} form on ${f.path}`, detail: `“${f.message}”`, href: f.conversation_id ? `/inbox/${f.conversation_id}` : null, link: f.email?.toLowerCase() === c.email?.toLowerCase() ? `Email on the form matches ${c.email}` : 'Matched manually', strength: 'verified' });
  }
  for (const cv of all<any>(`SELECT cv.*, (SELECT body FROM messages m WHERE m.conversation_id = cv.id AND m.direction = 'in' ORDER BY sent_at LIMIT 1) AS first_in FROM conversations cv WHERE cv.customer_id = ? ORDER BY cv.created_at`, customerId)) {
    const after = all<any>(`SELECT 1 FROM orders WHERE customer_id = ? AND placed_at < ?`, customerId, cv.created_at).length > 0 && ['after_sales', 'training', 'warranty', 'price_match'].includes(cv.topic);
    const viaForm = get(`SELECT id FROM form_submissions WHERE conversation_id = ?`, cv.id);
    if (viaForm) continue; // already shown as the form step
    steps.push({ at: cv.created_at, stage: after ? 'after_sales' : 'inquire', title: `${cv.channel === 'phone' ? 'Phone call' : cv.channel === 'walk_in' ? 'Store visit' : 'Email'}: ${cv.subject}`, detail: cv.first_in ? `“${truncate(cv.first_in.split('\n').filter((l: string) => l.trim() && !/^(hi|hello|hey)\b[^.?!]*,?$/i.test(l.trim())).join(' '), 160)}”` : 'Logged by staff', href: `/inbox/${cv.id}`, link: cv.channel === 'email' || cv.channel === 'web_form' ? `Sent from ${c.email}` : 'Logged by staff on the customer record', strength: 'verified' });
  }
  for (const q of all<any>(`SELECT * FROM quotes WHERE customer_id = ? AND sent_at IS NOT NULL ORDER BY sent_at`, customerId)) {
    steps.push({ at: q.sent_at, stage: 'quote', title: `Quote ${q.number} sent — ${money(q.total)}`, detail: `Status: ${q.status}${q.chase_stopped_reason ? ` · ${q.chase_stopped_reason}` : ''}`, href: `/inbox/quotes/${q.id}`, link: q.conversation_id ? 'Sent in the customer’s email thread' : 'Created on the customer record', strength: 'verified' });
  }
  for (const o of all<any>(`SELECT o.*, q.number AS qn FROM orders o LEFT JOIN quotes q ON q.id = o.quote_id WHERE o.customer_id = ? ORDER BY o.placed_at`, customerId)) {
    let link = o.channel === 'store' ? 'Store sale on the customer account' : `Checkout email ${c.email}`;
    let strength: JourneyStep['strength'] = 'verified';
    if (o.qn) link = `Order references quote ${o.qn}`;
    const items = all<{ name: string }>(`SELECT s.name FROM order_lines l JOIN skus s ON s.id = l.sku_id WHERE l.order_id = ?`, o.id).map((r) => r.name);
    steps.push({ at: o.placed_at, stage: 'purchase', title: `Order ${o.number} — ${money(o.total)}`, detail: items.join(', '), href: `/orders/${o.id}`, link, strength });
    for (const r of all<any>(`SELECT * FROM refunds WHERE order_id = ?`, o.id)) {
      steps.push({ at: r.requested_at, stage: 'after_sales', title: `Refund ${r.status}: ${money(r.amount)}`, detail: r.reason ?? '', href: `/orders/${o.id}`, link: `On order ${o.number}`, strength: 'verified' });
    }
  }
  return steps.sort((a, b) => a.at.localeCompare(b.at));
}

/** Short one-line story, e.g. "Google → product page → form → quote → store purchase → asked about training". */
export function journeySummary(customerId: number): string {
  const s = journey(customerId);
  if (!s.length) return 'No linked activity yet';
  return s.map((x) => x.stage === 'discover' ? x.title.replace('Website visit from ', '') : x.stage === 'purchase' ? 'purchase' : x.stage === 'quote' ? 'quote' : x.stage === 'after_sales' ? 'after-sales' : 'inquiry')
    .filter((v, i, arr) => v !== arr[i - 1]).join(' → ');
}

export function firstTouch(customerId: number): string | null {
  const s = journey(customerId)[0];
  return s ? `${STAGE_LABEL[s.stage]} · ${s.title} · ${fmtDate(s.at)}` : null;
}
