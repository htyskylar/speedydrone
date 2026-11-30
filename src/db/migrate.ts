// Additive migrations for databases created before a column/table existed. Safe to run on every start.
import { all, db, get, insert } from './db.ts';
import { defaultPermissions } from '../lib/auth.ts';

const COLUMNS: Array<[table: string, column: string, type: string]> = [
  ['locations', 'shopify_location_id', 'TEXT'],
  ['products', 'shopify_product_id', 'TEXT'],
  ['products', 'product_type', 'TEXT'],
  ['skus', 'shopify_inventory_item_id', 'TEXT'],
  ['customers', 'updated_at', 'TEXT'],
  ['messages', 'external_id', 'TEXT'],
  ['messages', 'rfc822_id', 'TEXT'],
  ['orders', 'external_updated_at', 'TEXT'],
  ['orders', 'financial_status', 'TEXT'],
  ['shipments', 'external_id', 'TEXT'],
  ['outbox', 'external_id', 'TEXT'],
];

export function migrate() {
  const d = db();
  for (const [table, column, type] of COLUMNS) {
    const cols = all<{ name: string }>(`PRAGMA table_info(${table})`).map((c) => c.name);
    if (cols.length && !cols.includes(column)) d.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  }
  d.exec(`
    CREATE TABLE IF NOT EXISTS integration_settings (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT);
    CREATE TABLE IF NOT EXISTS sync_runs (
      id INTEGER PRIMARY KEY, source TEXT NOT NULL, started_at TEXT NOT NULL, finished_at TEXT,
      status TEXT NOT NULL, records INTEGER, detail TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS ux_loc_shopify ON locations(shopify_location_id) WHERE shopify_location_id IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS ux_prod_shopify ON products(shopify_product_id) WHERE shopify_product_id IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS ux_sku_variant ON skus(shopify_variant_id) WHERE shopify_variant_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS ix_sku_invitem ON skus(shopify_inventory_item_id);
    CREATE UNIQUE INDEX IF NOT EXISTS ux_cust_shopify ON customers(shopify_customer_id) WHERE shopify_customer_id IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS ux_order_shopify ON orders(shopify_order_id) WHERE shopify_order_id IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS ux_msg_external ON messages(external_id) WHERE external_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS ix_conv_thread ON conversations(gmail_thread_id);
    CREATE INDEX IF NOT EXISTS ix_pay_ref ON payments(gateway_ref);
    CREATE INDEX IF NOT EXISTS ix_refund_ref ON refunds(gateway_ref);
  `);
  // new modules get their default permissions without touching edited ones
  for (const p of defaultPermissions()) {
    if (!get(`SELECT 1 FROM role_permissions WHERE role = ? AND module = ?`, p.role, p.module)) insert('role_permissions', p);
  }
}
