import '../env.ts';
// Demo data for SpeedyDrone HQ. Everything is relative to "now", so the Today view is always alive.
// All people, companies and email addresses are fictional (example.* domains). Product names and
// prices are illustrative demo values, not a price list.
import { initSchema, dropAll, insert, run, get, all, setMeta, tx, closeDb, db } from './db.ts';
import { migrate } from './migrate.ts';
import { now, addHours, addMinutes, addDays, localDayAt, fmtLong, nowIso } from '../lib/time.ts';
import { defaultPermissions } from '../lib/auth.ts';
import { round2 } from '../lib/format.ts';

// ───────── deterministic randomness
let seedState = 20261130;
function rnd() {
  seedState = (seedState * 1664525 + 1013904223) % 4294967296;
  return seedState / 4294967296;
}
const pick = <T,>(arr: T[]): T => arr[Math.floor(rnd() * arr.length)];
const between = (a: number, b: number) => a + Math.floor(rnd() * (b - a + 1));
const chance = (p: number) => rnd() < p;

let T: Date;
/** Local day offset at a wall-clock time → ISO. */
const at = (day: number, h = 10, m = 0) => localDayAt(day, h, m, T).toISOString();
const ago = (hours: number) => addHours(T, -hours).toISOString();

const TAX: Record<string, number> = {
  Toronto: 0.13, Mississauga: 0.13, Brampton: 0.13, Markham: 0.13, Ottawa: 0.13, Sudbury: 0.13, Hamilton: 0.13, Oakville: 0.13, Burlington: 0.13, Kitchener: 0.13, London: 0.13,
  Vancouver: 0.12, Burnaby: 0.12, Surrey: 0.12, Richmond: 0.12, Victoria: 0.12, Kelowna: 0.12,
  'Montréal': 0.14975, Laval: 0.14975, Calgary: 0.05, Edmonton: 0.05, Winnipeg: 0.12, Saskatoon: 0.11, Rosetown: 0.05, Halifax: 0.14,
};

function ids<T extends string>(rows: Record<T, number>) { return rows; }

