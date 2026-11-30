// Shopify Admin GraphQL sync: locations, catalogue (products/variants), inventory by location,
// customers (with email-marketing consent) and orders (lines, payments, refunds, fulfilments).
// Auth: a legacy custom-app Admin API token (SHOPIFY_ADMIN_TOKEN), or a Dev Dashboard app's
// client credentials (SHOPIFY_CLIENT_ID + SHOPIFY_CLIENT_SECRET → 24h token, refreshed automatically).
// Read-only: HQ never writes to Shopify.
import { all, get, insert, update, run, tx, meta, setMeta } from '../db/db.ts';
import { addDays, now, nowIso } from '../lib/time.ts';
import { round2 } from '../lib/format.ts';
import { logActivity } from '../lib/activity.ts';
import { shopifyConfig } from './settings.ts';
import { ensureSource, recordRun } from './runs.ts';

type Fetch = typeof fetch;
let fetchImpl: Fetch = (input, init) => fetch(input, init);
/** Tests swap in a fake Shopify. */
export function setShopifyFetch(f: Fetch | null) {
  fetchImpl = f ?? ((input, init) => fetch(input, init));
  cachedToken = null;
}

let cachedToken: { token: string; expiresAt: number } | null = null;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function accessToken(): Promise<string> {
  const c = shopifyConfig();
  if (!c.configured) throw new Error('Shopify is not configured (SHOPIFY_STORE plus SHOPIFY_ADMIN_TOKEN, or SHOPIFY_CLIENT_ID and SHOPIFY_CLIENT_SECRET).');
  if (c.auth === 'token') return c.token!;
  if (cachedToken && cachedToken.expiresAt > Date.now() + 5 * 60_000) return cachedToken.token;
  const res = await fetchImpl(`https://${c.store}/admin/oauth/access_token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams({ grant_type: 'client_credentials', client_id: c.clientId!, client_secret: c.clientSecret! }),
  });
  if (!res.ok) throw new Error(`Shopify token request failed (${res.status}): ${(await res.text()).slice(0, 200)}`);
  const j = (await res.json()) as { access_token: string; expires_in: number; scope?: string };
  cachedToken = { token: j.access_token, expiresAt: Date.now() + j.expires_in * 1000 };
  return j.access_token;
}

/** One GraphQL call with throttle-aware retries. */
export async function shopifyGraphql<T = any>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
  const c = shopifyConfig();
  for (let attempt = 0; attempt < 6; attempt++) {
    const res = await fetchImpl(`https://${c.store}/admin/api/${c.apiVersion}/graphql.json`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Shopify-Access-Token': await accessToken() },
      body: JSON.stringify({ query, variables }),
    });
    if (res.status === 429 || res.status >= 500) {
      await sleep(Math.min(8000, 1000 * 2 ** attempt));
      continue;
    }
    if (res.status === 401 || res.status === 403) throw new Error(`Shopify rejected the credentials (${res.status}). Check the token and that the app has the read scopes listed on the Connections page.`);
    const j = (await res.json()) as { data?: T; errors?: Array<{ message: string; extensions?: any }>; extensions?: any };
    const throttled = j.errors?.some((e) => e.extensions?.code === 'THROTTLED');
    if (throttled) {
      const t = j.extensions?.cost?.throttleStatus;
      const need = j.extensions?.cost?.requestedQueryCost ?? 200;
      await sleep(t ? Math.ceil(((need - t.currentlyAvailable) / t.restoreRate) * 1000) + 250 : 2000);
      continue;
    }
    if (j.errors?.length) throw new Error(`Shopify GraphQL error: ${j.errors.map((e) => e.message).join('; ').slice(0, 300)}`);
    return j.data as T;
  }
  throw new Error('Shopify kept throttling or failing after several retries.');
}

async function* paginate<N>(query: string, variables: Record<string, unknown>, pick: (data: any) => { pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: N[] } | null | undefined) {
  let after: string | null = null;
  for (let page = 0; page < 10_000; page++) {
    const data = await shopifyGraphql(query, { ...variables, after });
    const conn = pick(data);
    if (!conn) return;
    yield conn.nodes;
    if (!conn.pageInfo.hasNextPage) return;
    after = conn.pageInfo.endCursor;
  }
}

