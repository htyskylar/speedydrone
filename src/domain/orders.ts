// Orders & Cash: order amount vs money actually received, refunds, and whether the bank confirms it.
import { all, get } from '../db/db.ts';
import { addDays, now, localDate, startOfLocalDay } from '../lib/time.ts';
import { round2 } from '../lib/format.ts';
import { source, syncedThrough } from './dataHealth.ts';

export type BankState = 'matched' | 'awaiting_feed' | 'missing' | 'n/a';

/** Card payouts land ~2 days after capture; manual methods ~1 day. */
export const postingDelayDays = (method: string) => (method === 'card' ? 2 : 1);

export function paymentBankState(p: { id: number; method: string; captured_at: string }): { state: BankState; note: string } {
  const matched = get<{ id: number; posted_at: string }>(`SELECT id, posted_at FROM bank_transactions WHERE matched_payment_id = ?`, p.id);
  if (matched) return { state: 'matched', note: `Bank line posted ${localDate(matched.posted_at)}` };
  const through = syncedThrough('bank_feed');
  const expectedBy = addDays(p.captured_at, postingDelayDays(p.method)).toISOString();
  if (!through || expectedBy > through) {
    return { state: 'awaiting_feed', note: 'Not expected in the bank data yet (bank feed has not synced past the expected posting date)' };
  }
  return { state: 'missing', note: 'Should have posted by now but no matching bank line — finance check needed' };
}

export function refundBankState(r: { id: number; status: string; processed_at: string | null }): { state: BankState; note: string } {
  if (r.status !== 'processed' || !r.processed_at) return { state: 'n/a', note: 'Not processed yet' };
  const matched = get(`SELECT id FROM bank_transactions WHERE matched_refund_id = ?`, r.id);
  if (matched) return { state: 'matched', note: 'Refund seen in bank' };
  const through = syncedThrough('bank_feed');
  if (!through || addDays(r.processed_at, 2).toISOString() > through) return { state: 'awaiting_feed', note: 'Refund processed after the last bank sync' };
  return { state: 'missing', note: 'Refund processed but no bank debit found' };
}

export interface OrderMoney {
  total: number;
  paid: number;
  refunded: number;
  refundPending: number;
  net: number;
  outstanding: number;
  bank: BankState;          // worst state across payments/refunds
  flags: string[];
}

export function orderMoney(orderId: number): OrderMoney {
  const o = get<{ total: number }>(`SELECT total FROM orders WHERE id = ?`, orderId)!;
  const payments = all<{ id: number; amount: number; method: string; captured_at: string }>(`SELECT * FROM payments WHERE order_id = ? AND status = 'captured'`, orderId);
  const refunds = all<{ id: number; amount: number; status: string; processed_at: string | null; requested_at: string }>(`SELECT * FROM refunds WHERE order_id = ?`, orderId);
  const paid = round2(payments.reduce((s, p) => s + p.amount, 0));
  const refunded = round2(refunds.filter((r) => r.status === 'processed').reduce((s, r) => s + r.amount, 0));
  const refundPending = round2(refunds.filter((r) => r.status === 'requested' || r.status === 'verified').reduce((s, r) => s + r.amount, 0));
  const flags: string[] = [];
  const states: BankState[] = [];
  for (const p of payments) {
    const b = paymentBankState(p);
    states.push(b.state);
    if (b.state === 'missing') flags.push(`Payment of ${p.amount.toFixed(2)} (${p.method}) not found in bank`);
  }
  for (const r of refunds) {
    if (r.status === 'requested') flags.push(`Refund of ${r.amount.toFixed(2)} requested — needs verification`);
    if (r.status === 'verified') flags.push(`Refund of ${r.amount.toFixed(2)} verified — ready to process`);
    const b = refundBankState(r);
    if (b.state !== 'n/a') states.push(b.state);
    if (b.state === 'missing') flags.push(`Refund of ${r.amount.toFixed(2)} not seen in bank`);
  }
  if (paid < o.total - 0.01) flags.push(`Unpaid balance ${round2(o.total - paid).toFixed(2)}`);
  const bank: BankState = states.includes('missing') ? 'missing' : states.includes('awaiting_feed') ? 'awaiting_feed' : states.length ? 'matched' : 'n/a';
  return { total: o.total, paid, refunded, refundPending, net: round2(paid - refunded), outstanding: round2(Math.max(0, o.total - paid)), bank, flags };
}