export function seed({ reset = false } = {}) {
  T = now();
  seedState = 20261130;
  if (reset) dropAll();
  initSchema();
  migrate();

  tx(() => {
    setMeta('seeded_at', nowIso());
    setMeta('company', 'SpeedyDrone');

    // ───────── locations & people
    const L = ids({
      TOR: insert('locations', { code: 'TOR', name: 'Toronto Store', kind: 'store', city: 'Toronto', pickup: 1 }),
      VAN: insert('locations', { code: 'VAN', name: 'Vancouver Store', kind: 'store', city: 'Vancouver', pickup: 1 }),
      WH: insert('locations', { code: 'WH', name: 'Mississauga Warehouse', kind: 'warehouse', city: 'Mississauga', pickup: 0 }),
    });
    const user = (name: string, role: string, title: string, loc: number) =>
      insert('users', { name, email: `${name.split(' ')[0].toLowerCase()}@speedydrone.example`, role, title, location_id: loc });
    const U = ids({
      grace: user('Grace Liu', 'owner', 'Owner & General Manager', L.TOR),
      marcus: user('Marcus Chen', 'manager', 'Operations Manager', L.TOR),
      priya: user('Priya Patel', 'sales', 'Sales Lead — Enterprise & Agriculture', L.TOR),
      daniel: user('Daniel Wong', 'sales', 'Sales Associate', L.TOR),
      sofia: user('Sofia Martinez', 'sales', 'Sales Associate', L.VAN),
      ethan: user('Ethan Brooks', 'ops', 'Inventory & Purchasing', L.WH),
      hannah: user('Hannah Kim', 'finance', 'Finance & Bookkeeping', L.TOR),
      leo: user('Leo Tremblay', 'marketing', 'Web & Marketing', L.TOR),
      aisha: user('Aisha Rahman', 'staff', 'Store Associate', L.TOR),
      owen: user('Owen Park', 'staff', 'Store Associate', L.VAN),
    });
    for (const p of defaultPermissions()) run(`INSERT OR IGNORE INTO role_permissions (role, module, level) VALUES (?, ?, ?)`, p.role, p.module, p.level);

    // ───────── catalogue
    const product = (name: string, category: string, page: string | null, model?: string) =>
      insert('products', { name, brand: category === 'service' ? 'SpeedyDrone' : 'DJI', model: model ?? name.replace(/^DJI /, ''), category, page_path: page });
    const P = ids({
      mini5: product('DJI Mini 5 Pro', 'consumer', '/products/dji-mini-5-pro'),
      air3s: product('DJI Air 3S', 'consumer', '/products/dji-air-3s'),
      mavic4: product('DJI Mavic 4 Pro', 'consumer', '/products/dji-mavic-4-pro'),
      avata2: product('DJI Avata 2', 'consumer', '/products/dji-avata-2'),
      m4e: product('DJI Matrice 4E', 'enterprise', '/products/dji-matrice-4e'),
      t50: product('DJI Agras T50', 'agriculture', '/products/dji-agras-t50'),
      t25: product('DJI Agras T25', 'agriculture', '/products/dji-agras-t25'),
      acc: product('Mini 5 Pro Accessories', 'accessory', null, 'Accessories'),
      care: product('DJI Care Refresh', 'service', '/faq', 'Care Refresh'),
      training: product('SpeedyDrone Flight Training', 'service', '/training', 'Training'),
    });
    const S: Record<string, number> = {};
    const skuPrice: Record<string, number> = {};
    const sku = (code: string, prod: number, name: string, kind: string, price: number, cost: number) => {
      S[code] = insert('skus', { sku: code, product_id: prod, name, kind, price, cost, shopify_variant_id: `gid://shopify/ProductVariant/${4410000 + Object.keys(S).length}` });
      skuPrice[code] = price;
    };
    sku('MINI5P-RCN3', P.mini5, 'Mini 5 Pro (DJI RC-N3)', 'unit', 1099, 872);
    sku('MINI5P-RC2', P.mini5, 'Mini 5 Pro with DJI RC 2', 'bundle', 1299, 1031);
    sku('MINI5P-FMC-RC2', P.mini5, 'Mini 5 Pro Fly More Combo (DJI RC 2)', 'bundle', 1549, 1229);
    sku('MINI5P-FMCP-RC2', P.mini5, 'Mini 5 Pro Fly More Combo Plus (DJI RC 2)', 'bundle', 1729, 1372);
    sku('AIR3S-RCN3', P.air3s, 'Air 3S (DJI RC-N3)', 'unit', 1499, 1190);
    sku('AIR3S-FMC-RC2', P.air3s, 'Air 3S Fly More Combo (DJI RC 2)', 'bundle', 2099, 1668);
    sku('MAVIC4P-STD', P.mavic4, 'Mavic 4 Pro (DJI RC 2)', 'unit', 2999, 2380);
    sku('MAVIC4P-CC', P.mavic4, 'Mavic 4 Pro Creator Combo (DJI RC Pro 2)', 'bundle', 4599, 3650);
    sku('AVATA2-FMC', P.avata2, 'Avata 2 Fly More Combo (3 batteries)', 'bundle', 1399, 1110);
    sku('M4E-KIT', P.m4e, 'Matrice 4E kit (RC Plus 2, 2 batteries)', 'bundle', 7790, 6420);
    sku('T50-KIT', P.t50, 'Agras T50 spray kit (2 batteries + charger)', 'bundle', 42500, 36500);
    sku('T50-BATT', P.t50, 'Agras T50 intelligent flight battery', 'accessory', 2650, 2150);
    sku('T25-KIT', P.t25, 'Agras T25 spray kit (2 batteries + charger)', 'bundle', 27900, 23600);
    sku('MINI5P-BATT', P.acc, 'Mini 5 Pro Intelligent Flight Battery', 'accessory', 129, 88);
    sku('MINI5P-BATT-PLUS', P.acc, 'Mini 5 Pro Intelligent Flight Battery Plus', 'accessory', 169, 118);
    sku('ND-MINI5', P.acc, 'Mini 5 Pro ND filter set (ND16/64/256)', 'accessory', 99, 52);
    sku('CARE-MINI5P-1Y', P.care, 'DJI Care Refresh 1-Year (Mini 5 Pro)', 'service', 115, 80);
    sku('CARE-AIR3S-1Y', P.care, 'DJI Care Refresh 1-Year (Air 3S)', 'service', 165, 118);
    sku('TRAIN-BASIC', P.training, 'Basic RPAS Ground School (1 day)', 'service', 299, 90);
    sku('TRAIN-ADV', P.training, 'Advanced RPAS Certificate Prep + Flight Review', 'service', 649, 210);
    sku('TRAIN-AG', P.training, 'Agricultural Spray Operator Training (per operator)', 'service', 1200, 420);

    const box = (code: string, items: Array<[string, number, string?]>) => {
      for (const [item, qty, comp] of items) insert('bundle_contents', { bundle_sku_id: S[code], item, qty, component_sku_id: comp ? S[comp] : null });
    };
    box('MINI5P-RC2', [['Mini 5 Pro aircraft', 1], ['DJI RC 2 screen controller', 1], ['Intelligent Flight Battery', 1, 'MINI5P-BATT'], ['Spare propellers (pair)', 1], ['USB-C cable', 1]]);
    box('MINI5P-FMC-RC2', [['Mini 5 Pro aircraft', 1], ['DJI RC 2 screen controller', 1], ['Intelligent Flight Battery', 3, 'MINI5P-BATT'], ['Two-way charging hub', 1], ['Shoulder bag', 1], ['Spare propellers (pair)', 3]]);
    box('MINI5P-FMCP-RC2', [['Mini 5 Pro aircraft', 1], ['DJI RC 2 screen controller', 1], ['Intelligent Flight Battery Plus (longer flight time)', 3, 'MINI5P-BATT-PLUS'], ['Two-way charging hub', 1], ['Shoulder bag', 1], ['Spare propellers (pair)', 3]]);
    box('AIR3S-FMC-RC2', [['Air 3S aircraft', 1], ['DJI RC 2 screen controller', 1], ['Intelligent Flight Battery', 3], ['Battery charging hub', 1], ['ND filter set', 1], ['Shoulder bag', 1]]);
    box('AVATA2-FMC', [['Avata 2 aircraft', 1], ['Goggles 3', 1], ['RC Motion 3', 1], ['Intelligent Flight Battery', 3], ['Charging hub', 1]]);
    box('M4E-KIT', [['Matrice 4E aircraft', 1], ['DJI RC Plus 2 Enterprise', 1], ['TB30 battery', 2], ['Battery station', 1]]);
    box('T50-KIT', [['Agras T50 aircraft', 1], ['RC Plus remote controller', 1], ['T50 flight battery', 2, 'T50-BATT'], ['C10000 charger', 1]]);
    box('T25-KIT', [['Agras T25 aircraft', 1], ['RC Plus remote controller', 1], ['T25 flight battery', 2], ['Charger', 1]]);
    box('MAVIC4P-CC', [['Mavic 4 Pro aircraft', 1], ['DJI RC Pro 2', 1], ['Intelligent Flight Battery', 3], ['ND filter set', 1], ['Charging hub', 1], ['Bag', 1]]);

    // inventory [TOR, VAN, WH] with reservations
    const inv = (code: string, q: [number, number, number], reserved: [number, number, number] = [0, 0, 0], notes: [string?, string?, string?] = []) => {
      [L.TOR, L.VAN, L.WH].forEach((loc, i) =>
        insert('inventory_levels', { sku_id: S[code], location_id: loc, on_hand: q[i], reserved: reserved[i], reserved_note: notes[i] ?? null, synced_at: ago(i === 1 ? 14 : 0.35) }));
    };
    inv('MINI5P-RCN3', [4, 2, 15]);
    inv('MINI5P-RC2', [1, 3, 12], [1, 0, 2], ['Held for order SD-10431 (pickup tomorrow)', undefined, 'Allocated to 2 online orders']);
    inv('MINI5P-FMC-RC2', [2, 1, 9]);
    inv('MINI5P-FMCP-RC2', [0, 2, 6]);
    inv('AIR3S-RCN3', [2, 3, 7]);
    inv('AIR3S-FMC-RC2', [1, 0, 5]);
    inv('MAVIC4P-STD', [1, 1, 3]);
    inv('MAVIC4P-CC', [0, 1, 2]);
    inv('AVATA2-FMC', [3, 2, 6]);
    inv('M4E-KIT', [0, 0, 1], [0, 0, 1], [undefined, undefined, 'Held for SD-10422 (Northline Inspections)']);
    inv('T50-KIT', [0, 0, 0]);
    inv('T50-BATT', [0, 0, 4]);
    inv('T25-KIT', [0, 0, 1]);
    inv('MINI5P-BATT', [8, 5, 40]);
    inv('MINI5P-BATT-PLUS', [3, 2, 20]);
    inv('ND-MINI5', [6, 4, 18]);

    insert('stock_counts', { sku_id: S['MINI5P-FMC-RC2'], location_id: L.TOR, counted_qty: 1, system_qty: 2, counted_by: U.aisha, counted_at: ago(20), note: 'Shelf + back room checked; one Fly More Combo box not found. Possibly the old demo unit?' });
    insert('stock_counts', { sku_id: S['AIR3S-RCN3'], location_id: L.VAN, counted_qty: 5, system_qty: 3, counted_by: U.owen, counted_at: ago(44), note: 'Two unlabelled boxes in back room — look like a transfer that was never received in the system.' });
    insert('stock_counts', { sku_id: S['MINI5P-BATT'], location_id: L.TOR, counted_qty: 8, system_qty: 8, counted_by: U.aisha, counted_at: ago(20), note: null });

    // ───────── suppliers & purchasing
    const SUP = ids({
      northern: insert('suppliers', { name: 'Northern Drone Distribution', contact_name: 'Rachel Adams', email: 'orders@northern-drone.example', phone: '+1 905 555 0142', lead_time_days: 3, terms: 'Net 30', notes: 'Main DJI consumer/enterprise distributor. Weekly allocation on new releases.' }),
      agritech: insert('suppliers', { name: 'AgriTech Supply Canada', contact_name: 'Paul Girard', email: 'sales@agritech-supply.example', phone: '+1 306 555 0199', lead_time_days: 10, terms: '50% deposit, balance on delivery', notes: 'Agras dealer channel. Ships from Regina.' }),
      skyparts: insert('suppliers', { name: 'SkyParts Wholesale', contact_name: 'Ming Zhao', email: 'wholesale@skyparts.example', phone: '+1 604 555 0110', lead_time_days: 5, terms: 'Net 15', notes: 'Batteries, filters, accessories.' }),
    });
    const sstock = (sup: number, code: string, qty: number, checked: string) => insert('supplier_stock', { supplier_id: sup, sku_id: S[code], qty_available: qty, unit_cost: get<{ cost: number }>('SELECT cost FROM skus WHERE id=?', S[code])!.cost, checked_at: checked });
    for (const [c, q] of [['MINI5P-RCN3', 30], ['MINI5P-RC2', 40], ['MINI5P-FMC-RC2', 25], ['MINI5P-FMCP-RC2', 0], ['AIR3S-RCN3', 12], ['AIR3S-FMC-RC2', 0], ['MAVIC4P-STD', 8], ['MAVIC4P-CC', 6], ['AVATA2-FMC', 10], ['M4E-KIT', 3]] as const) sstock(SUP.northern, c, q, ago(5));
    for (const [c, q] of [['T50-KIT', 2], ['T25-KIT', 4], ['T50-BATT', 12]] as const) sstock(SUP.agritech, c, q, ago(50));
    for (const [c, q] of [['MINI5P-BATT', 200], ['MINI5P-BATT-PLUS', 80], ['ND-MINI5', 60]] as const) sstock(SUP.skyparts, c, q, ago(26));

    const po = (number: string, sup: number, status: string, shipTo: number, ordered: string | null, expected: string | null, lines: Array<[string, number]>, notes?: string) => {
      const id = insert('purchase_orders', { number, supplier_id: sup, status, ship_to_location_id: shipTo, ordered_at: ordered, expected_at: expected, created_by: U.ethan, notes: notes ?? null });
      const lineIds = lines.map(([c, q]) => insert('po_lines', { po_id: id, sku_id: S[c], qty_ordered: q, unit_cost: get<{ cost: number }>('SELECT cost FROM skus WHERE id=?', S[c])!.cost }));
      return { id, lineIds };
    };
    const po1036 = po('PO-1036', SUP.skyparts, 'received', L.WH, at(-12), at(-7), [['MINI5P-BATT', 40], ['MINI5P-BATT-PLUS', 20]]);
    const r1 = insert('receipts', { po_id: po1036.id, location_id: L.WH, received_at: at(-7, 11), received_by: U.ethan, note: 'All cartons OK.' });
    insert('receipt_lines', { receipt_id: r1, po_line_id: po1036.lineIds[0], sku_id: S['MINI5P-BATT'], qty_received: 40 });
    insert('receipt_lines', { receipt_id: r1, po_line_id: po1036.lineIds[1], sku_id: S['MINI5P-BATT-PLUS'], qty_received: 20 });
    const po1039 = po('PO-1039', SUP.northern, 'partial', L.WH, at(-9), at(-3), [['AIR3S-FMC-RC2', 8]], 'Distributor short-shipped; remaining 3 backordered with no firm date.');
    const r2 = insert('receipts', { po_id: po1039.id, location_id: L.WH, received_at: at(-2, 14), received_by: U.ethan, note: '5 of 8 received. Packing slip says 3 on backorder.' });
    insert('receipt_lines', { receipt_id: r2, po_line_id: po1039.lineIds[0], sku_id: S['AIR3S-FMC-RC2'], qty_received: 5 });
    po('PO-1042', SUP.northern, 'ordered', L.TOR, at(-3, 15), at(2, 12), [['MINI5P-RC2', 10], ['MINI5P-FMC-RC2', 6]], 'Holiday top-up for Toronto store.');
    const po1044 = po('PO-1044', SUP.agritech, 'draft', L.WH, null, null, [['T50-KIT', 1], ['T50-BATT', 2]], 'Place only after Prairie Valley Farms accepts Q-2051. AgriTech needs 50% deposit.');
    po('PO-1045', SUP.northern, 'ordered', L.VAN, at(-1, 10), at(4, 12), [['MAVIC4P-CC', 2], ['AVATA2-FMC', 3]]);

    // ───────── customers
    const cust = (c: Record<string, unknown>) => insert('customers', { email_consent: 'granted', consent_source: 'Checkout opt-in', created_at: at(-120), ...c });
    const C = ids({
      jordan: cust({ name: 'Jordan Ellis', email: 'jordan.ellis@example.com', phone: '+1 416 555 0101', city: 'Toronto', segment: 'consumer', source: 'Google organic', created_at: ago(3), consent_source: 'Email inquiry (implied, 6 months)', email_consent: 'unknown' }),
      ray: cust({ name: 'Ray Kowalski', email: 'ray@prairievalley.example', phone: '+1 306 555 0122', company: 'Prairie Valley Farms', city: 'Rosetown', segment: 'agriculture', owner_id: U.priya, source: 'Web form — Agras T50 page', created_at: at(-14), consent_source: 'Web form opt-in', consent_at: at(-14) }),
      michelle: cust({ name: 'Michelle Fournier', email: 'michelle@fourniergrain.example', phone: '+1 204 555 0133', company: 'Fournier Grain Co.', city: 'Winnipeg', segment: 'agriculture', owner_id: U.priya, source: 'Email', created_at: at(-20), email_consent: 'transactional_only', consent_source: 'Business inquiry — no marketing opt-in' }),
      kevin: cust({ name: "Kevin O'Brien", email: 'kevin@northline-inspections.example', phone: '+1 705 555 0144', company: 'Northline Inspections', city: 'Sudbury', segment: 'enterprise', owner_id: U.priya, source: 'Referral', created_at: at(-18) }),
      sarah: cust({ name: 'Sarah Mitchell', email: 'sarah.mitchell@example.net', phone: '+1 647 555 0155', city: 'Toronto', segment: 'consumer', owner_id: U.daniel, source: 'Walk-in', created_at: at(-9) }),
      liam: cust({ name: 'Liam Nguyen', email: 'liam.nguyen@example.com', phone: '+1 905 555 0166', city: 'Mississauga', segment: 'prosumer', owner_id: U.daniel, source: 'Google organic', created_at: at(-26), consent_source: 'Contact form opt-in', consent_at: at(-26) }),
      emma: cust({ name: 'Emma Thompson', email: 'emma.t@example.org', phone: '+1 604 555 0177', city: 'Vancouver', segment: 'prosumer', owner_id: U.sofia, source: 'Instagram', created_at: at(-58) }),
      noah: cust({ name: 'Noah Singh', email: 'noah.singh@example.com', city: 'Brampton', segment: 'consumer', owner_id: U.daniel, source: 'Google ads', created_at: at(-17) }),
      olivia: cust({ name: 'Olivia Brown', email: 'olivia.brown@example.net', city: 'Ottawa', segment: 'consumer', owner_id: U.daniel, source: 'Newsletter', created_at: at(-16), email_consent: 'revoked', consent_source: 'Unsubscribed via newsletter footer', consent_at: at(-10) }),
      mateo: cust({ name: 'Mateo Rossi', email: 'mateo.rossi@example.com', phone: '+1 416 555 0188', city: 'Toronto', segment: 'consumer', owner_id: U.daniel, source: 'Phone', created_at: at(-12), do_not_contact: 1, notes: 'Asked us not to email — prefers a phone call.' }),
      chloe: cust({ name: 'Chloé Dubois', email: 'chloe.dubois@example.org', city: 'Montréal', segment: 'consumer', owner_id: U.sofia, source: 'Google organic', created_at: at(-9) }),
      ben: cust({ name: 'Ben Carter', email: 'bcarter@haltonfire.example', phone: '+1 905 555 0199', company: 'Halton Fire & Rescue', city: 'Burlington', segment: 'public_safety', owner_id: U.priya, source: 'Trade show', created_at: at(-25) }),
      ava: cust({ name: 'Ava Wilson', email: 'ava.wilson@example.com', city: 'Burnaby', segment: 'consumer', owner_id: U.sofia, source: 'Online store', created_at: at(-8) }),
      zoe: cust({ name: 'Zoe Campbell', email: 'zoe@campbellsurveying.example', company: 'Campbell Surveying Ltd.', city: 'Hamilton', segment: 'enterprise', owner_id: U.priya, source: 'Phone', created_at: at(-7), email_consent: 'transactional_only' }),
      william: cust({ name: 'William Scott', email: 'will.scott@example.net', city: 'Oakville', segment: 'consumer', source: 'Online store', created_at: at(-125) }),
      amelia: cust({ name: 'Amelia Hughes', email: 'amelia.hughes@example.com', city: 'Toronto', segment: 'consumer', owner_id: U.daniel, source: 'Walk-in', created_at: at(-41) }),
      farhan: cust({ name: 'Farhan Ali', email: 'farhan@alifamilyfarms.example', company: 'Ali Family Farms', city: 'Kitchener', segment: 'agriculture', source: 'Web form — Agras T25 page', created_at: ago(5), email_consent: 'unknown', consent_source: 'Web form (no opt-in box ticked)' }),
    });

    // ───────── helpers for threads, quotes, orders
    const custRow = (id: number) => get<{ name: string; email: string; city: string }>('SELECT name, email, city FROM customers WHERE id=?', id)!;
    const act = (entity_type: string, entity_id: number, action: string, detail: string, at_: string, user_id: number | null, customer_id: number | null) =>
      insert('activity', { at: at_, user_id, entity_type, entity_id, action, detail, customer_id });

    const conv = (c: Record<string, unknown>) => {
      const id = insert('conversations', { mailbox: 'sales@', status: 'open', ...c });
      act('conversation', id, 'created', `Inquiry: ${c.subject}`, String(c.created_at), null, Number(c.customer_id));
      return id;
    };
    const msg = (conversation_id: number, direction: 'in' | 'out' | 'note', body: string, sent_at: string, author?: number) => {
      const cv = get<{ customer_id: number; subject: string }>('SELECT customer_id, subject FROM conversations WHERE id=?', conversation_id)!;
      const cr = custRow(cv.customer_id);
      const id = insert('messages', {
        conversation_id, direction, body, sent_at, author_user_id: author ?? null, subject: direction === 'note' ? null : `Re: ${cv.subject}`,
        from_addr: direction === 'in' ? cr.email : direction === 'out' ? 'sales@speedydrone.example' : null,
        to_addr: direction === 'out' ? cr.email : direction === 'in' ? 'sales@speedydrone.example' : null,
      });
      if (direction === 'in') run('UPDATE conversations SET last_inbound_at = ? WHERE id = ? AND (last_inbound_at IS NULL OR last_inbound_at < ?)', sent_at, conversation_id, sent_at);
      if (direction === 'out') run('UPDATE conversations SET last_outbound_at = ? WHERE id = ? AND (last_outbound_at IS NULL OR last_outbound_at < ?)', sent_at, conversation_id, sent_at);
      return id;
    };
    const opp = (o: Record<string, unknown>) => {
      const id = insert('opportunities', o);
      act('opportunity', id, 'created', `Opportunity: ${o.title}`, String(o.created_at), Number(o.owner_id ?? null) || null, Number(o.customer_id));
      return id;
    };
    let quoteNo = 1950;
    const quote = (q: { customer_id: number; conversation_id?: number; opportunity_id?: number; lines: Array<[string, number, number?]>; status: string; created_at: string; sent_at?: string; follow_up_at?: string | null; valid_days?: number; follow_up_count?: number; by: number; taxRate?: number; number?: string }) => {
      const cr = custRow(q.customer_id);
      const rate = q.taxRate ?? TAX[cr.city] ?? 0.13;
      const subtotal = round2(q.lines.reduce((s, [c, n, p]) => s + n * (p ?? skuPrice[c]), 0));
      const tax = round2(subtotal * rate);
      const number = q.number ?? `Q-${++quoteNo}`;
      const id = insert('quotes', {
        number, customer_id: q.customer_id, conversation_id: q.conversation_id ?? null, opportunity_id: q.opportunity_id ?? null, status: q.status,
        subtotal, tax, total: round2(subtotal + tax), created_by: q.by, created_at: q.created_at, sent_at: q.sent_at ?? null,
        valid_until: q.sent_at ? addDays(q.sent_at, q.valid_days ?? 30).toISOString() : null, follow_up_at: q.follow_up_at ?? null, follow_up_count: q.follow_up_count ?? 0,
      });
      for (const [c, n, p] of q.lines) insert('quote_lines', { quote_id: id, sku_id: S[c], description: get<{ name: string }>('SELECT name FROM skus WHERE id=?', S[c])!.name, qty: n, unit_price: p ?? skuPrice[c] });
      if (q.sent_at) act('quote', id, 'sent', `${number} sent — CAD ${round2(subtotal + tax).toFixed(2)}`, q.sent_at, q.by, q.customer_id);
      return id;
    };
    let orderNo = 10000;
    const RESERVED_ORDERS = new Set(['SD-10181', 'SD-10301', 'SD-10344', 'SD-10370', 'SD-10388', 'SD-10405', 'SD-10419', 'SD-10422', 'SD-10431']);
    const nextOrderNo = () => { let n: string; do { n = `SD-${++orderNo}`; } while (RESERVED_ORDERS.has(n)); return n; };
    const bankSyncedThrough = addHours(T, -50).toISOString(); // bank feed last succeeded ~2 days ago
    const order = (o: { customer_id: number | null; channel: string; location: number; placed_at: string; lines: Array<[string, number, number?]>; fulfillment?: string; pay?: string; payStatus?: 'paid' | 'unpaid'; number?: string; quote_id?: number; opportunity_id?: number; note?: string; bankMatch?: boolean; taxRate?: number }) => {
      const city = o.customer_id ? custRow(o.customer_id).city : o.location === L.VAN ? 'Vancouver' : 'Toronto';
      const rate = o.taxRate ?? (o.channel === 'store' ? (o.location === L.VAN ? 0.12 : 0.13) : TAX[city] ?? 0.13);
      const subtotal = round2(o.lines.reduce((s, [c, n, p]) => s + n * (p ?? skuPrice[c]), 0));
      const tax = round2(subtotal * rate);
      const total = round2(subtotal + tax);
      const number = o.number ?? nextOrderNo();
      const source_key = o.channel === 'store' ? (o.location === L.VAN ? 'shopify_pos_van' : 'shopify_pos_tor') : 'shopify_online';
      const id = insert('orders', {
        number, customer_id: o.customer_id, channel: o.channel, location_id: o.location, source_key, status: 'open',
        fulfillment_status: o.fulfillment ?? (o.channel === 'store' ? 'picked_up' : 'delivered'), subtotal, tax, shipping: 0, total, placed_at: o.placed_at,
        quote_id: o.quote_id ?? null, opportunity_id: o.opportunity_id ?? null, shopify_order_id: `gid://shopify/Order/${7700000 + id_seq++}`, note: o.note ?? null,
      });
      for (const [c, n, p] of o.lines) insert('order_lines', { order_id: id, sku_id: S[c], qty: n, unit_price: p ?? skuPrice[c] });
      let paymentId: number | null = null;
      if (o.payStatus !== 'unpaid') {
        const method = o.pay ?? (o.channel === 'store' ? pick(['card', 'card', 'card', 'cash']) : 'card');
        const captured = addMinutes(o.placed_at, 2).toISOString();
        paymentId = insert('payments', { order_id: id, amount: total, method, gateway: method === 'card' ? 'Shopify Payments' : method === 'wire' ? 'Bank wire (manual)' : method === 'etransfer' ? 'Interac e-Transfer (manual)' : 'Cash drawer', gateway_ref: method === 'card' ? `ch_${(id * 7919).toString(36)}` : method === 'wire' ? `WIRE-${88000 + id}` : null, captured_at: captured });
        const posted = addDays(captured, method === 'card' ? 2 : 1).toISOString();
        if ((o.bankMatch ?? true) && posted <= bankSyncedThrough) {
          insert('bank_transactions', { posted_at: posted, amount: total, description: method === 'card' ? 'SHOPIFY PAYMENTS PAYOUT' : method === 'cash' ? 'BRANCH DEPOSIT' : 'INCOMING TRANSFER', reference: number, matched_payment_id: paymentId, account: 'Operating ••4410' });
        }
      }
      act('order', id, 'placed', `${number} placed (${o.channel}) — CAD ${total.toFixed(2)}`, o.placed_at, null, o.customer_id);
      return { id, number, total, paymentId };
    };
    let id_seq = 1;

    // ───────── STORY 1: Jordan — "Mini 5 Pro with RC 2 in stock at Toronto? pick up today"
    const cJordan = conv({ customer_id: C.jordan, subject: 'Mini 5 Pro with RC 2 — in stock at Toronto?', channel: 'email', waiting_on: 'us', assigned_to: U.daniel, product_sku_id: S['MINI5P-RC2'], topic: 'stock_check', created_at: ago(3.2), gmail_thread_id: 'thr_18c2f1' });
    msg(cJordan, 'in', "Hi there,\n\nDo you have the DJI Mini 5 Pro with the RC 2 controller in stock at your Toronto store? I'd like to pick it up today after work (around 6pm) if possible.\n\nThanks,\nJordan", ago(3.2));
    msg(cJordan, 'note', 'Shopify shows 1 at TOR but it is reserved. Asked Aisha to physically check before I reply.', ago(2.6), U.daniel);
    act('conversation', cJordan, 'assigned', 'Assigned to Daniel Wong', ago(3), U.marcus, C.jordan);
    // a separate pickup order that holds the only TOR unit
    const holdOrder = order({ customer_id: null, channel: 'online', location: L.TOR, placed_at: ago(26), lines: [['MINI5P-RC2', 1]], fulfillment: 'ready_for_pickup', number: 'SD-10431', note: 'In-store pickup at Toronto — customer collecting tomorrow.' });
    void holdOrder;

    // ───────── STORY 2: Prairie Valley — Agras T50 quote, follow-up date passed, no reply
    const oRay = opp({ customer_id: C.ray, title: 'Prairie Valley — Agras T50 setup + training', stage: 'quoted', value: 50200, owner_id: U.priya, source: 'Web form', created_at: at(-14, 9), expected_close_at: at(10), next_step: 'Follow up on Q-2051; financing rate sheet' });
    const cRay = conv({ customer_id: C.ray, subject: 'Agras T50 for 2,000 acres canola — pricing & financing', channel: 'web_form', waiting_on: 'customer', assigned_to: U.priya, product_sku_id: S['T50-KIT'], opportunity_id: oRay, topic: 'quote_request', created_at: at(-14, 8, 40), next_follow_up_at: at(-1, 10), follow_up_note: 'Check in on Q-2051' });
    msg(cRay, 'in', "We farm about 2,000 acres of canola and wheat near Rosetown. Looking at the Agras T50 for fungicide application next season. What does a complete setup cost with enough batteries to keep flying, and do you offer financing? We'd also need training for two operators.\n\n— Ray Kowalski, Prairie Valley Farms", at(-14, 8, 40));
    msg(cRay, 'out', "Thanks Ray — for 2,000 acres you'll want the T50 kit plus two extra flight batteries so one set charges while the other flies. I'll put together a quote including spray operator training for two people.\n\nOn financing: we work with an equipment lender offering 24- and 36-month terms. I'll send the rate sheet with the quote.\n\nPriya", at(-13, 11), U.priya);
    msg(cRay, 'in', "Sounds good. Please include the training. We're aiming to have this sorted well before spring.", at(-11, 16));
    const qRay = quote({ customer_id: C.ray, conversation_id: cRay, opportunity_id: oRay, lines: [['T50-KIT', 1], ['T50-BATT', 2], ['TRAIN-AG', 2]], status: 'sent', created_at: at(-8, 9), sent_at: at(-8, 10), follow_up_at: at(-1, 10), by: U.priya, number: 'Q-2051' });
    msg(cRay, 'out', "Hi Ray,\n\nAttached is quote Q-2051: Agras T50 spray kit, two extra T50 flight batteries, and Agricultural Spray Operator Training for two operators. The quote is valid for 30 days.\n\nI'm still waiting on the lender's updated rate sheet and will forward it as soon as I have it. I'll check in next week.\n\nPriya", at(-8, 10), U.priya);
    run('UPDATE purchase_orders SET quote_id = ? WHERE id = ?', qRay, po1044.id);

    // ───────── STORY 3: Fournier Grain — customer defers: supervisor on vacation until a date
    const backDate = localDayAt(8, 9, 0, T);
    const oMich = opp({ customer_id: C.michelle, title: 'Fournier Grain — Agras T25', stage: 'quoted', value: 29100, owner_id: U.priya, source: 'Email', created_at: at(-20, 10), expected_close_at: at(20), next_step: 'Decision after supervisor returns' });
    const cMich = conv({ customer_id: C.michelle, subject: 'Agras T25 quote for spring', channel: 'email', waiting_on: 'us', assigned_to: U.priya, product_sku_id: S['T25-KIT'], opportunity_id: oMich, topic: 'quote_request', created_at: at(-20, 10), next_follow_up_at: at(-5, 10) });
    msg(cMich, 'in', 'Hello, we would like pricing on the Agras T25 for about 900 acres of mixed grain. Is the T25 enough or should we be looking at the T50?\n\nMichelle Fournier\nFournier Grain Co.', at(-20, 10));
    msg(cMich, 'out', "Hi Michelle — for 900 acres the T25 is the right fit; the T50 only pays off above ~1,500 acres. I'll prepare a quote with operator training.\n\nPriya", at(-19, 9), U.priya);
    quote({ customer_id: C.michelle, conversation_id: cMich, opportunity_id: oMich, lines: [['T25-KIT', 1], ['TRAIN-AG', 1]], status: 'sent', created_at: at(-12, 9), sent_at: at(-12, 9, 30), follow_up_at: at(-5, 10), by: U.priya, number: 'Q-2047', taxRate: 0.05 });
    msg(cMich, 'out', 'Hi Michelle, quote Q-2047 is attached (Agras T25 kit + operator training). Happy to walk through it on a call.\n\nPriya', at(-12, 9, 30), U.priya);
    msg(cMich, 'in', `Thanks Priya, the quote looks reasonable. Our operations supervisor, Luc, is on vacation until ${fmtLong(backDate)} — we'll make a decision once he's back. Please hold off until then.\n\nMichelle`, at(-3, 14, 20));

    // ───────── STORY 4: Northline — quoted, then ordered online → stop chasing
    const oKev = opp({ customer_id: C.kevin, title: 'Northline — Matrice 4E for pipeline inspection', stage: 'quoted', value: 8439, owner_id: U.priya, source: 'Referral', created_at: at(-18, 11), expected_close_at: at(5) });
    const cKev = conv({ customer_id: C.kevin, subject: 'Matrice 4E for pipeline inspection work', channel: 'email', waiting_on: 'customer', assigned_to: U.priya, product_sku_id: S['M4E-KIT'], opportunity_id: oKev, topic: 'quote_request', created_at: at(-18, 11), next_follow_up_at: at(1, 10) });
    msg(cKev, 'in', "Hi, we're expanding our pipeline inspection work and need a thermal-capable platform. Is the Matrice 4E the right choice, and do you offer training for the advanced certificate?\n\nKevin", at(-18, 11));
    msg(cKev, 'out', 'Hi Kevin — the 4E is mapping-focused; for thermal you would want the 4T, but for your corridor mapping the 4E is great. Quote coming with the advanced certificate prep course.\n\nPriya', at(-17, 10), U.priya);
    quote({ customer_id: C.kevin, conversation_id: cKev, opportunity_id: oKev, lines: [['M4E-KIT', 1], ['TRAIN-ADV', 1]], status: 'sent', created_at: at(-10, 9), sent_at: at(-10, 9, 15), follow_up_at: at(1, 10), by: U.priya, number: 'Q-2049' });
    msg(cKev, 'out', 'Quote Q-2049 attached: Matrice 4E kit + Advanced RPAS Certificate Prep. Valid 30 days.\n\nPriya', at(-10, 9, 15), U.priya);
    order({ customer_id: C.kevin, channel: 'online', location: L.WH, placed_at: at(-2, 21, 5), lines: [['M4E-KIT', 1]], fulfillment: 'unfulfilled', number: 'SD-10422', note: 'Ordered via website. Ship to Sudbury office.' });

    // ───────── STORY 5: Sarah — CAD 1,200 order, CAD 100 refund (price match)
    const sarahOrder = order({ customer_id: C.sarah, channel: 'store', location: L.TOR, placed_at: at(-9, 13, 10), lines: [['MINI5P-RCN3', 1, 949], ['CARE-MINI5P-1Y', 1, 112.95]], pay: 'card', number: 'SD-10388' });
    // bank posting for the payment already matched by order() (captured 9 days ago)
    const sarahRefund = insert('refunds', { order_id: sarahOrder.id, amount: 100, reason: 'Black Friday price match', status: 'processed', requested_at: at(-2, 10), processed_at: at(-1, 15), requested_by: U.daniel, verified_by: U.hannah, gateway_ref: 're_bf100' });
    act('refund', sarahRefund, 'processed', 'CAD 100.00 refunded to card (price match)', at(-1, 15), U.hannah, C.sarah);
    const cSarah = conv({ customer_id: C.sarah, subject: 'Price match — Mini 5 Pro', channel: 'email', waiting_on: 'none', status: 'closed', closed_reason: 'Resolved — refund issued', assigned_to: U.daniel, product_sku_id: S['MINI5P-RCN3'], topic: 'price_match', created_at: at(-3, 9) });
    msg(cSarah, 'in', 'I bought the Mini 5 Pro at your Toronto store last week and it is now $100 cheaper for Black Friday. Can you price match?\n\nSarah', at(-3, 9));
    msg(cSarah, 'out', "Hi Sarah — absolutely. We've refunded CAD 100 to the card you paid with; it can take 3–5 business days to show up.\n\nDaniel", at(-1, 15, 10), U.daniel);

    // ───────── STORY 6: Liam — Google → product page → form → quote → store purchase → training interest
    const oLiam = opp({ customer_id: C.liam, title: 'Liam — Mini 5 Pro Fly More Combo', stage: 'won', value: 1664, owner_id: U.daniel, source: 'Web form', created_at: at(-26, 15), closed_at: at(-22, 12) });
    const cLiam = conv({ customer_id: C.liam, subject: 'How many batteries come with the Fly More Combo?', channel: 'web_form', waiting_on: 'none', status: 'closed', closed_reason: 'Purchased', assigned_to: U.daniel, product_sku_id: S['MINI5P-FMC-RC2'], opportunity_id: oLiam, topic: 'fmc_batteries', created_at: at(-26, 14, 52) });
    msg(cLiam, 'in', 'How many batteries come with the Mini 5 Pro Fly More Combo? And is the RC 2 screen bright enough for sunny days?\n\nLiam', at(-26, 14, 52));
    msg(cLiam, 'out', "Hi Liam — the Fly More Combo includes three Intelligent Flight Batteries plus the two-way charging hub. The RC 2 screen is 700 nits, fine in most daylight; a sunshade helps at midday. I've attached a quote with Care Refresh included.\n\nDaniel", at(-26, 16), U.daniel);
    const qLiam = quote({ customer_id: C.liam, conversation_id: cLiam, opportunity_id: oLiam, lines: [['MINI5P-FMC-RC2', 1], ['CARE-MINI5P-1Y', 1]], status: 'accepted', created_at: at(-26, 15, 50), sent_at: at(-26, 16), by: U.daniel, number: 'Q-2040' });
    msg(cLiam, 'in', "Great, thanks. I'll come by the Toronto store on Saturday.", at(-24, 19));
    const liamOrder = order({ customer_id: C.liam, channel: 'store', location: L.TOR, placed_at: at(-22, 12), lines: [['MINI5P-FMC-RC2', 1], ['CARE-MINI5P-1Y', 1]], quote_id: qLiam, opportunity_id: oLiam, number: 'SD-10370' });
    void liamOrder;
    const cLiam2 = conv({ customer_id: C.liam, subject: 'Advanced certificate course?', channel: 'email', waiting_on: 'customer', assigned_to: U.daniel, product_sku_id: S['TRAIN-ADV'], topic: 'training', created_at: at(-6, 20), next_follow_up_at: at(3, 10), follow_up_note: 'Customer checking dates with work' });
    msg(cLiam2, 'in', "Hi, I bought my Mini 5 Pro from you last month. I'm thinking about getting my advanced certificate so I can do real-estate shoots closer to buildings and people. Do you offer a course?\n\nLiam", at(-6, 20));
    msg(cLiam2, 'out', 'Hi Liam — yes, our Advanced RPAS Certificate Prep + Flight Review runs twice a month in Toronto. Next sessions are on the 7th and the 21st. Want me to hold a seat?\n\nDaniel', at(-5, 10), U.daniel);
    msg(cLiam2, 'in', "Thanks, I'll check dates with work and get back to you.", at(-4, 18));

    // ───────── STORY 7: Emma — bought Air 3S, asked about basic certificate, no follow-up date
    order({ customer_id: C.emma, channel: 'store', location: L.VAN, placed_at: at(-58, 15), lines: [['AIR3S-FMC-RC2', 1], ['CARE-AIR3S-1Y', 1]], number: 'SD-10301' });
    const cEmma = conv({ customer_id: C.emma, subject: 'Courses for the basic certificate?', channel: 'email', waiting_on: 'customer', assigned_to: U.sofia, product_sku_id: S['TRAIN-BASIC'], topic: 'training', created_at: at(-7, 12) });
    msg(cEmma, 'in', "Hi! I bought the Air 3S from your Vancouver store in October. Do you offer courses for the basic certificate? I'd like to get licensed before flying at our cabin.\n\nEmma", at(-7, 12));
    msg(cEmma, 'out', 'Hi Emma — yes! Basic RPAS Ground School runs monthly at the Vancouver store, and the online exam is done the same week. I can send dates whenever you are ready.\n\nSofia', at(-6, 11), U.sofia);

    // ───────── STORY 8–11: quotes with no reply (undecided), with consent differences
    const oNoah = opp({ customer_id: C.noah, title: 'Noah — Mavic 4 Pro Creator Combo', stage: 'quoted', value: 4599, owner_id: U.daniel, source: 'Google ads', created_at: at(-17, 13), expected_close_at: at(7) });
    const cNoah = conv({ customer_id: C.noah, subject: 'Mavic 4 Pro Creator Combo price?', channel: 'email', waiting_on: 'customer', assigned_to: U.daniel, product_sku_id: S['MAVIC4P-CC'], opportunity_id: oNoah, topic: 'quote_request', created_at: at(-17, 13), next_follow_up_at: at(0, 9) });
    msg(cNoah, 'in', "What's your best price on the Mavic 4 Pro Creator Combo? I shoot weddings and want the RC Pro 2.\n\nNoah", at(-17, 13));
    quote({ customer_id: C.noah, conversation_id: cNoah, opportunity_id: oNoah, lines: [['MAVIC4P-CC', 1]], status: 'sent', created_at: at(-16, 10), sent_at: at(-16, 10, 30), follow_up_at: at(0, 9), follow_up_count: 1, by: U.daniel, number: 'Q-2043' });
    msg(cNoah, 'out', 'Hi Noah — quote Q-2043 attached for the Creator Combo. It includes the RC Pro 2 and three batteries.\n\nDaniel', at(-16, 10, 30), U.daniel);
    msg(cNoah, 'out', 'Hi Noah, just checking whether you had any questions on the Creator Combo quote. Happy to arrange a hands-on at the Toronto store.\n\nDaniel', at(-9, 11), U.daniel);

    const oOl = opp({ customer_id: C.olivia, title: 'Olivia — Avata 2 Fly More Combo', stage: 'quoted', value: 1399, owner_id: U.daniel, source: 'Newsletter', created_at: at(-16, 9), expected_close_at: at(3) });
    const cOl = conv({ customer_id: C.olivia, subject: 'Avata 2 bundle question', channel: 'email', waiting_on: 'customer', assigned_to: U.daniel, product_sku_id: S['AVATA2-FMC'], opportunity_id: oOl, topic: 'quote_request', created_at: at(-16, 9), next_follow_up_at: at(-1, 10) });
    msg(cOl, 'in', 'Is the Avata 2 Fly More Combo the one with three batteries? Could you send a quote?', at(-16, 9));
    quote({ customer_id: C.olivia, conversation_id: cOl, opportunity_id: oOl, lines: [['AVATA2-FMC', 1]], status: 'sent', created_at: at(-15, 10), sent_at: at(-15, 10, 10), follow_up_at: at(-1, 10), by: U.daniel, number: 'Q-2044' });
    msg(cOl, 'out', 'Yes — three batteries, Goggles 3 and RC Motion 3. Quote Q-2044 attached.\n\nDaniel', at(-15, 10, 10), U.daniel);

    const oMat = opp({ customer_id: C.mateo, title: 'Mateo — Air 3S', stage: 'quoted', value: 1499, owner_id: U.daniel, source: 'Phone', created_at: at(-12, 15), expected_close_at: at(4) });
    const cMat = conv({ customer_id: C.mateo, subject: 'Air 3S quote (phone inquiry)', channel: 'phone', waiting_on: 'customer', assigned_to: U.daniel, product_sku_id: S['AIR3S-RCN3'], opportunity_id: oMat, topic: 'quote_request', created_at: at(-12, 15), next_follow_up_at: at(-2, 10) });
    msg(cMat, 'note', 'Phone call: wants Air 3S base kit, comparing with Mini 5 Pro. Asked us NOT to email — will call back or prefers a call.', at(-12, 15), U.daniel);
    quote({ customer_id: C.mateo, conversation_id: cMat, opportunity_id: oMat, lines: [['AIR3S-RCN3', 1]], status: 'sent', created_at: at(-11, 10), sent_at: at(-11, 10, 5), follow_up_at: at(-2, 10), by: U.daniel, number: 'Q-2045' });

    const oChl = opp({ customer_id: C.chloe, title: 'Chloé — Mini 5 Pro Fly More Combo Plus', stage: 'quoted', value: 1898, owner_id: U.sofia, source: 'Google organic', created_at: at(-9, 10), expected_close_at: at(5) });
    const cChl = conv({ customer_id: C.chloe, subject: 'Fly More Combo Plus — shipping to Montréal?', channel: 'email', waiting_on: 'customer', assigned_to: U.sofia, product_sku_id: S['MINI5P-FMCP-RC2'], opportunity_id: oChl, topic: 'fmc_vs_plus', created_at: at(-9, 10), next_follow_up_at: at(-1, 10) });
    msg(cChl, 'in', "Bonjour! What's the difference between the Fly More Combo and the Combo Plus? If the Plus batteries really fly longer I'd take it with one extra battery, shipped to Montréal.\n\nChloé", at(-9, 10));
    quote({ customer_id: C.chloe, conversation_id: cChl, opportunity_id: oChl, lines: [['MINI5P-FMCP-RC2', 1], ['MINI5P-BATT-PLUS', 1]], status: 'sent', created_at: at(-8, 11), sent_at: at(-8, 11, 20), follow_up_at: at(-1, 10), by: U.sofia, number: 'Q-2046' });
    msg(cChl, 'out', 'Bonjour Chloé — the Plus comes with three Intelligent Flight Battery Plus packs (longer flight time, slightly heavier). Quote Q-2046 attached with one extra Plus battery and free shipping to Montréal.\n\nSofia', at(-8, 11, 20), U.sofia);

    // ───────── STORY 12: Halton Fire — replied with a question + a date (human must answer)
    const oBen = opp({ customer_id: C.ben, title: 'Halton Fire — 2× Matrice 4E for SAR', stage: 'negotiating', value: 15580, owner_id: U.priya, source: 'Trade show', created_at: at(-25, 10), expected_close_at: at(16), next_step: 'Council budget meeting in December' });
    const cBen = conv({ customer_id: C.ben, subject: 'Matrice 4E ×2 — search and rescue program', channel: 'email', waiting_on: 'us', assigned_to: U.priya, product_sku_id: S['M4E-KIT'], opportunity_id: oBen, topic: 'quote_request', created_at: at(-25, 10), next_follow_up_at: at(2, 10) });
    msg(cBen, 'in', 'Following up from the trade show — we need two Matrice 4E kits for our SAR program. Please quote with training for four pilots.\n\nBen Carter, Halton Fire & Rescue', at(-25, 10));
    quote({ customer_id: C.ben, conversation_id: cBen, opportunity_id: oBen, lines: [['M4E-KIT', 2], ['TRAIN-ADV', 4]], status: 'sent', created_at: at(-6, 9), sent_at: at(-6, 9, 30), follow_up_at: at(2, 10), by: U.priya, number: 'Q-2048' });
    msg(cBen, 'out', 'Hi Ben — quote Q-2048 attached for 2× Matrice 4E kits and advanced certificate prep for four pilots.\n\nPriya', at(-6, 9, 30), U.priya);
    msg(cBen, 'in', `Thanks Priya. The purchase has to be approved at the December council meeting. Can you hold this pricing until ${fmtLong(localDayAt(15, 9, 0, T))}?\n\nBen`, at(-2, 15, 45));

    // ───────── STORY 13: Ava — damaged on arrival, refund requested, waiting on us
    const avaOrder = order({ customer_id: C.ava, channel: 'online', location: L.WH, placed_at: at(-8, 19), lines: [['MINI5P-RC2', 1]], fulfillment: 'delivered', number: 'SD-10405' });
    insert('shipments', { order_id: avaOrder.id, carrier: 'Canada Post', tracking: '7023 4410 1188 2201', shipped_at: at(-7, 15), delivered_at: at(-5, 13), status: 'delivered' });
    const avaRefund = insert('refunds', { order_id: avaOrder.id, amount: avaOrder.total, reason: 'Damaged on arrival — cracked front arm (photos received)', status: 'requested', requested_at: at(-3, 10), requested_by: U.sofia });
    act('refund', avaRefund, 'requested', `Refund requested CAD ${avaOrder.total.toFixed(2)} — damaged on arrival`, at(-3, 10), U.sofia, C.ava);
    const cAva = conv({ customer_id: C.ava, subject: 'Drone arrived with a cracked arm', channel: 'email', waiting_on: 'us', assigned_to: U.sofia, product_sku_id: S['MINI5P-RC2'], topic: 'after_sales', created_at: at(-4, 9) });
    msg(cAva, 'in', 'My Mini 5 Pro arrived yesterday and one of the front arms is cracked — photos attached. I would like a refund please.\n\nAva', at(-4, 9));
    msg(cAva, 'out', "Hi Ava — I'm so sorry. We've opened a return; please keep the box and packaging. Our warehouse team will review the photos and we'll confirm the refund.\n\nSofia", at(-4, 11), U.sofia);
    msg(cAva, 'in', "Any update on the refund? It's been two days.", at(-2, 17, 30));
    insert('order_notes', { order_id: avaOrder.id, user_id: U.sofia, kind: 'after_sales', body: 'Customer reports cracked front arm on arrival. 4 photos in the email thread. Refund requested pending warehouse verification.', created_at: at(-3, 10) });

    // ───────── STORY 14: Campbell Surveying — wire recorded, never seen in bank
    const zoeOrder = order({ customer_id: C.zoe, channel: 'b2b', location: L.WH, placed_at: at(-6, 10), lines: [['MAVIC4P-CC', 1]], pay: 'wire', fulfillment: 'shipped', number: 'SD-10419', bankMatch: false, note: 'Phone order. Customer says wire sent same day.' });
    insert('shipments', { order_id: zoeOrder.id, carrier: 'Purolator', tracking: 'PUR 3311 9087', shipped_at: at(-4, 14), status: 'in_transit' });

    // ───────── STORY 15: William — warranty question; internal check done, customer still waiting
    order({ customer_id: C.william, channel: 'online', location: L.WH, placed_at: at(-121, 20), lines: [['AIR3S-RCN3', 1]], number: 'SD-10181' });
    const cWill = conv({ customer_id: C.william, subject: 'Air 3S gimbal shaking — warranty?', channel: 'email', waiting_on: 'us', assigned_to: null, product_sku_id: S['AIR3S-RCN3'], topic: 'warranty', created_at: at(-1, 9, 15) });
    msg(cWill, 'in', "My Air 3S gimbal started shaking on startup. I bought it from you in August. Is this covered by warranty or do I need Care Refresh? I didn't buy Care Refresh.\n\nWilliam", at(-1, 9, 15));

    // ───────── STORY 16: Farhan — brand new web form, nobody assigned
    const cFar = conv({ customer_id: C.farhan, subject: 'Agras T25 demo day near Kitchener?', channel: 'web_form', waiting_on: 'us', assigned_to: null, product_sku_id: S['T25-KIT'], topic: 'demo_request', created_at: ago(5) });
    msg(cFar, 'in', 'Do you run any Agras T25 demo days in southwestern Ontario? We have 600 acres of soybeans and corn and want to see one fly before deciding.\n\nFarhan Ali, Ali Family Farms', ago(5));

    // Amelia — bought a combo 40 days ago, asked about basic course (training interest)
    order({ customer_id: C.amelia, channel: 'store', location: L.TOR, placed_at: at(-40, 16), lines: [['MINI5P-FMC-RC2', 1]], number: 'SD-10344' });
    const cAm = conv({ customer_id: C.amelia, subject: 'Basic certificate class dates', channel: 'walk_in', waiting_on: 'customer', assigned_to: U.daniel, product_sku_id: S['TRAIN-BASIC'], topic: 'training', created_at: at(-9, 14), next_follow_up_at: at(-2, 10) });
    msg(cAm, 'note', 'Walk-in: Amelia asked about basic certificate classes for her Mini 5 Pro. Gave her a flyer; she will email to book.', at(-9, 14), U.daniel);

    // ───────── background customers, conversations, quotes and orders (90 days)
    const first = ['Aaron', 'Bianca', 'Carlos', 'Dana', 'Eli', 'Fatima', 'Gabriel', 'Hana', 'Ivan', 'Jasmine', 'Kai', 'Lena', 'Marco', 'Nadia', 'Omar', 'Paige', 'Quinn', 'Rosa', 'Sam', 'Tara', 'Umar', 'Vera', 'Wes', 'Xin', 'Yusuf', 'Zara', 'Alex', 'Brooke', 'Caleb', 'Dev', 'Erin', 'Finn', 'Gia', 'Hugo', 'Isla', 'Jonah', 'Kira', 'Logan', 'Maya', 'Nico'];
    const last = ['Anderson', 'Bose', 'Costa', 'Diaz', 'Evans', 'Fraser', 'Gill', 'Hall', 'Ibrahim', 'Jensen', 'Khan', 'Lam', 'Moreau', 'Nakamura', 'Ortiz', 'Peters', 'Quinlan', 'Reid', 'Sato', 'Tran', 'Usman', 'Vargas', 'Walsh', 'Xu', 'Young', 'Zhou'];
    const cities = ['Toronto', 'Toronto', 'Toronto', 'Mississauga', 'Markham', 'Ottawa', 'Hamilton', 'Vancouver', 'Vancouver', 'Burnaby', 'Surrey', 'Calgary', 'Kitchener', 'Victoria', 'Montréal'];
    const sources = ['Google organic', 'Google organic', 'Google ads', 'Instagram', 'YouTube', 'Walk-in', 'Walk-in', 'Referral', 'Newsletter', 'ChatGPT referral'];
    const bg: number[] = [];
    for (let i = 0; i < 70; i++) {
      const fn = first[i % first.length];
      const ln = last[(i * 7) % last.length];
      const city = pick(cities);
      const consent = pick(['granted', 'granted', 'granted', 'transactional_only', 'unknown', 'revoked']);
      bg.push(cust({
        name: `${fn} ${ln}`, email: `${fn.toLowerCase()}.${ln.toLowerCase()}${i}@example.com`, city,
        segment: chance(0.15) ? 'prosumer' : 'consumer', owner_id: city.match(/Vancouver|Burnaby|Surrey|Victoria|Calgary/) ? U.sofia : U.daniel,
        source: pick(sources), email_consent: consent, consent_source: consent === 'revoked' ? 'Unsubscribed' : consent === 'granted' ? 'Checkout opt-in' : 'Purchase (transactional)',
        created_at: at(-between(5, 400)),
      }));
    }

    // question templates → topics (used by Search & AI to find real customer questions)
    const QUESTIONS: Array<{ topic: string; sku: string; subject: string; body: string }> = [
      { topic: 'fmc_batteries', sku: 'MINI5P-FMC-RC2', subject: 'Batteries in the Fly More Combo?', body: 'How many batteries are included in the Mini 5 Pro Fly More Combo? The product page lists a lot of specs but I could not find what is in the box.' },
      { topic: 'fmc_batteries', sku: 'MINI5P-FMC-RC2', subject: 'Fly More Combo contents', body: 'Quick question — does the Fly More Combo come with 2 or 3 batteries? And is the charging hub included?' },
      { topic: 'fmc_batteries', sku: 'MINI5P-FMC-RC2', subject: 'What comes in the Mini 5 Pro combo box', body: 'Before I order: what exactly comes in the Fly More Combo box? Batteries, charger, bag?' },
      { topic: 'fmc_vs_plus', sku: 'MINI5P-FMCP-RC2', subject: 'Fly More Combo vs Combo Plus', body: 'What is the actual difference between the Fly More Combo and the Fly More Combo Plus? Is it only the batteries? Is the price difference worth it?' },
      { topic: 'fmc_vs_plus', sku: 'MINI5P-FMCP-RC2', subject: 'Combo Plus worth it?', body: 'Is the Plus battery heavier? I read something about weight and registration — should I get the regular combo or the Plus?' },
      { topic: 'rc2_vs_rcn3', sku: 'MINI5P-RC2', subject: 'RC-N3 or RC 2?', body: 'Should I get the Mini 5 Pro with the RC-N3 or the RC 2? I have an older phone.' },
      { topic: 'warranty', sku: 'AIR3S-RCN3', subject: 'Warranty question', body: 'What does the DJI warranty cover versus Care Refresh? My drone has a small issue.' },
      { topic: 'pickup_today', sku: 'MINI5P-RCN3', subject: 'Pickup today?', body: 'Can I pick up a Mini 5 Pro today at your store? Which one do you have in stock?' },
      { topic: 'agras_financing', sku: 'T50-KIT', subject: 'Agras financing', body: 'Do you offer financing on Agras spray drones? What are the terms?' },
      { topic: 'training', sku: 'TRAIN-BASIC', subject: 'Drone licence course', body: 'Do you offer a course for the basic drone certificate? When is the next one?' },
    ];
    const topicCounts: Record<string, Array<[number, number]>> = {
      // [day offset from, to] ranges for each inquiry instance — shapes the "before/after" picture
      fmc_batteries: [[-29, -25], [-24, -20], [-18, -15], [-13, -10], [-8, -6], [-5, -3], [-2, -1]],
      fmc_vs_plus: [[-27, -23], [-19, -16], [-12, -9], [-7, -5], [-4, -2]],
      rc2_vs_rcn3: [[-42, -40], [-39, -37], [-36, -34], [-33, -31], [-30, -28], [-27, -25], [-24, -22], [-15, -12], [-6, -4]],
      warranty: [[-25, -20], [-14, -10], [-6, -3]],
      pickup_today: [[-20, -18], [-11, -9], [-3, -2]],
      agras_financing: [[-28, -20], [-16, -10]],
      training: [[-22, -18], [-12, -8], [-5, -3]],
    };
    let qi = 0;
    for (const [topic, ranges] of Object.entries(topicCounts)) {
      const templates = QUESTIONS.filter((q) => q.topic === topic);
      for (const [a, b] of ranges) {
        const t = templates[qi++ % templates.length];
        const cid = bg[qi % bg.length];
        const created = at(between(a, b), between(9, 20), between(0, 59));
        const replyBy = custRow(cid).city.match(/Vancouver|Burnaby|Surrey|Victoria|Calgary/) ? U.sofia : U.daniel;
        const cv = conv({ customer_id: cid, subject: t.subject, channel: chance(0.35) ? 'web_form' : 'email', waiting_on: 'none', status: 'closed', closed_reason: 'Answered', assigned_to: replyBy, product_sku_id: S[t.sku], topic, created_at: created });
        msg(cv, 'in', t.body, created);
        msg(cv, 'out', 'Thanks for reaching out — answered with details from the product page and handbook.', addHours(created, between(1, 20)).toISOString(), replyBy);
      }
    }

    // general sales flow: inquiries → opportunities → quotes → orders
    const consumerSkus = ['MINI5P-RCN3', 'MINI5P-RC2', 'MINI5P-FMC-RC2', 'MINI5P-FMCP-RC2', 'AIR3S-RCN3', 'AIR3S-FMC-RC2', 'MAVIC4P-STD', 'MAVIC4P-CC', 'AVATA2-FMC'];
    for (let i = 0; i < 46; i++) {
      const cid = pick(bg);
      const day = -between(3, 88);
      const sk = pick(consumerSkus);
      const ownerId = pick([U.daniel, U.daniel, U.sofia, U.priya]);
      const created = at(day, between(9, 19), between(0, 59));
      const skuName = get<{ name: string }>('SELECT name FROM skus WHERE id=?', S[sk])!.name;
      const cv = conv({ customer_id: cid, subject: `Question about ${skuName}`, channel: pick(['email', 'email', 'web_form', 'phone', 'walk_in']), waiting_on: 'none', status: 'closed', closed_reason: 'Handled', assigned_to: ownerId, product_sku_id: S[sk], topic: 'product_question', created_at: created });
      msg(cv, 'in', `Hi, I'm interested in the ${skuName}. Is it in stock and what's the best price?`, created);
      msg(cv, 'out', 'Thanks! Yes, available — details and price attached.', addHours(created, between(1, 8)).toISOString(), ownerId);
      if (chance(0.62)) {
        const won = chance(0.55);
        const lost = !won && chance(0.5);
        const value = skuPrice[sk];
        const o = opp({ customer_id: cid, title: `${custRow(cid).name.split(' ')[0]} — ${skuName}`, stage: won ? 'won' : lost ? 'lost' : 'quoted', value, owner_id: ownerId, source: 'Inquiry', created_at: addHours(created, 2).toISOString(), closed_at: won || lost ? at(Math.min(day + between(2, 9), -1)) : null, lost_reason: lost ? pick(['Bought elsewhere (price)', 'Decided to wait', 'No response']) : null, expected_close_at: at(day + 14) });
        run('UPDATE conversations SET opportunity_id=? WHERE id=?', o, cv);
        const qid = quote({ customer_id: cid, conversation_id: cv, opportunity_id: o, lines: [[sk, 1]], status: won ? 'accepted' : lost ? 'declined' : day < -30 ? 'expired' : 'sent', created_at: addHours(created, 3).toISOString(), sent_at: addHours(created, 3).toISOString(), follow_up_at: !won && !lost && day > -30 ? at(day + 7) : null, follow_up_count: won || lost ? 0 : 1, by: ownerId });
        if (won) {
          const odDay = Math.min(day + between(1, 8), 0);
          order({ customer_id: cid, channel: chance(0.5) ? 'online' : 'store', location: chance(0.65) ? L.TOR : L.VAN, placed_at: at(odDay, between(10, 19)), lines: [[sk, 1]], quote_id: qid, opportunity_id: o });
        }
      }
    }

    // walk-in / online orders without a sales conversation (the majority of retail)
    for (let day = -89; day <= 0; day++) {
      const n = day === 0 ? 0 : between(1, 3) + (day > -10 ? 1 : 0);
      for (let k = 0; k < n; k++) {
        const channel = pick(['online', 'online', 'store', 'store', 'store']);
        const loc = channel === 'online' ? L.WH : pick([L.TOR, L.TOR, L.VAN]);
        // Vancouver POS sync broke ~14h ago: nothing from VAN after that point is in HQ yet
        const placed = at(day, between(10, 19), between(0, 59));
        if (loc === L.VAN && placed > ago(14)) continue;
        const lines: Array<[string, number]> = [[pick([...consumerSkus, 'MINI5P-BATT', 'ND-MINI5', 'MINI5P-BATT-PLUS']), 1]];
        if (chance(0.3)) lines.push([pick(['MINI5P-BATT', 'ND-MINI5', 'CARE-MINI5P-1Y']), 1]);
        order({ customer_id: chance(0.7) ? pick(bg) : null, channel, location: loc, placed_at: placed, lines, fulfillment: day > -2 && channel === 'online' ? 'unfulfilled' : undefined });
      }
    }
    // today's orders (online + Toronto POS only — Vancouver feed is down)
    for (const [h, m, ch, loc, s] of [[9, 12, 'online', L.WH, 'MINI5P-FMC-RC2'], [10, 40, 'store', L.TOR, 'AVATA2-FMC'], [11, 5, 'online', L.WH, 'MINI5P-BATT'], [11, 50, 'store', L.TOR, 'MINI5P-RCN3'], [8, 30, 'online', L.WH, 'AIR3S-RCN3']] as Array<[number, number, string, number, string]>) {
      const placed = at(0, h, m);
      if (placed > nowIso()) continue;
      order({ customer_id: pick(bg), channel: ch, location: loc, placed_at: placed, lines: [[s, 1]], fulfillment: ch === 'online' ? 'unfulfilled' : 'picked_up' });
    }

    // the two online orders holding the warehouse's reserved Mini 5 Pro + RC 2 units
    for (const h of [20, 21]) order({ customer_id: pick(bg), channel: 'online', location: L.WH, placed_at: at(-1, h, 15), lines: [['MINI5P-RC2', 1]], fulfillment: 'unfulfilled', note: 'Allocated from warehouse stock — ships tomorrow.' });

    // a few background refunds
    const someOrders = all<{ id: number; total: number; placed_at: string; customer_id: number }>(`SELECT id, total, placed_at, customer_id FROM orders WHERE placed_at < ? ORDER BY id LIMIT 200`, at(-15));
    for (const o of someOrders.filter((_, i) => i % 23 === 5)) {
      const amt = round2(chance(0.5) ? o.total : Math.min(o.total, 50 + between(0, 100)));
      const processed = addDays(o.placed_at, between(3, 10)).toISOString();
      const rid = insert('refunds', { order_id: o.id, amount: amt, reason: pick(['Changed mind (unopened)', 'Price adjustment', 'Missing accessory credit']), status: 'processed', requested_at: addDays(processed, -1).toISOString(), processed_at: processed, requested_by: U.daniel, verified_by: U.hannah, gateway_ref: `re_${o.id}` });
      if (processed <= bankSyncedThrough) insert('bank_transactions', { posted_at: addDays(processed, 2).toISOString(), amount: -amt, description: 'SHOPIFY PAYMENTS REFUND', reference: `re_${o.id}`, matched_refund_id: rid, account: 'Operating ••4410' });
    }
    // an unexplained bank deposit (no matching payment) — finance should see it
    insert('bank_transactions', { posted_at: at(-4, 9), amount: 2499.0, description: 'INCOMING E-TRANSFER — J. PATEL', reference: 'ETR-55120', account: 'Operating ••4410' });

    // ───────── web sessions & pageviews (60 days) + verifiable links
    const pages = [
      ['/', 18], ['/products/dji-mini-5-pro', 16], ['/products/dji-mini-5-pro-fly-more-combo', 14], ['/products/dji-air-3s', 8], ['/products/dji-mavic-4-pro', 6],
      ['/products/dji-avata-2', 5], ['/products/dji-agras-t50', 4], ['/products/dji-agras-t25', 2], ['/products/dji-matrice-4e', 2], ['/training', 5], ['/faq', 4],
      ['/blog/rc-n3-vs-rc-2', 6], ['/blog/canadian-drone-rules-basics', 3], ['/stores/toronto', 4], ['/stores/vancouver', 2], ['/services/repair', 2], ['/contact', 2],
    ] as Array<[string, number]>;
    const weighted = (arr: Array<[string, number]>) => {
      const total = arr.reduce((s, [, w]) => s + w, 0);
      let r = rnd() * total;
      for (const [v, w] of arr) { if ((r -= w) <= 0) return v; }
      return arr[0][0];
    };
    const srcs: Array<[string, number]> = [['google/organic', 42], ['direct/(none)', 20], ['google/cpc', 12], ['instagram.com/social', 7], ['youtube.com/referral', 5], ['chatgpt.com/referral', 4], ['bing/organic', 3], ['newsletter/email', 5], ['perplexity.ai/referral', 2]];
    let sid = 0;
    const ga4Through = ago(26); // GA4 last import ~26h ago
    for (let day = -59; day <= 0; day++) {
      const n = between(14, 22) + (day > -10 ? 4 : 0);
      for (let k = 0; k < n; k++) {
        const started = at(day, between(7, 23), between(0, 59));
        if (started > ga4Through) continue;
        const [source, medium] = weighted(srcs).split('/');
        const landing = source === 'newsletter' ? '/products/dji-mini-5-pro' : weighted(pages);
        const views = [landing];
        const depth = between(1, 5);
        for (let j = 1; j < depth; j++) views.push(weighted(pages));
        const id = `s${(++sid).toString(36)}`;
        insert('web_sessions', { id, visitor_id: `v${between(1, 9000)}`, started_at: started, source, medium, landing_path: landing, device: pick(['mobile', 'mobile', 'desktop', 'tablet']), city: pick(cities), pageviews: views.length });
        views.forEach((p, j) => insert('pageviews', { session_id: id, path: p, viewed_at: addMinutes(started, j * 2).toISOString(), seconds: between(8, 240) }));
      }
    }
    // Liam's sessions — verifiably linked through the contact form submission in the same session
    insert('web_sessions', { id: 'sLiam1', visitor_id: 'v-liam', started_at: at(-26, 14, 31), source: 'google', medium: 'organic', referrer: 'google.com', landing_path: '/products/dji-mini-5-pro', device: 'desktop', city: 'Mississauga', pageviews: 3, customer_id: C.liam, link_evidence: 'Contact form submitted in this session with liam.nguyen@example.com' });
    for (const [p, mm] of [['/products/dji-mini-5-pro', 0], ['/products/dji-mini-5-pro-fly-more-combo', 6], ['/contact', 19]] as Array<[string, number]>) insert('pageviews', { session_id: 'sLiam1', path: p, viewed_at: addMinutes(at(-26, 14, 31), mm).toISOString(), seconds: 200 });
    insert('form_submissions', { session_id: 'sLiam1', form: 'Contact us', path: '/products/dji-mini-5-pro-fly-more-combo', name: 'Liam Nguyen', email: 'liam.nguyen@example.com', message: 'How many batteries come with the Mini 5 Pro Fly More Combo? And is the RC 2 screen bright enough for sunny days?', submitted_at: at(-26, 14, 52), customer_id: C.liam, conversation_id: cLiam });
    insert('web_sessions', { id: 'sLiam2', visitor_id: 'v-liam', started_at: at(-24, 18, 50), source: 'direct', medium: '(none)', landing_path: '/stores/toronto', device: 'mobile', city: 'Mississauga', pageviews: 1, customer_id: C.liam, link_evidence: 'Same visitor ID as session sLiam1 (form-verified)' });
    insert('pageviews', { session_id: 'sLiam2', path: '/stores/toronto', viewed_at: at(-24, 18, 50), seconds: 45 });
    insert('web_sessions', { id: 'sLiam3', visitor_id: 'v-liam', started_at: at(-6, 19, 40), source: 'google', medium: 'organic', landing_path: '/training', device: 'mobile', city: 'Mississauga', pageviews: 2, customer_id: C.liam, link_evidence: 'Same visitor ID as session sLiam1 (form-verified)' });
    insert('pageviews', { session_id: 'sLiam3', path: '/training', viewed_at: at(-6, 19, 40), seconds: 160 });
    insert('pageviews', { session_id: 'sLiam3', path: '/blog/canadian-drone-rules-basics', viewed_at: at(-6, 19, 45), seconds: 210 });
    // Ray's form submission (Agras page)
    insert('web_sessions', { id: 'sRay1', visitor_id: 'v-ray', started_at: at(-14, 8, 20), source: 'google', medium: 'cpc', campaign: 'agras-2027', landing_path: '/products/dji-agras-t50', device: 'desktop', city: 'Saskatoon', pageviews: 2, customer_id: C.ray, link_evidence: 'Quote request form submitted in this session with ray@prairievalley.example' });
    insert('pageviews', { session_id: 'sRay1', path: '/products/dji-agras-t50', viewed_at: at(-14, 8, 20), seconds: 300 });
    insert('pageviews', { session_id: 'sRay1', path: '/contact', viewed_at: at(-14, 8, 35), seconds: 120 });
    insert('form_submissions', { session_id: 'sRay1', form: 'Quote request', path: '/products/dji-agras-t50', name: 'Ray Kowalski', email: 'ray@prairievalley.example', message: 'Agras T50 for 2,000 acres canola, financing?', submitted_at: at(-14, 8, 40), customer_id: C.ray, conversation_id: cRay });
    // Farhan's form (today) and an unmatched form (no email match → not linked)
    insert('form_submissions', { session_id: null, form: 'Demo request', path: '/products/dji-agras-t25', name: 'Farhan Ali', email: 'farhan@alifamilyfarms.example', message: 'Agras T25 demo day in southwestern Ontario?', submitted_at: ago(5), customer_id: C.farhan, conversation_id: cFar });
    // Chloé arrived from ChatGPT (referrer only, linked via checkout email on quote link click)
    insert('web_sessions', { id: 'sChloe1', visitor_id: 'v-chloe', started_at: at(-9, 9, 40), source: 'chatgpt.com', medium: 'referral', landing_path: '/products/dji-mini-5-pro-fly-more-combo', device: 'mobile', city: 'Montréal', pageviews: 2, customer_id: C.chloe, link_evidence: 'Clicked tracked quote link in email Q-2046 (same visitor ID)' });
    insert('pageviews', { session_id: 'sChloe1', path: '/products/dji-mini-5-pro-fly-more-combo', viewed_at: at(-9, 9, 40), seconds: 260 });

    // ───────── search console, site search, AI answers
    const gsc = (q: string, page: string | null, imp: number, clicks: number, pos: number, source = 'google') =>
      insert('search_queries', { period_start: at(-30), period_end: at(-3), query: q, page_path: page, impressions: imp, clicks, position: pos, source });
    gsc('dji mini 5 pro', '/products/dji-mini-5-pro', 18400, 410, 8.2);
    gsc('mini 5 pro fly more combo', '/products/dji-mini-5-pro-fly-more-combo', 6200, 260, 5.1);
    gsc('mini 5 pro fly more combo batteries', '/products/dji-mini-5-pro-fly-more-combo', 1900, 31, 6.8);
    gsc('how many batteries mini 5 pro fly more combo', '/products/dji-mini-5-pro-fly-more-combo', 880, 9, 7.4);
    gsc('mini 5 pro fly more combo vs plus', '/products/dji-mini-5-pro-fly-more-combo', 1500, 22, 9.6);
    gsc('mini 5 pro rc 2 vs rc-n3', '/blog/rc-n3-vs-rc-2', 2100, 190, 3.2);
    gsc('drone store toronto', '/', 2400, 160, 4.1);
    gsc('dji store toronto', '/stores/toronto', 1800, 120, 3.8);
    gsc('agras t50 price canada', '/products/dji-agras-t50', 720, 38, 6.2);
    gsc('agras t50 vs t25', '/products/dji-agras-t50', 410, 6, 14.3);
    gsc('agras financing canada', '/products/dji-agras-t50', 260, 2, 18.5);
    gsc('drone spraying regulations canada', null, 950, 3, 28.0);
    gsc('air 3s fly more combo', '/products/dji-air-3s', 3100, 95, 6.5);
    gsc('mavic 4 pro canada', '/products/dji-mavic-4-pro', 2700, 60, 9.1);
    gsc('matrice 4e price', '/products/dji-matrice-4e', 520, 21, 7.7);
    gsc('drone license course ontario', '/training', 1600, 48, 11.2);
    gsc('advanced rpas certificate toronto', '/training', 640, 41, 5.3);
    gsc('dji care refresh worth it', '/faq', 980, 14, 12.4);
    gsc('drone repair toronto', '/services/repair', 1100, 70, 5.0);
    gsc('avata 2 fly more combo', '/products/dji-avata-2', 1700, 40, 8.8);
    gsc('drone store vancouver', '/stores/vancouver', 900, 52, 4.6);
    gsc('mini 5 pro fly more combo', '/products/dji-mini-5-pro-fly-more-combo', 640, 30, 4.2, 'bing');
    gsc('dji store toronto', '/stores/toronto', 300, 25, 2.9, 'bing');
    const site = (q: string, searches: number, clicks: number, results: number) =>
      insert('search_queries', { period_start: at(-30), period_end: at(0), query: q, page_path: null, impressions: searches, clicks, position: null, results, source: 'site_search' });
    site('fly more combo batteries', 64, 22, 3);
    site('combo plus difference', 41, 0, 0);
    site('agras', 22, 15, 2);
    site('training', 37, 30, 4);
    site('rc 2', 30, 21, 5);
    site('warranty', 26, 9, 1);
    site('financing', 19, 0, 0);
    site('pickup today', 15, 0, 0);
    site('care refresh', 18, 12, 2);
    const aiv = (engine: string, prompt: string, mentioned: number, cited: string | null, competitors: string | null, note?: string) =>
      insert('ai_visibility', { checked_at: at(-3, 8), engine, prompt, mentioned, cited_url: cited, competitors, note: note ?? null });
    for (const [engine, m, cited] of [['ChatGPT', 1, '/stores/toronto'], ['Perplexity', 1, '/stores/toronto'], ['Google AI Overview', 0, null]] as Array<[string, number, string | null]>)
      aiv(engine, 'Where can I buy a DJI Mini 5 Pro in Toronto?', m, cited, 'Maple Drone Depot');
    for (const engine of ['ChatGPT', 'Perplexity', 'Google AI Overview']) aiv(engine, 'How many batteries come with the DJI Mini 5 Pro Fly More Combo?', 0, null, 'dji.com, Maple Drone Depot', 'Answers cite the manufacturer page; our product page is not cited.');
    for (const engine of ['ChatGPT', 'Perplexity', 'Google AI Overview']) aiv(engine, 'Mini 5 Pro Fly More Combo vs Combo Plus — which should I buy?', 0, null, 'YouTube reviews, Maple Drone Depot blog');
    aiv('ChatGPT', 'Best place to buy a DJI Agras T50 in Canada', 0, null, 'Prairie AgDrone Co.');
    aiv('Perplexity', 'Best place to buy a DJI Agras T50 in Canada', 1, '/products/dji-agras-t50', 'Prairie AgDrone Co.');
    aiv('Google AI Overview', 'Drone pilot certificate course in Ontario', 1, '/training', 'Transport Canada, flight schools');
    aiv('ChatGPT', 'Drone pilot certificate course in Ontario', 0, null, 'Flight schools');

    // ───────── CMS
    const page = (path: string, title: string, type: string, body: string, meta: string | null, opts: Record<string, unknown> = {}) =>
      insert('cms_pages', { path, title, type, body, meta_description: meta, status: 'published', updated_at: at(-between(20, 120)), updated_by: U.leo, ...opts });
    page('/', 'SpeedyDrone — Drones, training & repair in Toronto and Vancouver', 'page', '## Canada’s friendly drone store\nShop DJI consumer, enterprise and agricultural drones. Pick up in Toronto or Vancouver, or get free shipping over $150.\n\n## Popular\n- Mini 5 Pro\n- Air 3S\n- Agras T50\n\n## Training & repair\nCertificate courses every month. Authorized repair centre.', 'Shop DJI drones in Toronto and Vancouver. Same-day pickup, certificate training and repairs.');
    page('/products/dji-mini-5-pro', 'DJI Mini 5 Pro', 'product', '## DJI Mini 5 Pro\nUnder 250 g, 1-inch sensor, omnidirectional obstacle sensing.\n\n**From CAD 1,099**\n\n## Choose your kit\n- Mini 5 Pro (RC-N3) — uses your phone\n- Mini 5 Pro with DJI RC 2 — built-in screen\n- Fly More Combo (RC 2) — see the combo page\n\n## Specs\n...', 'DJI Mini 5 Pro in Canada — compare RC-N3, RC 2 and Fly More kits. Pickup in Toronto & Vancouver.', { product_id: P.mini5 });
    page('/products/dji-mini-5-pro-fly-more-combo', 'DJI Mini 5 Pro Fly More Combo (DJI RC 2)', 'product', '## DJI Mini 5 Pro Fly More Combo\nThe complete kit for longer flying days.\n\n**CAD 1,549** · Free shipping · Pickup in Toronto & Vancouver\n\n[Add to cart]\n\n## Highlights\n- 1-inch CMOS, 4K/120fps\n- Omnidirectional obstacle sensing\n- DJI RC 2 with 5.5" FHD screen\n\n## Camera\nShoot 50MP stills and 10-bit D-Log M video...\n\n## Flight performance\nUp to 20 km video transmission with O4+...\n\n## Safety\nAPAS, Return to Home, AirSense...\n\n## Specifications\nWeight: under 249 g · Max wind resistance: Level 5 · Operating temperature: -10° to 40°C · Storage: microSD up to 512GB · Charging: USB-C PD...\n\n## Compare models\nSee also: Fly More Combo Plus\n\n## What’s in the box\n- Mini 5 Pro aircraft\n- DJI RC 2\n- 3 × Intelligent Flight Battery\n- Two-way charging hub\n- Shoulder bag\n- 3 pairs spare propellers', null, { product_id: P.mini5 });
    page('/products/dji-air-3s', 'DJI Air 3S', 'product', '## DJI Air 3S\nDual cameras with a 1-inch main sensor.\n\n**From CAD 1,499**\n\n## What’s in the box\n- Air 3S aircraft, RC-N3, 1 battery\n\n## Specs\n...', 'DJI Air 3S and Fly More Combo in Canada — in stock in Toronto and Vancouver.', { product_id: P.air3s });
    page('/products/dji-mavic-4-pro', 'DJI Mavic 4 Pro', 'product', '## DJI Mavic 4 Pro\n**From CAD 2,999**\n\n## Creator Combo\nIncludes DJI RC Pro 2, 3 batteries, ND filters.\n\n## Specs\n...', 'DJI Mavic 4 Pro and Creator Combo, Canadian warranty, pickup in Toronto.', { product_id: P.mavic4 });
    page('/products/dji-avata-2', 'DJI Avata 2 Fly More Combo', 'product', '## DJI Avata 2\n**CAD 1,399** — Fly More Combo (3 batteries) with Goggles 3 and RC Motion 3.\n\n## What’s in the box\n- Avata 2, Goggles 3, RC Motion 3, 3 batteries, charging hub', 'DJI Avata 2 Fly More Combo with Goggles 3 — in stock.', { product_id: P.avata2 });
    page('/products/dji-agras-t50', 'DJI Agras T50 Spray Drone', 'product', '## DJI Agras T50\nFor large farms: 40 kg spray payload, dual atomized spraying.\n\n**From CAD 42,500** (kit with 2 batteries + charger)\n\n## Training\nSpray operator training available.\n\n## Contact our ag team\nQuote request form.', 'DJI Agras T50 agricultural spray drone — Canadian dealer, training and support.', { product_id: P.t50 });
    page('/products/dji-agras-t25', 'DJI Agras T25 Spray Drone', 'product', '## DJI Agras T25\nCompact spray drone for small and mid-size farms.\n\n**From CAD 27,900**\n\n## Book a demo\nDemo request form.', null, { product_id: P.t25 });
    page('/products/dji-matrice-4e', 'DJI Matrice 4E', 'product', '## DJI Matrice 4E\nEnterprise mapping platform with mechanical shutter.\n\n**CAD 7,790** kit\n\n## Training\nAdvanced certificate prep available.', 'DJI Matrice 4E enterprise mapping drone in Canada — kit pricing, training and support.', { product_id: P.m4e });
    page('/training', 'Drone Pilot Training — Basic & Advanced Certificates', 'page', '## Training\n- Basic RPAS Ground School — CAD 299, monthly\n- Advanced Certificate Prep + Flight Review — CAD 649, twice a month (Toronto)\n- Agricultural Spray Operator Training — CAD 1,200 per operator\n\n## Which course do I need?\nUnder 250 g and away from people? Basic. Flying near people or in controlled airspace? Advanced.', 'Transport Canada basic and advanced drone certificate courses in Toronto and Vancouver.', { product_id: P.training });
    page('/faq', 'Frequently Asked Questions', 'faq', '## Returns\n15 days, unopened. Damaged on arrival? Email photos within 48 hours.\n\n## Warranty\nDJI manufacturer warranty covers defects. Care Refresh covers accidental damage.\n\n## Pickup\nOrder online and pick up in Toronto or Vancouver once you get the “ready” email.', 'SpeedyDrone FAQ: returns, warranty, Care Refresh, store pickup.');
    page('/blog/rc-n3-vs-rc-2', 'RC-N3 vs DJI RC 2: Which Mini 5 Pro controller should you buy?', 'blog', '## The short answer\nIf you have a recent phone, the RC-N3 saves CAD 200. If you want to fly without your phone, or your phone is old, get the RC 2.\n\n## Side by side\n| | RC-N3 | RC 2 |\n|---|---|---|\n| Screen | Your phone | 5.5" FHD, 700 nits |\n| Price difference | — | +CAD 200 |', 'RC-N3 or DJI RC 2 for the Mini 5 Pro? A plain-English comparison from our Toronto store staff.', { updated_at: at(-21, 10), updated_by: U.leo });
    page('/blog/canadian-drone-rules-basics', 'Canadian drone rules: the basics for 2026', 'blog', '## Do I need a certificate?\nIf your drone is 250 g or more, yes...\n\n## Under 250 g\nNo certificate needed, but fly responsibly...', 'What Canadian drone pilots need to know in 2026: registration, certificates, where you can fly.');
    page('/stores/toronto', 'SpeedyDrone Toronto Store', 'page', '## Toronto store\nOpen Mon–Sat 10–7, Sun 11–5. Same-day pickup for in-stock items.', 'Visit SpeedyDrone Toronto: DJI drones in stock, same-day pickup, training and repair.');
    page('/stores/vancouver', 'SpeedyDrone Vancouver Store', 'page', '## Vancouver store\nOpen Mon–Sat 10–6.', null);
    page('/services/repair', 'Drone Repair', 'page', '## Authorized repair\nDiagnostics within 2 business days.', 'DJI drone repair in Toronto and Vancouver.');
    page('/contact', 'Contact us', 'page', '## Contact\nsales@ · Toronto · Vancouver', 'Contact SpeedyDrone sales.');

    const pageId = (p: string) => get<{ id: number }>('SELECT id FROM cms_pages WHERE path=?', p)!.id;
    const menu = (menuName: string, label: string, path: string, position: number, parent: number | null = null) => insert('cms_menus', { menu: menuName, label, path, position, parent_id: parent });
    const drones = menu('main', 'Drones', '/collections/drones', 1);
    menu('main', 'Mini 5 Pro', '/products/dji-mini-5-pro', 1, drones);
    menu('main', 'Air 3S', '/products/dji-air-3s', 2, drones);
    menu('main', 'Mavic 4 Pro', '/products/dji-mavic-4-pro', 3, drones);
    menu('main', 'Avata 2', '/products/dji-avata-2', 4, drones);
    menu('main', 'Enterprise', '/products/dji-matrice-4e', 2);
    const ag = menu('main', 'Agriculture', '/collections/agriculture', 3);
    menu('main', 'Agras T50', '/products/dji-agras-t50', 1, ag);
    menu('main', 'Agras T25', '/products/dji-agras-t25', 2, ag);
    menu('main', 'Training', '/training', 4);
    menu('main', 'Stores', '/stores/toronto', 5);
    const support = menu('main', 'Support', '/faq', 6);
    menu('main', 'FAQ', '/faq', 1, support);
    menu('main', 'Repair', '/services/repair', 2, support);
    menu('main', 'Contact', '/contact', 3, support);
    menu('footer', 'Returns', '/faq#returns', 1);
    menu('footer', 'Warranty', '/faq#warranty', 2);
    menu('footer', 'Blog', '/blog', 3);
    const img = (p: string, file: string, alt: string | null, caption?: string) => insert('cms_images', { page_id: pageId(p), file, alt, caption: caption ?? null });
    img('/products/dji-mini-5-pro', 'mini5pro-hero.jpg', 'DJI Mini 5 Pro drone in flight over a lake');
    img('/products/dji-mini-5-pro', 'mini5pro-rc2.jpg', 'Mini 5 Pro with the DJI RC 2 screen controller');
    img('/products/dji-mini-5-pro-fly-more-combo', 'fmc-hero.jpg', 'Mini 5 Pro Fly More Combo kit laid out');
    img('/products/dji-mini-5-pro-fly-more-combo', 'IMG_4412.jpg', null);
    img('/products/dji-mini-5-pro-fly-more-combo', 'fmc-batteries.jpg', null, 'Three batteries in the charging hub');
    img('/products/dji-agras-t50', 'agras-t50-field.jpg', null);
    img('/products/dji-air-3s', 'air3s-hero.jpg', 'DJI Air 3S dual camera drone');
    img('/training', 'training-class.jpg', 'Students in a SpeedyDrone ground school class');
    insert('cms_drafts', { page_id: pageId('/products/dji-agras-t50'), kind: 'edit', title: 'Add 2027 spray-season financing section to Agras T50 page', rationale: 'Ag customers ask about financing; lender terms confirmed for 24/36 months.', before_body: get<{ body: string }>('SELECT body FROM cms_pages WHERE path=?', '/products/dji-agras-t50')!.body, proposed_body: get<{ body: string }>('SELECT body FROM cms_pages WHERE path=?', '/products/dji-agras-t50')!.body + '\n\n## Financing\n24- and 36-month equipment financing available through our lending partner (OAC). Ask our ag team for the current rate sheet.', status: 'pending_review', created_by: U.leo, created_by_ai: 0, created_at: at(-2, 15) });

    // ───────── Handbook
    const hb = (h: Record<string, unknown>) => insert('handbook_articles', { created_at: at(-150), updated_at: at(-40), author_id: U.marcus, ...h });
    hb({ title: 'Mini 5 Pro: which controllers work (RC-N3, RC 2)?', category: 'compatibility', question: 'Can I use my existing controller with the Mini 5 Pro?', answer: 'Mini 5 Pro ships with either the DJI RC-N3 (uses your phone) or the DJI RC 2 (built-in 5.5" screen). Both are compatible. Older RC-N1/RC are not compatible. If a customer’s phone is more than ~4 years old, recommend the RC 2.', evidence: 'Manufacturer spec sheet, compatibility section (checked Oct 2026). Bench-tested both controllers in the Toronto store (Daniel Wong).', applies_to: 'MINI5P-RCN3, MINI5P-RC2, MINI5P-FMC-RC2, MINI5P-FMCP-RC2', status: 'approved', author_id: U.daniel, reviewer_id: U.marcus, reviewed_at: at(-40), review_due_at: at(140) });
    hb({ title: 'What is inside the Mini 5 Pro Fly More Combo vs Combo Plus?', category: 'compatibility', question: 'How many batteries come with the Fly More Combo, and what does Plus add?', answer: 'Both combos include the aircraft, DJI RC 2, 3 batteries, a two-way charging hub, shoulder bag and spare propellers. The Plus swaps the three standard batteries for Intelligent Flight Battery Plus packs (longer flight time; the aircraft is then over 250 g, so registration rules apply).', evidence: 'Box contents label photographed Aug 2026. NEEDS RECHECK: November shipment box label wording changed.', applies_to: 'MINI5P-FMC-RC2, MINI5P-FMCP-RC2', status: 'needs_update', author_id: U.daniel, reviewer_id: U.marcus, reviewed_at: at(-95), review_due_at: at(-5) });
    hb({ title: 'DJI warranty vs DJI Care Refresh — what to tell customers', category: 'warranty', question: 'Is this repair covered?', answer: 'Manufacturer warranty covers defects (e.g. gimbal motor fault, battery not charging) for the stated period from purchase — confirm the purchase date in Orders. Care Refresh covers accidental damage (crashes, water) with a replacement fee. Gimbal shaking on startup with no crash history is usually a warranty case: book a diagnostic at the store or ship to the manufacturer repair centre.', evidence: 'Manufacturer warranty policy (Canada) + Care Refresh terms, reviewed Sept 2026.', applies_to: 'All DJI aircraft', status: 'approved', reviewer_id: U.grace, reviewed_at: at(-70), review_due_at: at(110) });
    hb({ title: 'Returns: 15 days, opened vs unopened, damaged on arrival', category: 'returns', question: 'Can I return my drone?', answer: 'Unopened: full refund within 15 days. Opened but unflown: 15% restocking fee. Damaged on arrival: customer emails photos within 48 hours; warehouse verifies serial and damage type (shipping damage vs crash); finance refunds only after warehouse records a DOA decision and RMA number.', evidence: 'Store policy v4 (approved by Grace Liu, Jan 2026). Carrier claim process confirmed with Canada Post.', applies_to: 'All products', status: 'approved', reviewer_id: U.grace, reviewed_at: at(-60), review_due_at: at(120) });
    hb({ title: 'Price match policy (including Black Friday)', category: 'returns', question: 'Do you price match?', answer: 'We match our own lower price within 14 days of purchase (refund the difference to the original payment). We match authorized Canadian retailers on identical in-stock items at time of purchase. No matching on marketplace sellers.', evidence: 'Store policy v4.', applies_to: 'All products', status: 'approved', reviewer_id: U.grace, reviewed_at: at(-60), review_due_at: at(120) });
    hb({ title: 'Basic vs Advanced certificate — which course to recommend', category: 'training', question: 'Which drone certificate do I need?', answer: 'Drones 250 g–25 kg need a pilot certificate. Basic: away from people and outside controlled airspace. Advanced: near people, in controlled airspace — requires exam + flight review. Real-estate and event work almost always needs Advanced. Recommend TRAIN-BASIC for hobbyists, TRAIN-ADV for anyone doing paid work.', evidence: 'Transport Canada drone rules summary (reviewed Oct 2026).', applies_to: 'TRAIN-BASIC, TRAIN-ADV', status: 'approved', author_id: U.daniel, reviewer_id: U.marcus, reviewed_at: at(-30), review_due_at: at(150) });
    hb({ title: 'Agras T50: operator training and spray permits', category: 'training', question: 'What does a farm need before spraying with an Agras?', answer: 'Operators need an Advanced certificate plus SFOC for aerial application in most cases, and a provincial pesticide applicator licence. Our TRAIN-AG course covers equipment operation and calibration only — it does not replace the licence.', evidence: 'DRAFT — awaiting confirmation from AgriTech compliance contact.', applies_to: 'T50-KIT, T25-KIT, TRAIN-AG', status: 'in_review', author_id: U.priya, reviewer_id: U.grace, reviewed_at: null, review_due_at: at(3) });
    hb({ title: 'Pickup today: how to confirm a unit is really available', category: 'operations', question: 'Can I pick it up today?', answer: 'Check “available” (on hand minus reserved) at that store for the exact SKU — the bundle matters (RC-N3 vs RC 2 vs Fly More). Reserved units belong to another customer’s order. Never promise pickup based on supplier stock or an open PO — only on units received at the store. If 0: offer another store, warehouse shipping (1–2 days), or an in-stock alternative bundle.', evidence: 'Ops procedure approved by Marcus Chen after Oct double-promise incident.', applies_to: 'All stocked SKUs', status: 'approved', reviewer_id: U.marcus, reviewed_at: at(-35), review_due_at: at(145) });

    // ───────── data sources
    const ds = (key: string, name: string, system: string, feeds: string, every: number, lastSync: string, lastSuccess: string, status: string, records: number, opts: Record<string, unknown> = {}) =>
      insert('data_sources', { key, name, system, feeds, expected_every_minutes: every, last_sync_at: lastSync, last_success_at: lastSuccess, last_record_at: lastSuccess, last_status: status, records_last_sync: records, ...opts });
    ds('shopify_online', 'Shopify — online store orders', 'Shopify', 'Orders & Cash, Growth Results', 15, ago(0.15), ago(0.15), 'ok', 3);
    ds('shopify_pos_tor', 'Shopify POS — Toronto store', 'Shopify POS', 'Orders & Cash (Toronto)', 15, ago(0.2), ago(0.2), 'ok', 2, { location_id: L.TOR });
    ds('shopify_pos_van', 'Shopify POS — Vancouver store', 'Shopify POS', 'Orders & Cash (Vancouver), Inventory (Vancouver)', 15, ago(0.17), ago(14), 'error', 0, { location_id: L.VAN, last_error: '401 Unauthorized — POS access token expired' });
    ds('shopify_inventory', 'Shopify — inventory levels', 'Shopify', 'Inventory & Catalogue', 30, ago(0.35), ago(0.35), 'ok', 48);
    ds('gmail_sales', 'Gmail — sales@ inbox', 'Google Workspace', 'Sales Inbox & Quotes', 5, ago(0.05), ago(0.05), 'ok', 1);
    ds('ga4', 'Google Analytics 4 — website sessions', 'GA4', 'Visitor Insights', 1440, ago(26), ago(26), 'ok', 812, { last_record_at: ago(26) });
    ds('gsc', 'Google Search Console', 'Google', 'Website & SEO (normal 2–3 day lag)', 1440, ago(20), ago(20), 'ok', 23, { last_record_at: at(-3) });
    ds('bank_feed', 'Bank feed — operating account ••4410', 'Bank (CSV/API)', 'Orders & Cash reconciliation', 1440, ago(50), ago(50), 'ok', 31);
    ds('supplier_northern', 'Supplier feed — Northern Drone Distribution', 'Supplier portal', 'Purchasing (supplier availability)', 360, ago(5), ago(5), 'ok', 10);
    ds('ai_visibility', 'AI answer checks (weekly)', 'Manual + script', 'Search & AI', 10080, at(-3, 8), at(-3, 8), 'ok', 17);

    // ───────── projects & tasks
    const proj = (p: Record<string, unknown>) => insert('projects', { status: 'active', created_at: at(-20), ...p });
    const PR = ids({
      holiday: proj({ name: 'Holiday stock readiness', goal: 'Every store can promise same-day pickup on top-20 SKUs through Dec 24.', owner_id: U.marcus, due_at: at(20) }),
      ag: proj({ name: '2027 Ag season pipeline', goal: '10 qualified Agras opportunities before February; 4 closed by April.', owner_id: U.priya, due_at: at(60) }),
      web: proj({ name: 'Answer top customer questions on product pages', goal: 'Cut repeat “what’s in the box / which combo” emails by half.', owner_id: U.leo, due_at: at(30) }),
      count: proj({ name: 'Year-end inventory count', goal: 'All three locations counted and reconciled by Dec 31.', owner_id: U.ethan, due_at: at(31) }),
    });
    const task = (t: Record<string, unknown>) => {
      const id = insert('tasks', { status: 'todo', priority: 'normal', source: 'manual', created_at: at(-3), updated_at: at(-1), ...t });
      insert('task_events', { task_id: id, user_id: t.created_by ?? U.marcus, kind: 'created', body: null, created_at: String(t.created_at ?? at(-3)) });
      return id;
    };
    const tJordan = task({ title: 'Confirm whether Toronto can hand over a Mini 5 Pro + RC 2 today', description: 'Customer Jordan Ellis wants to pick up today ~6pm. Shopify shows 1 on hand at TOR but it is reserved.', done_criteria: 'Physically check TOR shelf + back room for MINI5P-RC2 (the RC 2 bundle, not RC-N3). Report: units found, whether any are unreserved, earliest pickup time we can honestly promise.', owner_id: U.aisha, reviewer_id: U.marcus, created_by: U.daniel, status: 'in_review', priority: 'urgent', due_at: at(0, 17), created_at: ago(2.6), updated_at: ago(1.2), entity_type: 'conversation', entity_id: cJordan, project_id: PR.holiday, progress: 100, result_note: 'Found 1 box of MINI5P-RC2 in back room — it is tagged for order SD-10431 (pickup tomorrow). No unreserved RC 2 unit. 1× Fly More Combo (RC 2) on shelf. PO-1042 (10× RC 2) not arrived yet.' });
    insert('task_events', { task_id: tJordan, user_id: U.aisha, kind: 'submitted', body: 'Submitted for review', created_at: ago(1.2) });
    const tAva = task({ title: 'Verify damage photos & DOA decision for SD-10405', description: 'Ava Wilson reports a cracked front arm on arrival. Refund requested for the full amount.', done_criteria: 'Compare the 4 photos with the shipped serial; decide DOA (shipping damage) vs crash damage per Returns handbook article; record decision + RMA number so Finance can process the refund.', owner_id: U.ethan, reviewer_id: U.hannah, created_by: U.sofia, status: 'in_progress', priority: 'high', due_at: at(-1, 17), created_at: at(-3, 10), entity_type: 'order', entity_id: avaOrder.id, progress: 40 });
    insert('task_events', { task_id: tAva, user_id: U.ethan, kind: 'progress', body: 'Photos reviewed; waiting on Canada Post claim number.', created_at: at(-1, 11) });
    task({ title: 'Chase PO-1039 remainder (3× Air 3S Fly More Combo)', description: 'Distributor short-shipped 3 units with no firm date.', done_criteria: 'Written ETA from Northern for the 3 units, or cancellation of the remainder and an alternative source.', owner_id: U.ethan, created_by: U.marcus, due_at: at(-1, 12), entity_type: 'purchase_order', entity_id: po1039.id, project_id: PR.holiday, priority: 'high' });
    task({ title: 'Find the wire for SD-10419 (Campbell Surveying)', description: 'Payment recorded as wire on the order but nothing matching in the bank feed.', done_criteria: 'Bank line matched to the payment, or customer contacted for the wire confirmation/MT103.', owner_id: U.hannah, created_by: U.hannah, due_at: at(1, 12), entity_type: 'order', entity_id: zoeOrder.id });
    task({ title: 'Write FAQ: Agras financing options', description: 'Site search “financing” returns nothing; ag customers ask by email.', done_criteria: 'FAQ entry drafted in CMS and sent for review.', owner_id: U.leo, created_by: U.priya, project_id: PR.web });
    task({ title: 'Update Vancouver store holiday hours on the website', description: 'Holiday hours changed for Dec 24–Jan 2.', done_criteria: 'Store page and Google Business Profile both show the new hours.', created_by: U.grace, due_at: at(5, 17) });
    task({ title: 'Prepare Agras demo day plan (Saskatoon)', description: 'Invite qualified ag leads; coordinate with AgriTech for a demo unit.', done_criteria: 'Date, venue, demo unit confirmed; invite list of 15+ farms.', owner_id: U.priya, created_by: U.priya, status: 'in_progress', progress: 30, due_at: at(12, 17), project_id: PR.ag });
    task({ title: 'Year-end count plan & staff schedule', done_criteria: 'Count sheets per location and a staffing rota approved by Marcus.', owner_id: U.ethan, created_by: U.marcus, due_at: at(14, 17), project_id: PR.count });
    const tOwen = task({ title: 'Write a refund verification checklist for Vancouver', done_criteria: 'One-page checklist matching the Returns article; attached to the task.', owner_id: U.owen, reviewer_id: U.marcus, created_by: U.marcus, status: 'returned', due_at: at(2, 17), review_note: 'Good start — please add the serial-number check and attach the actual checklist file.', result_note: 'Draft checklist written in the store binder.' });
    insert('task_events', { task_id: tOwen, user_id: U.marcus, kind: 'returned', body: 'Please add the serial-number check and attach the checklist.', created_at: at(-1, 16) });
    task({ title: 'Holiday window display — Toronto', owner_id: U.aisha, reviewer_id: U.marcus, created_by: U.marcus, status: 'done', completed_at: at(-2, 15), due_at: at(-2, 17), progress: 100, result_note: 'Display done; photos in the shared drive.', project_id: PR.holiday });
    task({ title: 'Confirm Agras T50 lead time with AgriTech', owner_id: U.ethan, created_by: U.priya, status: 'done', completed_at: at(-3, 11), due_at: at(-3, 17), progress: 100, result_note: 'AgriTech: 2 units in Regina, 7–10 business days after deposit.', entity_type: 'quote', entity_id: qRay });
    const tWill = task({ title: "Check warranty status for William Scott's Air 3S gimbal", description: 'Customer bought Air 3S ~4 months ago; gimbal shakes on startup; no Care Refresh.', done_criteria: 'Purchase date confirmed from orders; warranty yes/no per handbook; next step for the customer written down.', owner_id: U.owen, reviewer_id: U.marcus, created_by: U.marcus, status: 'done', completed_at: ago(2), due_at: at(0, 17), progress: 100, entity_type: 'conversation', entity_id: cWill, result_note: 'Bought Aug (SD-10181) → within manufacturer warranty. Gimbal shake on startup with no crash = warranty case. Customer can drop it at Toronto store for diagnostic or ship to the repair centre.', review_note: 'Approved.' });
    insert('task_events', { task_id: tWill, user_id: U.marcus, kind: 'approved', body: 'Approved', created_at: ago(2) });
    task({ title: 'Get financing rate sheet from lender for Prairie Valley', owner_id: U.priya, created_by: U.priya, status: 'blocked', blocker_note: 'Lender rep is away until Wednesday; nobody else can issue the rate sheet.', due_at: at(2, 12), entity_type: 'opportunity', entity_id: oRay, project_id: PR.ag });

    // ───────── outreach list (manual, from last week)
    const ol = insert('outreach_lists', { name: 'Holiday: quoted but undecided', segment_key: 'quoted_undecided', purpose: 'Gentle nudge before holiday stock runs out; mention pickup options.', owner_id: U.daniel, status: 'active', created_at: at(-1, 9) });
    // a content change published three weeks ago (RC-N3 vs RC 2 article) — Search & AI measures its effect
    const rcOpp = insert('content_opportunities', { topic_key: 'rc2_vs_rcn3', title: 'Write a comparison: RC-N3 vs DJI RC 2 controller', page_path: '/products/dji-mini-5-pro', recommendation: 'comparison', rationale: '7 customer emails in 3 weeks asking which controller to buy; no comparison on the site.', evidence: JSON.stringify({ questions30: 7 }), status: 'published', created_at: at(-24, 9), published_at: at(-21, 10), baseline: JSON.stringify({ window_days: 21, questions_before: 7 }) });
    const rcDraft = insert('cms_drafts', { page_id: null, kind: 'new_page', new_path: '/blog/rc-n3-vs-rc-2', new_title: 'RC-N3 vs DJI RC 2: Which Mini 5 Pro controller should you buy?', new_type: 'blog', title: 'New comparison article: RC-N3 vs DJI RC 2', rationale: '7 customer emails in 3 weeks asking which controller to buy.', proposed_body: get<{ body: string }>('SELECT body FROM cms_pages WHERE path = ?', '/blog/rc-n3-vs-rc-2')!.body, status: 'published', created_by: U.leo, created_by_ai: 1, content_opportunity_id: rcOpp, created_at: at(-23, 15), reviewed_by: U.marcus, reviewed_at: at(-22, 11), review_note: 'Checked prices against Shopify. Good to go.', published_at: at(-21, 10) });
    run('UPDATE content_opportunities SET draft_id = ? WHERE id = ?', rcDraft, rcOpp);

    insert('outreach_members', { list_id: ol, customer_id: C.noah, reason: 'Quote Q-2043 sent 16 days ago, one follow-up, no reply.', talking_points: 'Creator Combo is in stock at Vancouver and Warehouse; Toronto hands-on available.', status: 'to_contact', assigned_to: U.daniel, updated_at: at(-1, 9) });
  });

  // run the AI layer once so insights, follow-up decisions and content opportunities exist
  return { ok: true };
}

const isMain = process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/').split('/').pop()!);
if (isMain) {
  if (process.env.HQ_MODE === 'live') {
    console.error('Refusing to load demo data into the live database. Run with HQ_MODE=demo (or remove Shopify/Google settings from .env).');
    process.exit(1);
  }
  const reset = process.argv.includes('--reset');
  seed({ reset });
  const { runEngines } = await import('../ai/run.ts');
  const summary = await runEngines({ actorId: null });
  const counts = all<{ name: string }>(`SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name`).map((t) => `${t.name}=${get<{ n: number }>(`SELECT COUNT(*) n FROM "${t.name}"`)!.n}`);
  console.log('Seeded demo data:', counts.join(' '));
  console.log('AI layer:', JSON.stringify(summary));
  closeDb();
  void db;
}