// ───────── queries (validated against the Admin API 2026-10 schema)
export const Q_SHOP = `{ shop { name myshopifyDomain primaryDomain { host } currencyCode ianaTimezone } }`;
export const Q_LOCATIONS = `{ locations(first: 50) { nodes { id name isActive fulfillsOnlineOrders address { city provinceCode } } } }`;
export const Q_VARIANTS = `query HQVariants($first: Int!, $after: String, $query: String) {
  productVariants(first: $first, after: $after, query: $query) {
    pageInfo { hasNextPage endCursor }
    nodes { id sku title displayName price updatedAt inventoryItem { id tracked } product { id title handle productType vendor status } }
  }
}`;
export const Q_INVENTORY = `query HQInventory($location: ID!, $first: Int!, $after: String) {
  location(id: $location) {
    inventoryLevels(first: $first, after: $after) {
      pageInfo { hasNextPage endCursor }
      nodes { updatedAt item { id } quantities(names: ["available", "on_hand", "committed", "reserved"]) { name quantity } }
    }
  }
}`;
export const Q_CUSTOMERS = `query HQCustomers($first: Int!, $after: String, $query: String) {
  customers(first: $first, after: $after, query: $query, sortKey: UPDATED_AT) {
    pageInfo { hasNextPage endCursor }
    nodes { id displayName firstName lastName createdAt updatedAt note tags
      defaultEmailAddress { emailAddress marketingState marketingUpdatedAt }
      defaultPhoneNumber { phoneNumber }
      defaultAddress { city provinceCode } }
  }
}`;
export const Q_ORDERS = `query HQOrders($first: Int!, $after: String, $query: String) {
  orders(first: $first, after: $after, query: $query, sortKey: UPDATED_AT) {
    pageInfo { hasNextPage endCursor }
    nodes {
      id name createdAt processedAt updatedAt cancelledAt sourceName note email phone
      displayFinancialStatus displayFulfillmentStatus
      app { name }
      retailLocation { id }
      customer { id }
      subtotalPriceSet { shopMoney { amount } }
      totalTaxSet { shopMoney { amount } }
      totalShippingPriceSet { shopMoney { amount } }
      totalPriceSet { shopMoney { amount currencyCode } }
      lineItems(first: 20) { nodes { sku name quantity variant { id } originalUnitPriceSet { shopMoney { amount } } } }
      transactions(first: 10) { id kind status gateway processedAt amountSet { shopMoney { amount } } }
      refunds(first: 5) { id createdAt note totalRefundedSet { shopMoney { amount } } }
      fulfillments(first: 3) { id createdAt displayStatus deliveredAt trackingInfo(first: 1) { company number } }
    }
  }
}`;

const amt = (m?: { shopMoney?: { amount?: string } } | null) => (m?.shopMoney?.amount ? round2(Number(m.shopMoney.amount)) : 0);

// ───────── mapping helpers
export function categoryFor(productType: string | null, title: string): string {
  const s = `${productType ?? ''} ${title}`.toLowerCase();
  if (/agras|agri|spray/.test(s)) return 'agriculture';
  if (/matrice|enterprise|mavic 3e|mavic 3t|thermal|dock/.test(s)) return 'enterprise';
  if (/care refresh|warranty|repair|service|training|course|insurance/.test(s)) return 'service';
  if (/batter|propeller|charger|case|bag|filter|cable|controller|remote|accessor|mount|strap|lens|card|landing pad|hub|keyboard|mouse/.test(s)) return 'accessory';
  return 'consumer';
}
function skuKind(category: string, title: string): string {
  if (category === 'service') return 'service';
  if (category === 'accessory') return 'accessory';
  return /combo|kit|bundle|fly more/i.test(title) ? 'bundle' : 'unit';
}
const channelFor = (sourceName: string | null) => (sourceName === 'pos' ? 'store' : sourceName === 'shopify_draft_order' ? 'phone' : 'online');
function methodFor(gateway: string | null): string {
  const g = (gateway ?? '').toLowerCase();
  if (/cash/.test(g)) return 'cash';
  if (/affirm|paybright|klarna|sezzle|afterpay|financ/.test(g)) return 'financing';
  if (/e-?transfer|interac|bank|wire|manual|deposit/.test(g)) return /wire/.test(g) ? 'wire' : 'etransfer';
  return 'card';
}
function fulfillmentFor(o: any, channel: string): string {
  const f = o.displayFulfillmentStatus as string;
  if (f === 'FULFILLED') {
    if (channel === 'store') return 'picked_up';
    return (o.fulfillments ?? []).some((x: any) => x.displayStatus === 'DELIVERED' || x.deliveredAt) ? 'delivered' : 'shipped';
  }
  if (f === 'READY_FOR_PICKUP') return 'ready_for_pickup';
  return 'unfulfilled';
}
const consentFor = (state?: string | null) => (state === 'SUBSCRIBED' ? 'granted' : state === 'UNSUBSCRIBED' ? 'revoked' : 'transactional_only');

