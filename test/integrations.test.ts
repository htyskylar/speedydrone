// Shopify and Gmail sync against fake APIs (same response shapes as Admin API 2026-10 and Gmail v1).
import { test, before } from 'node:test';
import assert from 'node:assert/strict';

Object.assign(process.env, {
  HQ_DB: ':memory:', HQ_MODE: 'live', HQ_LLM: 'off', HQ_NOW: '2026-11-30T15:00:00.000Z',
  SHOPIFY_STORE: 'test-store.myshopify.com', SHOPIFY_CLIENT_ID: 'cid', SHOPIFY_CLIENT_SECRET: 'csecret',
  GOOGLE_CLIENT_ID: 'gid', GOOGLE_CLIENT_SECRET: 'gsecret', GMAIL_REFRESH_TOKEN: 'refresh', GMAIL_SALES_ADDRESSES: 'sales@speedydrone.example',
});

const b64url = (s: string) => Buffer.from(s, 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const money = (a: number | string) => ({ shopMoney: { amount: String(a), currencyCode: 'CAD' } });
const page = (nodes: any[], hasNextPage = false, endCursor: string | null = null) => ({ pageInfo: { hasNextPage, endCursor }, nodes });

const LOC = 'gid://shopify/Location/1';
const order = (o: any) => ({
  id: 'gid://shopify/Order/1', name: '#3001', createdAt: '2026-11-29T15:00:00Z', processedAt: '2026-11-29T15:00:00Z', updatedAt: '2026-11-29T16:00:00Z', cancelledAt: null,
  sourceName: 'web', note: null, email: 'buyer@example.com', phone: null, displayFinancialStatus: 'PAID', displayFulfillmentStatus: 'UNFULFILLED',
  app: { name: 'Online Store' }, retailLocation: null, customer: { id: 'gid://shopify/Customer/10' },
  subtotalPriceSet: money(1000), totalTaxSet: money(130), totalShippingPriceSet: money(0), totalPriceSet: money(1130),
  lineItems: { nodes: [{ sku: 'MINI5', name: 'Mini 5 Pro', quantity: 1, variant: { id: 'gid://shopify/ProductVariant/100' }, originalUnitPriceSet: money(1000) }] },
  transactions: [], refunds: [], fulfillments: [], ...o,
});

let m: any = {};
let shopifyCalls: string[] = [];
let throttledOnce = false;

function fakeShopify(): typeof fetch {
  return (async (url: any, init: any) => {
    const u = String(url);
    if (u.endsWith('/admin/oauth/access_token')) {
      assert.match(String(init.body), /grant_type=client_credentials/);
      return Response.json({ access_token: 'tok', scope: 'read_orders', expires_in: 86399 });
    }
    assert.equal(init.headers['X-Shopify-Access-Token'], 'tok');
    assert.match(u, /\/admin\/api\/2026-10\/graphql\.json$/);
    const { query, variables } = JSON.parse(init.body);
    shopifyCalls.push(query.match(/(locations|productVariants|inventoryLevels|customers|orders|shop)\b/)?.[1] ?? '?');
    if (/locations\(first/.test(query)) return Response.json({ data: { locations: { nodes: [{ id: LOC, name: 'SpeedyDrone Toronto Showroom', isActive: true, fulfillsOnlineOrders: true, address: { city: 'Toronto', provinceCode: 'ON' } }] } } });
    if (/productVariants/.test(query)) {
      const v = (id: number, sku: string, title: string, productType: string, inv: number) => ({ id: `gid://shopify/ProductVariant/${id}`, sku, title: 'Default Title', displayName: title, price: '1099.00', updatedAt: '2026-11-20T12:00:00Z', inventoryItem: { id: `gid://shopify/InventoryItem/${inv}`, tracked: true }, product: { id: `gid://shopify/Product/${id}`, title, handle: title.toLowerCase().replace(/\W+/g, '-'), productType, vendor: 'DJI', status: 'ACTIVE' } });
      if (!variables.after) return Response.json({ data: { productVariants: page([v(100, 'MINI5', 'DJI Mini 5 Pro', 'Camera Drone', 500)], true, 'c1') } });
      return Response.json({ data: { productVariants: page([v(101, 'MINI5', 'DJI Mini 5 Pro Fly More Combo', 'Camera Drone', 501), v(102, '', 'DJI Care Refresh', 'Service', 502)]) } });
    }
    if (/inventoryLevels/.test(query)) {
      assert.equal(variables.location, LOC);
      const q = (a: number, oh: number, c: number, r: number) => [{ name: 'available', quantity: a }, { name: 'on_hand', quantity: oh }, { name: 'committed', quantity: c }, { name: 'reserved', quantity: r }];
      return Response.json({ data: { location: { inventoryLevels: page([{ updatedAt: '2026-11-29T10:00:00Z', item: { id: 'gid://shopify/InventoryItem/500' }, quantities: q(3, 5, 2, 0) }, { updatedAt: '2026-11-29T10:00:00Z', item: { id: 'gid://shopify/InventoryItem/999' }, quantities: q(1, 1, 0, 0) }]) } } });
    }
    if (/customers\(first/.test(query)) {
      return Response.json({ data: { customers: page([
        { id: 'gid://shopify/Customer/10', displayName: 'Casey Buyer', firstName: 'Casey', lastName: 'Buyer', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-11-29T00:00:00Z', note: null, tags: [], defaultEmailAddress: { emailAddress: 'Buyer@Example.com', marketingState: 'SUBSCRIBED', marketingUpdatedAt: '2026-01-01T00:00:00Z' }, defaultPhoneNumber: null, defaultAddress: { city: 'Toronto', provinceCode: 'ON' } },
        { id: 'gid://shopify/Customer/11', displayName: 'Uma Unsub', firstName: 'Uma', lastName: 'Unsub', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-11-29T00:00:00Z', note: null, tags: [], defaultEmailAddress: { emailAddress: 'uma@example.com', marketingState: 'UNSUBSCRIBED', marketingUpdatedAt: '2026-06-01T00:00:00Z' }, defaultPhoneNumber: null, defaultAddress: null },
      ]) } });
    }
    if (/orders\(first/.test(query)) {
      if (!throttledOnce) {
        throttledOnce = true;
        return Response.json({ errors: [{ message: 'Throttled', extensions: { code: 'THROTTLED' } }], extensions: { cost: { requestedQueryCost: 100, throttleStatus: { maximumAvailable: 1000, currentlyAvailable: 99, restoreRate: 1000 } } } });
      }
      assert.match(variables.query, /^updated_at:>=/);
      return Response.json({ data: { orders: page([
        order({ transactions: [
          { id: 'gid://shopify/OrderTransaction/1', kind: 'AUTHORIZATION', status: 'SUCCESS', gateway: 'shopify_payments', processedAt: '2026-11-29T15:00:00Z', amountSet: money(1130) },
          { id: 'gid://shopify/OrderTransaction/2', kind: 'CAPTURE', status: 'SUCCESS', gateway: 'shopify_payments', processedAt: '2026-11-29T15:01:00Z', amountSet: money(1130) },
        ], refunds: [{ id: 'gid://shopify/Refund/7', createdAt: '2026-11-29T18:00:00Z', note: 'Price adjustment', totalRefundedSet: money(100) }] }),
        order({ id: 'gid://shopify/Order/2', name: '#3002', sourceName: 'pos', app: { name: 'Point of Sale' }, retailLocation: { id: LOC }, customer: null, email: null, displayFulfillmentStatus: 'FULFILLED', totalPriceSet: money(56.5), subtotalPriceSet: money(50), totalTaxSet: money(6.5), lineItems: { nodes: [] }, transactions: [{ id: 'gid://shopify/OrderTransaction/3', kind: 'SALE', status: 'SUCCESS', gateway: 'Cash', processedAt: '2026-11-29T15:30:00Z', amountSet: money(56.5) }] }),
        order({ id: 'gid://shopify/Order/3', name: '#3003', email: 'newbie@example.com', customer: { id: 'gid://shopify/Customer/99' }, displayFulfillmentStatus: 'FULFILLED', fulfillments: [{ id: 'gid://shopify/Fulfillment/1', createdAt: '2026-11-29T17:00:00Z', displayStatus: 'DELIVERED', deliveredAt: '2026-11-30T12:00:00Z', trackingInfo: [{ company: 'Canada Post', number: 'CP123' }] }], transactions: [{ id: 'gid://shopify/OrderTransaction/4', kind: 'SALE', status: 'SUCCESS', gateway: 'Affirm', processedAt: '2026-11-29T15:00:00Z', amountSet: money(1130) }, { id: 'gid://shopify/OrderTransaction/5', kind: 'SALE', status: 'FAILURE', gateway: 'shopify_payments', processedAt: '2026-11-29T14:59:00Z', amountSet: money(1130) }] }),
      ]) } });
    }
    if (/shop \{/.test(query)) return Response.json({ data: { shop: { name: 'Test Store', myshopifyDomain: 'test-store.myshopify.com', currencyCode: 'CAD' } } });
    throw new Error(`unexpected query ${query.slice(0, 60)}`);
  }) as typeof fetch;
}

// ───────── fake Gmail
const msg = (id: string, threadId: string, from: string, to: string, subject: string, text: string, ms: number, extra: Record<string, string> = {}) => ({
  id, threadId, labelIds: ['INBOX'], internalDate: String(ms),
  payload: { mimeType: 'multipart/alternative', headers: [{ name: 'From', value: from }, { name: 'To', value: to }, { name: 'Subject', value: subject }, { name: 'Message-ID', value: `<${id}@mail.example>` }, ...Object.entries(extra).map(([name, value]) => ({ name, value }))],
    parts: [{ mimeType: 'text/plain', body: { data: b64url(text) } }, { mimeType: 'text/html', body: { data: b64url(`<p>${text}</p>`) } }] },
});
const T0 = Date.parse('2026-11-29T14:00:00Z');
let threads: Record<string, any> = {};
let sent: any[] = [];
let lastListQuery = '';
function fakeGmail(): typeof fetch {
  return (async (url: any, init: any = {}) => {
    const u = String(url);
    if (u === 'https://oauth2.googleapis.com/token') return Response.json({ access_token: 'gtok', expires_in: 3600 });
    assert.equal(init.headers.Authorization, 'Bearer gtok');
    if (u.includes('/messages?')) {
      lastListQuery = new URL(u).searchParams.get('q') ?? '';
      return Response.json({ messages: Object.values(threads).flatMap((t: any) => t.messages.map((x: any) => ({ id: x.id, threadId: t.id }))) });
    }
    const th = u.match(/\/threads\/([^?]+)\?format=full/);
    if (th) return Response.json(threads[th[1]]);
    if (u.endsWith('/messages/send')) {
      const body = JSON.parse(init.body);
      sent.push(body);
      return Response.json({ id: 'sent-1', threadId: body.threadId ?? 'new-thread' });
    }
    if (u.endsWith('/profile')) return Response.json({ emailAddress: 'sales@speedydrone.example', messagesTotal: 10 });
    throw new Error(`unexpected gmail call ${u}`);
  }) as typeof fetch;
}

before(async () => {
  const db = await import('../src/db/db.ts');
  db.initSchema();
  const mig = await import('../src/db/migrate.ts');
  mig.migrate();
  const boot = await import('../src/db/bootstrap.ts');
  boot.bootstrapLive();
  m = { db, shopify: await import('../src/integrations/shopify.ts'), gmail: await import('../src/integrations/gmail.ts'), outbox: await import('../src/ai/outbox.ts'), orders: await import('../src/domain/orders.ts') };
  m.shopify.setShopifyFetch(fakeShopify());
  m.gmail.setGmailFetch(fakeGmail());
});

test('live bootstrap: empty HQ with an owner, and automatic sending off', () => {
  assert.equal(m.db.get(`SELECT COUNT(*) n FROM users`).n, 1);
  assert.equal(m.db.get(`SELECT mode FROM followup_rules WHERE key = 'quote_follow_up_small'`).mode, 'draft');
  assert.equal(m.db.get(`SELECT COUNT(*) n FROM orders`).n, 0);
});

test('Shopify sync maps locations, catalogue, stock, customers and orders', async () => {
  const s = await m.shopify.syncShopify();
  assert.deepEqual(s, { locations: 1, variants: 3, customers: 2, inventory: 1, orders: 3 });
  // location + a POS feed for it
  const loc = m.db.get(`SELECT * FROM locations`);
  assert.equal(loc.code, 'TOR');
  assert.ok(m.db.get(`SELECT 1 FROM data_sources WHERE key = 'shopify_pos_tor' AND last_status = 'ok'`));
  // duplicate and missing SKUs get unique codes
  const skus = m.db.all(`SELECT sku, kind FROM skus ORDER BY shopify_variant_id`).map((r: any) => `${r.sku}:${r.kind}`);
  assert.deepEqual(skus, ['MINI5:unit', 'MINI5#101:bundle', 'VAR-102:service']);
  // stock: on hand 5, reserved = committed 2; unknown inventory items ignored
  const lvl = m.db.get(`SELECT on_hand, reserved FROM inventory_levels`);
  assert.deepEqual({ ...lvl }, { on_hand: 5, reserved: 2 });
  // consent from Shopify email marketing state
  assert.equal(m.db.get(`SELECT email_consent FROM customers WHERE email = 'buyer@example.com'`).email_consent, 'granted');
  assert.equal(m.db.get(`SELECT email_consent FROM customers WHERE email = 'uma@example.com'`).email_consent, 'revoked');
  // orders: authorization ignored, capture counted, refund recorded → net received
  const o1 = m.db.get(`SELECT * FROM orders WHERE number = '#3001'`);
  const money = m.orders.orderMoney(o1.id);
  assert.deepEqual({ paid: money.paid, refunded: money.refunded, net: money.net }, { paid: 1130, refunded: 100, net: 1030 });
  assert.equal(m.db.get(`SELECT c.name FROM customers c WHERE c.id = ?`, o1.customer_id).name, 'Casey Buyer');
  // POS order → store channel at the showroom, picked up, cash
  const o2 = m.db.get(`SELECT * FROM orders WHERE number = '#3002'`);
  assert.equal(o2.channel, 'store');
  assert.equal(o2.source_key, 'shopify_pos_tor');
  assert.equal(o2.fulfillment_status, 'picked_up');
  assert.equal(m.db.get(`SELECT method FROM payments WHERE order_id = ?`, o2.id).method, 'cash');
  // financing gateway, failed transaction ignored, delivered shipment, customer created from order email
  const o3 = m.db.get(`SELECT * FROM orders WHERE number = '#3003'`);
  assert.equal(o3.fulfillment_status, 'delivered');
  assert.deepEqual(m.db.all(`SELECT method FROM payments WHERE order_id = ?`, o3.id).map((p: any) => p.method), ['financing']);
  assert.equal(m.db.get(`SELECT tracking FROM shipments WHERE order_id = ?`, o3.id).tracking, 'CP123');
  assert.ok(m.db.get(`SELECT 1 FROM customers WHERE email = 'newbie@example.com'`));
  // Today's channels come from the real locations
  assert.deepEqual(m.orders.orderChannels().map((c: any) => c.label), ['Online store', 'SpeedyDrone Toronto Showroom']);
});

test('Shopify re-sync is idempotent', async () => {
  const before = ['orders', 'payments', 'refunds', 'order_lines', 'customers', 'skus', 'shipments'].map((t) => m.db.get(`SELECT COUNT(*) n FROM ${t}`).n);
  await m.shopify.syncShopify();
  const after = ['orders', 'payments', 'refunds', 'order_lines', 'customers', 'skus', 'shipments'].map((t) => m.db.get(`SELECT COUNT(*) n FROM ${t}`).n);
  assert.deepEqual(after, before);
});

test('Gmail import: sales threads become conversations; quoted history and noise are dropped', async () => {
  threads = {
    t1: { id: 't1', messages: [
      msg('m1', 't1', 'Casey Buyer <buyer@example.com>', 'sales@speedydrone.example', 'Fly More Combo batteries?', 'Hi,\n\nHow many batteries come with the Fly More Combo?\n\nThanks', T0),
      msg('m2', 't1', 'SpeedyDrone Sales <sales@speedydrone.example>', 'buyer@example.com', 'Re: Fly More Combo batteries?', 'Three batteries and a charging hub.\n\nOn Sun, Nov 29, 2026 at 9:00 AM Casey Buyer <buyer@example.com> wrote:\n> How many batteries come with the Fly More Combo?', T0 + 3600_000),
    ] },
    t2: { id: 't2', messages: [msg('m3', 't2', 'Shopify <no-reply@shopify.com>', 'sales@speedydrone.example', 'Order #3001 placed', 'You have a new order', T0)] },
    t3: { id: 't3', messages: [msg('m4', 't3', 'Pat New <pat@example.org>', 'sales@speedydrone.example', 'Agras T50 demo?', 'Can we see an Agras T50 fly?', T0 + 7200_000)] },
  };
  const r = await m.gmail.syncGmail();
  assert.equal(r.records, 3);
  assert.match(lastListQuery, /sales@speedydrone\.example/);
  assert.match(lastListQuery, /after:\d+/);
  const c1 = m.db.get(`SELECT cv.*, c.name, c.shopify_customer_id FROM conversations cv JOIN customers c ON c.id = cv.customer_id WHERE gmail_thread_id = 't1'`);
  assert.equal(c1.name, 'Casey Buyer'); // matched the Shopify customer by email
  assert.ok(c1.shopify_customer_id);
  assert.equal(c1.waiting_on, 'customer'); // we replied last
  assert.equal(c1.topic, 'fmc_batteries');
  const reply = m.db.get(`SELECT body, direction FROM messages WHERE external_id = 'm2'`);
  assert.equal(reply.direction, 'out');
  assert.equal(reply.body, 'Three batteries and a charging hub.');
  assert.equal(m.db.get(`SELECT COUNT(*) n FROM conversations WHERE gmail_thread_id = 't2'`).n, 0); // notification ignored
  const c3 = m.db.get(`SELECT cv.waiting_on, c.email_consent FROM conversations cv JOIN customers c ON c.id = cv.customer_id WHERE gmail_thread_id = 't3'`);
  assert.deepEqual({ ...c3 }, { waiting_on: 'us', email_consent: 'unknown' });
});

test('Gmail re-sync adds only new messages and a new customer message reopens a closed conversation', async () => {
  m.db.run(`UPDATE conversations SET status = 'closed', closed_reason = 'Answered' WHERE gmail_thread_id = 't1'`);
  threads.t1.messages.push(msg('m5', 't1', 'Casey Buyer <buyer@example.com>', 'sales@speedydrone.example', 'Re: Fly More Combo batteries?', 'Great — is it in stock in Toronto?', T0 + 10_800_000));
  const r = await m.gmail.syncGmail();
  assert.equal(r.records, 1);
  const c1 = m.db.get(`SELECT status, waiting_on FROM conversations WHERE gmail_thread_id = 't1'`);
  assert.deepEqual({ ...c1 }, { status: 'open', waiting_on: 'us' });
});

test('sending through Gmail replies in the same thread and is not re-imported', async () => {
  process.env.HQ_MAIL_TRANSPORT = 'gmail';
  try {
    const conv = m.db.get(`SELECT id, customer_id FROM conversations WHERE gmail_thread_id = 't1'`);
    const res = m.outbox.queueEmail({ conversationId: conv.id, customerId: conv.customer_id, subject: 'Re: Fly More Combo batteries?', body: 'Yes — 2 in stock.', mode: 'manual', createdBy: 1 });
    assert.equal(res.status, 'sending');
    await m.outbox.sendPending();
    assert.equal(sent.length, 1);
    assert.equal(sent[0].threadId, 't1');
    const raw = Buffer.from(sent[0].raw.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
    assert.match(raw, /^From: sales@speedydrone\.example/m);
    assert.match(raw, /^In-Reply-To: <m5@mail\.example>/m);
    assert.equal(m.db.get(`SELECT status FROM outbox WHERE id = ?`, res.outboxId).status, 'sent');
    // Gmail now has our sent message in the thread; the next sync must not duplicate it
    threads.t1.messages.push({ ...msg('sent-1', 't1', 'sales@speedydrone.example', 'buyer@example.com', 'Re: Fly More Combo batteries?', 'Yes — 2 in stock.', Date.parse('2026-11-30T15:00:00Z')) });
    const before = m.db.get(`SELECT COUNT(*) n FROM messages WHERE conversation_id = ?`, conv.id).n;
    await m.gmail.syncGmail();
    assert.equal(m.db.get(`SELECT COUNT(*) n FROM messages WHERE conversation_id = ?`, conv.id).n, before);
  } finally {
    delete process.env.HQ_MAIL_TRANSPORT;
  }
});

test('Gmail refuses to import without knowing which mail is sales mail', async () => {
  const saved = process.env.GMAIL_SALES_ADDRESSES;
  delete process.env.GMAIL_SALES_ADDRESSES;
  try {
    await assert.rejects(() => m.gmail.syncGmail(), /which mail is sales mail/);
  } finally {
    process.env.GMAIL_SALES_ADDRESSES = saved;
  }
});

test('Shopify token comes from the client credentials grant and the test call works', async () => {
  assert.match(await m.shopify.testShopify(), /Connected to Test Store/);
});
