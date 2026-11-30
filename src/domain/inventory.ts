// Inventory: stock by SKU × location, and the difference between
// "supplier has it", "we ordered it" and "the store has received it".
import { all, get } from '../db/db.ts';
import { fmtDate, rel, addDays, now } from '../lib/time.ts';
import { source } from './dataHealth.ts';

export interface StockRow {
  location_id: number;
  code: string;
  location: string;
  pickup: number;
  on_hand: number;
  reserved: number;
  available: number;
  reserved_note: string | null;
  synced_at: string | null;
  stale: boolean;
}

/** Which data source vouches for stock at a location (store POS feeds also carry store stock). */
function stockSourceKey(code: string) {
  // a store whose POS feed also carries its stock (demo: Vancouver) is only as fresh as that feed
  const pos = get<{ key: string }>(`SELECT key FROM data_sources WHERE key = ? AND feeds LIKE '%Inventory%'`, `shopify_pos_${code.toLowerCase()}`);
  return pos?.key ?? 'shopify_inventory';
}

export function stockBySku(skuId: number): StockRow[] {
  return all<Omit<StockRow, 'available' | 'stale'>>(
    `SELECT l.id AS location_id, l.code, l.name AS location, l.pickup, COALESCE(i.on_hand,0) on_hand, COALESCE(i.reserved,0) reserved, i.reserved_note, i.synced_at
     FROM locations l LEFT JOIN inventory_levels i ON i.location_id = l.id AND i.sku_id = ? ORDER BY l.id`,
    skuId,
  ).map((r) => {
    const src = source(stockSourceKey(r.code));
    return { ...r, available: Math.max(0, r.on_hand - r.reserved), stale: !!src && src.fresh.state !== 'fresh' };
  });
}

export interface PipelineLine {
  po_id: number;
  number: string;
  supplier: string;
  status: string;
  ship_to: string;
  ship_to_id: number;
  ordered_at: string | null;
  expected_at: string | null;
  qty_ordered: number;
  qty_received: number;
  qty_open: number;
}

export function openPoLines(skuId: number): PipelineLine[] {
  return all<PipelineLine>(
    `SELECT po.id AS po_id, po.number, s.name AS supplier, po.status, l.name AS ship_to, l.id AS ship_to_id, po.ordered_at, po.expected_at,
            pl.qty_ordered, COALESCE((SELECT SUM(rl.qty_received) FROM receipt_lines rl WHERE rl.po_line_id = pl.id),0) AS qty_received,
            pl.qty_ordered - COALESCE((SELECT SUM(rl.qty_received) FROM receipt_lines rl WHERE rl.po_line_id = pl.id),0) AS qty_open
     FROM po_lines pl JOIN purchase_orders po ON po.id = pl.po_id JOIN suppliers s ON s.id = po.supplier_id LEFT JOIN locations l ON l.id = po.ship_to_location_id
     WHERE pl.sku_id = ? AND po.status IN ('draft','ordered','partial') ORDER BY po.expected_at`,
    skuId,
  ).filter((l) => l.qty_open > 0);
}

export function supplierAvailability(skuId: number) {
  return all<{ supplier_id: number; supplier: string; qty_available: number; unit_cost: number; checked_at: string; lead_time_days: number }>(
    `SELECT ss.supplier_id, s.name AS supplier, ss.qty_available, ss.unit_cost, ss.checked_at, s.lead_time_days
     FROM supplier_stock ss JOIN suppliers s ON s.id = ss.supplier_id WHERE ss.sku_id = ? ORDER BY ss.qty_available DESC`,
    skuId,
  );
}

export interface SupplyState {
  supplier: { available: boolean; qty: number; detail: string };
  ordered: { yes: boolean; qty: number; detail: string };
  received: { qty: number; detail: string };
}

/** The three different states people mix up, for one SKU at one location. */
export function supplyStates(skuId: number, locationId: number): SupplyState {
  const sup = supplierAvailability(skuId);
  const supQty = sup.reduce((s, r) => s + r.qty_available, 0);
  const lines = openPoLines(skuId).filter((l) => l.status !== 'draft');
  const toHere = lines.filter((l) => l.ship_to_id === locationId);
  const stock = stockBySku(skuId).find((r) => r.location_id === locationId);
  return {
    supplier: {
      available: supQty > 0,
      qty: supQty,
      detail: sup.length ? sup.map((s) => `${s.supplier}: ${s.qty_available} (checked ${rel(s.checked_at)})`).join('; ') : 'No supplier feed for this SKU',
    },
    ordered: {
      yes: toHere.length > 0,
      qty: toHere.reduce((s, l) => s + l.qty_open, 0),
      detail: toHere.length ? toHere.map((l) => `${l.number}: ${l.qty_open} open, ETA ${fmtDate(l.expected_at)}`).join('; ') : lines.length ? `On order for other locations only (${lines.map((l) => l.number).join(', ')})` : 'Nothing on order',
    },
    received: {
      qty: stock?.available ?? 0,
      detail: stock ? `${stock.on_hand} on hand, ${stock.reserved} reserved → ${stock.available} available` : 'No stock record',
    },
  };
}