function locationCode(city: string | null, name: string): string {
  const base = (city || name).replace(/[^A-Za-z]/g, '').slice(0, 3).toUpperCase() || 'LOC';
  let code = base;
  for (let i = 2; get(`SELECT 1 FROM locations WHERE code = ?`, code); i++) code = `${base}${i}`;
  return code;
}

export function orderSourceKey(channel: string, locationId: number | null) {
  if (channel !== 'store' || !locationId) return 'shopify_online';
  const code = get<{ code: string }>(`SELECT code FROM locations WHERE id = ?`, locationId)?.code ?? 'store';
  return `shopify_pos_${code.toLowerCase()}`;
}

// ───────── sync steps
export async function syncLocations(): Promise<number> {
  const data = await shopifyGraphql<{ locations: { nodes: any[] } }>(Q_LOCATIONS);
  let n = 0;
  for (const l of data.locations.nodes) {
    const existing = get<{ id: number }>(`SELECT id FROM locations WHERE shopify_location_id = ?`, l.id);
    const row = { name: l.name, kind: 'store', city: l.address?.city ?? null, pickup: l.isActive ? 1 : 0 };
    let id: number;
    if (existing) {
      update('locations', existing.id, row);
      id = existing.id;
    } else {
      id = insert('locations', { ...row, code: locationCode(l.address?.city ?? null, l.name), shopify_location_id: l.id });
    }
    const code = get<{ code: string }>(`SELECT code FROM locations WHERE id = ?`, id)!.code;
    ensureSource(`shopify_pos_${code.toLowerCase()}`, { name: `Shopify POS — ${l.name}`, system: 'Shopify POS', feeds: `Orders & Cash (${l.name})`, expected_every_minutes: 15, location_id: id });
    n++;
  }
  return n;
}

export async function syncCatalog(since: string | null): Promise<{ records: number; lastRecordAt: string | null }> {
  let n = 0;
  let last: string | null = null;
  for await (const nodes of paginate<any>(Q_VARIANTS, { first: 100, query: since ? `updated_at:>='${since}'` : null }, (d) => d.productVariants)) {
    tx(() => {
      for (const v of nodes) {
        const p = v.product;
        const category = categoryFor(p.productType, p.title);
        let productId = get<{ id: number }>(`SELECT id FROM products WHERE shopify_product_id = ?`, p.id)?.id;
        const prow = { name: p.title, brand: p.vendor ?? null, model: p.title, category, page_path: p.handle ? `/products/${p.handle}` : null, status: (p.status ?? 'ACTIVE').toLowerCase(), product_type: p.productType ?? null };
        if (productId) update('products', productId, prow);
        else productId = insert('products', { ...prow, shopify_product_id: p.id });
        const name = v.title && v.title !== 'Default Title' ? `${p.title} — ${v.title}` : p.title;
        const existing = get<{ id: number; sku: string }>(`SELECT id, sku FROM skus WHERE shopify_variant_id = ?`, v.id);
        let code = (v.sku || '').trim() || `VAR-${v.id.split('/').pop()}`;
        const clash = get<{ id: number }>(`SELECT id FROM skus WHERE sku = ? AND (shopify_variant_id IS NULL OR shopify_variant_id <> ?)`, code, v.id);
        if (clash) code = `${code}#${v.id.split('/').pop()}`; // duplicate SKUs exist in real catalogues
        const srow = { sku: code, product_id: productId, name, kind: skuKind(category, name), price: round2(Number(v.price ?? 0)), shopify_inventory_item_id: v.inventoryItem?.id ?? null, active: p.status === 'ACTIVE' ? 1 : 0 };
        if (existing) update('skus', existing.id, srow);
        else insert('skus', { ...srow, shopify_variant_id: v.id });
        n++;
        if (!last || v.updatedAt > last) last = v.updatedAt;
      }
    });
  }
  return { records: n, lastRecordAt: last };
}