export interface ChannelToday {
  key: string;
  label: string;
  orders: number;
  revenue: number;
  freshness: ReturnType<typeof source> extends infer T ? T : never;
  verdict: string;
  trustworthy: boolean;
}

/** Order channels = the online store plus one per store location, each vouched for by its own data source. */
export function orderChannels(): Array<{ key: string; label: string; locationId: number | null }> {
  return all<{ key: string; name: string; location_id: number | null; loc: string | null }>(
    `SELECT ds.key, ds.name, ds.location_id, l.name AS loc FROM data_sources ds LEFT JOIN locations l ON l.id = ds.location_id
     WHERE ds.key = 'shopify_online' OR ds.key LIKE 'shopify_pos_%' ORDER BY ds.key <> 'shopify_online', ds.id`,
  ).map((r) => ({ key: r.key, label: r.key === 'shopify_online' ? 'Online store' : r.loc ?? r.name.replace(/^Shopify POS — /, ''), locationId: r.location_id }));
}

/** Today's orders per channel, each with an honest verdict about data freshness. */
export function channelsToday(): ChannelToday[] {
  const start = startOfLocalDay().toISOString();
  const channels = orderChannels();
  return channels.map(({ key, label }) => {
    const row = get<{ n: number; rev: number }>(`SELECT COUNT(*) n, COALESCE(SUM(total),0) rev FROM orders WHERE source_key = ? AND placed_at >= ?`, key, start)!;
    const s = source(key)!;
    const trustworthy = s.fresh.state === 'fresh';
    let verdict: string;
    if (trustworthy) verdict = row.n ? `${row.n} order${row.n === 1 ? '' : 's'} today` : 'No orders yet today (data is current)';
    else if (row.n === 0) verdict = `0 orders shown — but data is not current (${s.fresh.label.toLowerCase()}). Can't conclude there were no sales.`;
    else verdict = `${row.n} shown so far — more may be missing (${s.fresh.label.toLowerCase()})`;
    return { key, label, orders: row.n, revenue: row.rev, freshness: s as any, verdict, trustworthy };
  });
}

export interface OrderRow {
  id: number;
  number: string;
  customer_id: number | null;
  customer_name: string | null;
  channel: string;
  location_code: string | null;
  fulfillment_status: string;
  total: number;
  placed_at: string;
  quote_id: number | null;
}

export function listOrders(opts: { q?: string; filter?: string; limit?: number } = {}): Array<OrderRow & { money: OrderMoney }> {
  const where: string[] = [];
  const params: unknown[] = [];
  if (opts.q) {
    where.push(`(o.number LIKE ? OR c.name LIKE ? OR c.email LIKE ?)`);
    params.push(`%${opts.q}%`, `%${opts.q}%`, `%${opts.q}%`);
  }
  if (opts.filter === 'unfulfilled') where.push(`o.fulfillment_status IN ('unfulfilled','ready_for_pickup')`);
  if (opts.filter === 'refunds') where.push(`EXISTS (SELECT 1 FROM refunds r WHERE r.order_id = o.id)`);
  const rows = all<OrderRow>(
    `SELECT o.id, o.number, o.customer_id, c.name AS customer_name, o.channel, l.code AS location_code, o.fulfillment_status, o.total, o.placed_at, o.quote_id
     FROM orders o LEFT JOIN customers c ON c.id = o.customer_id LEFT JOIN locations l ON l.id = o.location_id
     ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY o.placed_at DESC LIMIT ?`,
    ...params, opts.filter === 'finance' ? 2000 : opts.limit ?? 150,
  );
  const out = rows.map((r) => ({ ...r, money: orderMoney(r.id) }));
  if (opts.filter === 'finance') return out.filter((r) => r.money.flags.length > 0).slice(0, opts.limit ?? 150);
  return out;
}

export function financeQueue() {
  return listOrders({ filter: 'finance', limit: 100 });
}

export function unmatchedBankLines() {
  return all<{ id: number; posted_at: string; amount: number; description: string; reference: string }>(
    `SELECT * FROM bank_transactions WHERE matched_payment_id IS NULL AND matched_refund_id IS NULL ORDER BY posted_at DESC`,
  );
}

export const today = () => localDate(now());