export interface PickupOption { kind: 'other_store' | 'ship' | 'other_kit' | 'incoming'; text: string; city?: string | null; verify?: boolean }

export interface PickupAnswer {
  answer: 'yes' | 'no' | 'verify';
  headline: string;
  reasons: string[];
  alternatives: string[];
  /** Customer-facing options, phrased for an email */
  options: PickupOption[];
  states: SupplyState;
}

/** "Can a customer pick up SKU X at store Y today?" — answered only from received, unreserved stock. */
export function canPickupToday(skuId: number, locationId: number): PickupAnswer {
  const sku = get<{ sku: string; name: string }>(`SELECT sku, name FROM skus WHERE id = ?`, skuId)!;
  const rows = stockBySku(skuId);
  const here = rows.find((r) => r.location_id === locationId)!;
  const states = supplyStates(skuId, locationId);
  const reasons: string[] = [];
  const alternatives: string[] = [];
  const options: PickupOption[] = [];
  reasons.push(`${here.location}: ${here.on_hand} on hand, ${here.reserved} reserved${here.reserved_note ? ` (${here.reserved_note})` : ''} → ${here.available} available.`);
  if (states.ordered.yes) reasons.push(`On order to this store but NOT received: ${states.ordered.detail}. Don't promise pickup until it is received.`);
  if (states.supplier.available) reasons.push(`Supplier has stock (${states.supplier.qty}) — that is not our stock; it needs a PO and delivery.`);
  for (const r of rows) {
    if (r.location_id === locationId || r.available <= 0) continue;
    alternatives.push(`${r.location} has ${r.available} available${r.pickup ? ' (pickup there)' : ' (ship or transfer, 1–2 days)'}${r.stale ? ' — stock data not current, call to confirm' : ''}.`);
    const city = get<{ city: string }>(`SELECT city FROM locations WHERE id = ?`, r.location_id)?.city ?? null;
    options.push(r.pickup
      ? { kind: 'other_store', text: `Pick it up at our ${r.location.replace(' Store', '')} store${r.stale ? ' (I’ll confirm by phone first)' : ''}`, city, verify: r.stale }
      : { kind: 'ship', text: `Ship it from our warehouse — usually 1–2 business days, or transfer it to ${here.location.replace(' Store', '')} for pickup` });
  }
  // same product, other bundles in stock at this store
  const siblings = all<{ id: number; sku: string; name: string; available: number }>(
    `SELECT s.id, s.sku, s.name, MAX(0, COALESCE(i.on_hand,0) - COALESCE(i.reserved,0)) AS available
     FROM skus s JOIN skus me ON me.product_id = s.product_id AND me.id = ? LEFT JOIN inventory_levels i ON i.sku_id = s.id AND i.location_id = ?
     WHERE s.id <> ? AND s.kind IN ('unit','bundle')`, skuId, locationId, skuId,
  ).filter((s) => s.available > 0);
  for (const s of siblings) {
    alternatives.push(`At this store instead: ${s.name} (${s.sku}) — ${s.available} available. Different kit; confirm the customer is OK with it.`);
    options.push({ kind: 'other_kit', text: `Take the ${s.name} instead — it’s in stock at ${here.location.replace(' Store', '')} today (a different kit; happy to explain the difference)` });
  }
  if (states.ordered.yes) options.push({ kind: 'incoming', text: `Wait for our next delivery — it’s on the way but not received yet, so I’ll email you as soon as it’s on the shelf` });

  if (here.stale) {
    return { answer: 'verify', headline: `Stock data for ${here.location} is not current — call the store before promising ${sku.name}.`, reasons, alternatives, options, states };
  }
  if (here.available > 0) {
    return { answer: 'yes', headline: `Yes — ${here.available} × ${sku.name} available at ${here.location} now. Reserve it on an order to hold it.`, reasons, alternatives, options, states };
  }
  return { answer: 'no', headline: `No — ${here.location} has no unreserved ${sku.name} today.`, reasons, alternatives, options, states };
}

export function countDiscrepancies(days = 14) {
  return all<{ id: number; sku_id: number; sku: string; name: string; location_id: number; location: string; counted_qty: number; system_qty: number; counted_at: string; note: string | null; counted_by: string | null }>(
    `SELECT sc.id, sc.sku_id, s.sku, s.name, sc.location_id, l.name AS location, sc.counted_qty, sc.system_qty, sc.counted_at, sc.note, u.name AS counted_by
     FROM stock_counts sc JOIN skus s ON s.id = sc.sku_id JOIN locations l ON l.id = sc.location_id LEFT JOIN users u ON u.id = sc.counted_by
     WHERE sc.counted_qty <> sc.system_qty AND sc.counted_at >= ? ORDER BY sc.counted_at DESC`,
    addDays(now(), -days).toISOString(),
  );
}

export function bundleContents(skuId: number) {
  return all<{ item: string; qty: number; component_sku_id: number | null }>(`SELECT item, qty, component_sku_id FROM bundle_contents WHERE bundle_sku_id = ? ORDER BY id`, skuId);
}