export async function syncInventory(): Promise<{ records: number; lastRecordAt: string | null }> {
  let n = 0;
  let last: string | null = null;
  for (const loc of all<{ id: number; shopify_location_id: string }>(`SELECT id, shopify_location_id FROM locations WHERE shopify_location_id IS NOT NULL`)) {
    for await (const nodes of paginate<any>(Q_INVENTORY, { location: loc.shopify_location_id, first: 100 }, (d) => d.location?.inventoryLevels)) {
      tx(() => {
        for (const lvl of nodes) {
          const sku = get<{ id: number }>(`SELECT id FROM skus WHERE shopify_inventory_item_id = ?`, lvl.item.id);
          if (!sku) continue;
          const q = Object.fromEntries((lvl.quantities ?? []).map((x: any) => [x.name, x.quantity])) as Record<string, number>;
          const onHand = q.on_hand ?? (q.available ?? 0) + (q.committed ?? 0);
          const reserved = (q.committed ?? 0) + (q.reserved ?? 0);
          run(`INSERT INTO inventory_levels (sku_id, location_id, on_hand, reserved, reserved_note, synced_at) VALUES (?, ?, ?, ?, ?, ?)
               ON CONFLICT(sku_id, location_id) DO UPDATE SET on_hand = excluded.on_hand, reserved = excluded.reserved, reserved_note = excluded.reserved_note, synced_at = excluded.synced_at`,
            sku.id, loc.id, onHand, reserved, reserved ? `Committed to unfulfilled Shopify orders (${q.committed ?? 0})${q.reserved ? ` + reserved ${q.reserved}` : ''}` : null, nowIso());
          n++;
          if (!last || lvl.updatedAt > last) last = lvl.updatedAt;
        }
      });
    }
  }
  return { records: n, lastRecordAt: last };
}

function upsertCustomer(c: any): number {
  const email = c.defaultEmailAddress?.emailAddress?.toLowerCase() ?? null;
  const name = c.displayName || [c.firstName, c.lastName].filter(Boolean).join(' ') || email || 'Shopify customer';
  const row: Record<string, unknown> = {
    name, phone: c.defaultPhoneNumber?.phoneNumber ?? null, city: c.defaultAddress?.city ?? null,
    email_consent: consentFor(c.defaultEmailAddress?.marketingState),
    consent_source: `Shopify email marketing: ${(c.defaultEmailAddress?.marketingState ?? 'not set').toLowerCase()}`,
    consent_at: c.defaultEmailAddress?.marketingUpdatedAt ?? null, updated_at: c.updatedAt, notes: c.note ?? null,
  };
  const byId = get<{ id: number }>(`SELECT id FROM customers WHERE shopify_customer_id = ?`, c.id);
  if (byId) { update('customers', byId.id, row); return byId.id; }
  const byEmail = email ? get<{ id: number }>(`SELECT id FROM customers WHERE lower(email) = ?`, email) : undefined;
  if (byEmail) { update('customers', byEmail.id, { ...row, shopify_customer_id: c.id }); return byEmail.id; }
  return insert('customers', { ...row, email, shopify_customer_id: c.id, segment: 'consumer', source: 'Shopify', created_at: c.createdAt });
}

export async function syncCustomers(since: string | null): Promise<{ records: number; lastRecordAt: string | null }> {
  let n = 0;
  let last: string | null = null;
  for await (const nodes of paginate<any>(Q_CUSTOMERS, { first: 100, query: since ? `updated_at:>='${since}'` : null }, (d) => d.customers)) {
    tx(() => {
      for (const c of nodes) {
        upsertCustomer(c);
        n++;
        if (!last || c.updatedAt > last) last = c.updatedAt;
      }
    });
  }
  return { records: n, lastRecordAt: last };
}

export function upsertOrder(o: any): number {
  const retail = o.retailLocation?.id ? get<{ id: number }>(`SELECT id FROM locations WHERE shopify_location_id = ?`, o.retailLocation.id)?.id ?? null : null;
  const channel = channelFor(o.sourceName);
  const locationId = retail ?? get<{ id: number }>(`SELECT id FROM locations WHERE shopify_location_id IS NOT NULL ORDER BY id LIMIT 1`)?.id ?? null;
  let customerId: number | null = null;
  if (o.customer?.id) customerId = get<{ id: number }>(`SELECT id FROM customers WHERE shopify_customer_id = ?`, o.customer.id)?.id ?? null;
  if (!customerId && o.email) {
    const email = String(o.email).toLowerCase();
    customerId = get<{ id: number }>(`SELECT id FROM customers WHERE lower(email) = ?`, email)?.id
      ?? insert('customers', { name: email, email, shopify_customer_id: o.customer?.id ?? null, segment: 'consumer', source: 'Shopify order', email_consent: 'transactional_only', consent_source: 'Purchase (transactional)', created_at: o.createdAt });
  }
  const row = {
    number: o.name, customer_id: customerId, channel, location_id: channel === 'store' ? retail : locationId, source_key: orderSourceKey(channel, retail),
    status: o.cancelledAt ? 'cancelled' : 'open', fulfillment_status: fulfillmentFor(o, channel), financial_status: o.displayFinancialStatus ?? null,
    subtotal: amt(o.subtotalPriceSet), tax: amt(o.totalTaxSet), shipping: amt(o.totalShippingPriceSet), total: amt(o.totalPriceSet),
    currency: o.totalPriceSet?.shopMoney?.currencyCode ?? 'CAD', placed_at: o.processedAt ?? o.createdAt, note: o.note ?? null, external_updated_at: o.updatedAt,
  };
  const existing = get<{ id: number }>(`SELECT id FROM orders WHERE shopify_order_id = ?`, o.id);
  let id: number;
  if (existing) { update('orders', existing.id, row); id = existing.id; }
  else {
    id = insert('orders', { ...row, shopify_order_id: o.id });
    logActivity({ entityType: 'order', entityId: id, action: 'placed', detail: `${o.name} placed (${channel}) — CAD ${row.total.toFixed(2)}`, customerId, at: row.placed_at });
  }
  run(`DELETE FROM order_lines WHERE order_id = ?`, id);
  for (const li of o.lineItems?.nodes ?? []) {
    const skuId = li.variant?.id ? get<{ id: number }>(`SELECT id FROM skus WHERE shopify_variant_id = ?`, li.variant.id)?.id ?? null : null;
    insert('order_lines', { order_id: id, sku_id: skuId, qty: li.quantity, unit_price: amt(li.originalUnitPriceSet) });
  }
  for (const t of o.transactions ?? []) {
    if (t.status !== 'SUCCESS' || !['SALE', 'CAPTURE'].includes(t.kind)) continue;
    const prow = { order_id: id, amount: amt(t.amountSet), method: methodFor(t.gateway), gateway: t.gateway, captured_at: t.processedAt ?? o.processedAt, status: 'captured' };
    const p = get<{ id: number }>(`SELECT id FROM payments WHERE gateway_ref = ?`, t.id);
    if (p) update('payments', p.id, prow);
    else insert('payments', { ...prow, gateway_ref: t.id });
  }
  for (const r of o.refunds ?? []) {
    const rrow = { order_id: id, amount: amt(r.totalRefundedSet), reason: r.note || 'Refunded in Shopify', status: 'processed', requested_at: r.createdAt, processed_at: r.createdAt };
    const ex = get<{ id: number }>(`SELECT id FROM refunds WHERE gateway_ref = ?`, r.id);
    if (ex) update('refunds', ex.id, rrow);
    else insert('refunds', { ...rrow, gateway_ref: r.id });
  }
  run(`DELETE FROM shipments WHERE order_id = ? AND external_id IS NOT NULL`, id);
  for (const f of o.fulfillments ?? []) {
    if (channel === 'store') continue;
    const tr = f.trackingInfo?.[0];
    insert('shipments', { order_id: id, carrier: tr?.company ?? null, tracking: tr?.number ?? null, shipped_at: f.createdAt, delivered_at: f.deliveredAt ?? null, status: (f.displayStatus ?? '').toLowerCase(), external_id: f.id });
  }
  return id;
}

export async function syncOrders(since: string): Promise<{ records: number; lastRecordAt: string | null }> {
  let n = 0;
  let last: string | null = null;
  for await (const nodes of paginate<any>(Q_ORDERS, { first: 15, query: `updated_at:>='${since}'` }, (d) => d.orders)) {
    tx(() => {
      for (const o of nodes) {
        upsertOrder(o);
        n++;
        if (!last || o.updatedAt > last) last = o.updatedAt;
      }
    });
  }
  return { records: n, lastRecordAt: last };
}

export function ensureShopifySources() {
  ensureSource('shopify_online', { name: 'Shopify — online store orders', system: 'Shopify', feeds: 'Orders & Cash, Growth Results', expected_every_minutes: 15 });
  ensureSource('shopify_inventory', { name: 'Shopify — inventory levels', system: 'Shopify', feeds: 'Inventory & Catalogue', expected_every_minutes: 30 });
  ensureSource('shopify_catalog', { name: 'Shopify — products & variants', system: 'Shopify', feeds: 'Inventory & Catalogue', expected_every_minutes: 360 });
  ensureSource('shopify_customers', { name: 'Shopify — customers & email consent', system: 'Shopify', feeds: 'Customer 360, Outreach contact rules', expected_every_minutes: 60 });
}

/** Full or incremental sync. The first run looks back SHOPIFY_SYNC_DAYS; later runs fetch only what changed. */
export async function syncShopify(opts: { full?: boolean } = {}) {
  const c = shopifyConfig();
  ensureShopifySources();
  const cursor = (k: string) => (opts.full ? null : meta(`sync:${k}`) ?? null);
  const overlap = (iso: string | null) => (iso ? addDays(iso, -1 / 24).toISOString() : null); // 1h overlap; upserts are idempotent
  const summary: Record<string, number> = {};

  summary.locations = await recordRun(['shopify_catalog'], async () => ({ records: await syncLocations(), detail: 'locations' })).then((r) => r.records);
  const posKeys = all<{ key: string }>(`SELECT key FROM data_sources WHERE key LIKE 'shopify_pos_%'`).map((r) => r.key);

  const cat = await recordRun(['shopify_catalog'], () => syncCatalog(overlap(cursor('shopify_catalog'))));
  if (cat.lastRecordAt) setMeta('sync:shopify_catalog', cat.lastRecordAt);
  summary.variants = cat.records;

  const cus = await recordRun(['shopify_customers'], () => syncCustomers(overlap(cursor('shopify_customers'))));
  if (cus.lastRecordAt) setMeta('sync:shopify_customers', cus.lastRecordAt);
  summary.customers = cus.records;

  summary.inventory = (await recordRun(['shopify_inventory'], () => syncInventory())).records;

  const since = overlap(cursor('shopify_orders')) ?? addDays(now(), -c.syncDays).toISOString();
  const ord = await recordRun(['shopify_online', ...posKeys], () => syncOrders(since));
  if (ord.lastRecordAt) setMeta('sync:shopify_orders', ord.lastRecordAt);
  summary.orders = ord.records;
  setMeta('sync:shopify_last', nowIso());
  return summary;
}

export async function testShopify(): Promise<string> {
  const d = await shopifyGraphql<{ shop: { name: string; myshopifyDomain: string; currencyCode: string } }>(Q_SHOP);
  return `Connected to ${d.shop.name} (${d.shop.myshopifyDomain}, ${d.shop.currencyCode}).`;
}
