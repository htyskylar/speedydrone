-- SpeedyDrone Retail Operations HQ — data model
-- Every business thread is traceable: customer → conversation → quote → opportunity → order → payment/refund/bank,
-- with stock by SKU × location, purchasing, staff tasks and an activity log tying it together.
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);

-- ───────────────────────── People & access
CREATE TABLE IF NOT EXISTS locations (
  id INTEGER PRIMARY KEY, code TEXT UNIQUE NOT NULL, name TEXT NOT NULL,
  kind TEXT NOT NULL,              -- store | warehouse
  city TEXT, pickup INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, email TEXT UNIQUE NOT NULL,
  role TEXT NOT NULL,              -- owner | manager | sales | ops | finance | marketing | staff
  title TEXT, location_id INTEGER REFERENCES locations(id), active INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS role_permissions (
  role TEXT NOT NULL, module TEXT NOT NULL,
  level TEXT NOT NULL,             -- none | view | edit | manage
  PRIMARY KEY (role, module)
);

-- ───────────────────────── Catalogue & inventory
CREATE TABLE IF NOT EXISTS products (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, brand TEXT, model TEXT,
  category TEXT NOT NULL,          -- consumer | enterprise | agriculture | accessory | service
  page_path TEXT, status TEXT NOT NULL DEFAULT 'active'
);
CREATE TABLE IF NOT EXISTS skus (
  id INTEGER PRIMARY KEY, sku TEXT UNIQUE NOT NULL, product_id INTEGER NOT NULL REFERENCES products(id),
  name TEXT NOT NULL,
  kind TEXT NOT NULL,              -- unit | bundle | accessory | service
  price REAL NOT NULL, cost REAL, shopify_variant_id TEXT, active INTEGER NOT NULL DEFAULT 1
);
-- What is physically inside a bundle box (e.g. Fly More Combo → 3 batteries)
CREATE TABLE IF NOT EXISTS bundle_contents (
  id INTEGER PRIMARY KEY, bundle_sku_id INTEGER NOT NULL REFERENCES skus(id),
  item TEXT NOT NULL, qty INTEGER NOT NULL DEFAULT 1, component_sku_id INTEGER REFERENCES skus(id)
);
CREATE TABLE IF NOT EXISTS inventory_levels (
  sku_id INTEGER NOT NULL REFERENCES skus(id), location_id INTEGER NOT NULL REFERENCES locations(id),
  on_hand INTEGER NOT NULL DEFAULT 0, reserved INTEGER NOT NULL DEFAULT 0,
  reserved_note TEXT, synced_at TEXT,
  PRIMARY KEY (sku_id, location_id)
);
-- Physical counts in a store; system_qty is what the inventory system said at count time
CREATE TABLE IF NOT EXISTS stock_counts (
  id INTEGER PRIMARY KEY, sku_id INTEGER NOT NULL REFERENCES skus(id), location_id INTEGER NOT NULL REFERENCES locations(id),
  counted_qty INTEGER NOT NULL, system_qty INTEGER NOT NULL, counted_by INTEGER REFERENCES users(id),
  counted_at TEXT NOT NULL, note TEXT
);

-- ───────────────────────── Suppliers & purchasing
CREATE TABLE IF NOT EXISTS suppliers (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, contact_name TEXT, email TEXT, phone TEXT,
  lead_time_days INTEGER, terms TEXT, notes TEXT
);
-- "Supplier has stock" — availability reported by the supplier feed, NOT our stock
CREATE TABLE IF NOT EXISTS supplier_stock (
  supplier_id INTEGER NOT NULL REFERENCES suppliers(id), sku_id INTEGER NOT NULL REFERENCES skus(id),
  qty_available INTEGER NOT NULL, unit_cost REAL, checked_at TEXT,
  PRIMARY KEY (supplier_id, sku_id)
);
CREATE TABLE IF NOT EXISTS purchase_orders (
  id INTEGER PRIMARY KEY, number TEXT UNIQUE NOT NULL, supplier_id INTEGER NOT NULL REFERENCES suppliers(id),
  status TEXT NOT NULL,            -- draft | ordered | partial | received | cancelled
  ship_to_location_id INTEGER REFERENCES locations(id), ordered_at TEXT, expected_at TEXT,
  created_by INTEGER REFERENCES users(id), notes TEXT, quote_id INTEGER
);
CREATE TABLE IF NOT EXISTS po_lines (
  id INTEGER PRIMARY KEY, po_id INTEGER NOT NULL REFERENCES purchase_orders(id),
  sku_id INTEGER NOT NULL REFERENCES skus(id), qty_ordered INTEGER NOT NULL, unit_cost REAL
);
CREATE TABLE IF NOT EXISTS receipts (
  id INTEGER PRIMARY KEY, po_id INTEGER NOT NULL REFERENCES purchase_orders(id),
  location_id INTEGER NOT NULL REFERENCES locations(id), received_at TEXT NOT NULL,
  received_by INTEGER REFERENCES users(id), note TEXT
);
CREATE TABLE IF NOT EXISTS receipt_lines (
  id INTEGER PRIMARY KEY, receipt_id INTEGER NOT NULL REFERENCES receipts(id),
  po_line_id INTEGER NOT NULL REFERENCES po_lines(id), sku_id INTEGER NOT NULL REFERENCES skus(id),
  qty_received INTEGER NOT NULL, qty_damaged INTEGER NOT NULL DEFAULT 0
);

-- ───────────────────────── Customers & sales
CREATE TABLE IF NOT EXISTS customers (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, email TEXT UNIQUE, phone TEXT, company TEXT, city TEXT,
  segment TEXT,                    -- consumer | prosumer | enterprise | agriculture | public_safety
  owner_id INTEGER REFERENCES users(id), source TEXT,
  email_consent TEXT NOT NULL DEFAULT 'unknown',   -- granted | transactional_only | unknown | revoked
  consent_source TEXT, consent_at TEXT, do_not_contact INTEGER NOT NULL DEFAULT 0,
  created_at TEXT, notes TEXT, shopify_customer_id TEXT
);
CREATE TABLE IF NOT EXISTS opportunities (
  id INTEGER PRIMARY KEY, customer_id INTEGER NOT NULL REFERENCES customers(id), title TEXT NOT NULL,
  stage TEXT NOT NULL,             -- new | qualified | quoted | negotiating | won | lost
  value REAL, owner_id INTEGER REFERENCES users(id), source TEXT, created_at TEXT,
  expected_close_at TEXT, closed_at TEXT, lost_reason TEXT, next_step TEXT
);
CREATE TABLE IF NOT EXISTS conversations (
  id INTEGER PRIMARY KEY, customer_id INTEGER NOT NULL REFERENCES customers(id), subject TEXT NOT NULL,
  channel TEXT NOT NULL,           -- email | web_form | phone | walk_in
  mailbox TEXT, status TEXT NOT NULL DEFAULT 'open',        -- open | closed
  waiting_on TEXT NOT NULL DEFAULT 'us',                    -- us | customer | none
  assigned_to INTEGER REFERENCES users(id), product_sku_id INTEGER REFERENCES skus(id),
  opportunity_id INTEGER REFERENCES opportunities(id), topic TEXT,
  created_at TEXT, last_inbound_at TEXT, last_outbound_at TEXT,
  next_follow_up_at TEXT, follow_up_note TEXT, closed_reason TEXT, gmail_thread_id TEXT
);
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY, conversation_id INTEGER NOT NULL REFERENCES conversations(id),
  direction TEXT NOT NULL,         -- in | out | note
  author_user_id INTEGER REFERENCES users(id), from_addr TEXT, to_addr TEXT, subject TEXT,
  body TEXT NOT NULL, sent_at TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'sent'   -- sent | draft
);
CREATE TABLE IF NOT EXISTS quotes (
  id INTEGER PRIMARY KEY, number TEXT UNIQUE NOT NULL, customer_id INTEGER NOT NULL REFERENCES customers(id),
  conversation_id INTEGER REFERENCES conversations(id), opportunity_id INTEGER REFERENCES opportunities(id),
  status TEXT NOT NULL,            -- draft | sent | accepted | expired | declined
  subtotal REAL, tax REAL, total REAL, currency TEXT NOT NULL DEFAULT 'CAD',
  created_by INTEGER REFERENCES users(id), created_at TEXT, sent_at TEXT, valid_until TEXT,
  follow_up_at TEXT, follow_up_count INTEGER NOT NULL DEFAULT 0, chase_stopped_reason TEXT, notes TEXT
);
CREATE TABLE IF NOT EXISTS quote_lines (
  id INTEGER PRIMARY KEY, quote_id INTEGER NOT NULL REFERENCES quotes(id), sku_id INTEGER REFERENCES skus(id),
  description TEXT, qty INTEGER NOT NULL, unit_price REAL NOT NULL
);

-- ───────────────────────── Orders & cash
CREATE TABLE IF NOT EXISTS orders (
  id INTEGER PRIMARY KEY, number TEXT UNIQUE NOT NULL, customer_id INTEGER REFERENCES customers(id),
  channel TEXT NOT NULL,           -- online | store | phone | b2b
  location_id INTEGER REFERENCES locations(id), source_key TEXT,   -- data source that delivered it
  status TEXT NOT NULL,            -- open | closed | cancelled
  fulfillment_status TEXT NOT NULL,-- unfulfilled | ready_for_pickup | shipped | delivered | picked_up
  subtotal REAL, tax REAL, shipping REAL, total REAL NOT NULL, currency TEXT NOT NULL DEFAULT 'CAD',
  placed_at TEXT NOT NULL, quote_id INTEGER REFERENCES quotes(id), opportunity_id INTEGER REFERENCES opportunities(id),
  shopify_order_id TEXT, note TEXT
);
CREATE TABLE IF NOT EXISTS order_lines (
  id INTEGER PRIMARY KEY, order_id INTEGER NOT NULL REFERENCES orders(id), sku_id INTEGER REFERENCES skus(id),
  qty INTEGER NOT NULL, unit_price REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS payments (
  id INTEGER PRIMARY KEY, order_id INTEGER NOT NULL REFERENCES orders(id), amount REAL NOT NULL,
  method TEXT NOT NULL,            -- card | etransfer | cash | wire | financing
  gateway TEXT, gateway_ref TEXT, captured_at TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'captured'
);
CREATE TABLE IF NOT EXISTS refunds (
  id INTEGER PRIMARY KEY, order_id INTEGER NOT NULL REFERENCES orders(id), amount REAL NOT NULL, reason TEXT,
  status TEXT NOT NULL,            -- requested | verified | processed | rejected
  requested_at TEXT NOT NULL, processed_at TEXT, requested_by INTEGER REFERENCES users(id),
  verified_by INTEGER REFERENCES users(id), gateway_ref TEXT
);
-- Bank feed lines; matched_* links prove the money actually moved
CREATE TABLE IF NOT EXISTS bank_transactions (
  id INTEGER PRIMARY KEY, posted_at TEXT NOT NULL, amount REAL NOT NULL, description TEXT, reference TEXT,
  matched_payment_id INTEGER REFERENCES payments(id), matched_refund_id INTEGER REFERENCES refunds(id), account TEXT
);
CREATE TABLE IF NOT EXISTS shipments (
  id INTEGER PRIMARY KEY, order_id INTEGER NOT NULL REFERENCES orders(id), carrier TEXT, tracking TEXT,
  shipped_at TEXT, delivered_at TEXT, status TEXT
);
CREATE TABLE IF NOT EXISTS order_notes (
  id INTEGER PRIMARY KEY, order_id INTEGER NOT NULL REFERENCES orders(id), user_id INTEGER REFERENCES users(id),
  kind TEXT NOT NULL DEFAULT 'note', body TEXT NOT NULL, created_at TEXT NOT NULL
);

-- ───────────────────────── Work
CREATE TABLE IF NOT EXISTS projects (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, goal TEXT, owner_id INTEGER REFERENCES users(id),
  status TEXT NOT NULL DEFAULT 'active', due_at TEXT, created_at TEXT
);
CREATE TABLE IF NOT EXISTS tasks (
  id INTEGER PRIMARY KEY, title TEXT NOT NULL, description TEXT, done_criteria TEXT,
  project_id INTEGER REFERENCES projects(id), owner_id INTEGER REFERENCES users(id),
  reviewer_id INTEGER REFERENCES users(id), created_by INTEGER REFERENCES users(id),
  status TEXT NOT NULL DEFAULT 'todo',  -- todo | in_progress | blocked | in_review | returned | done | cancelled
  priority TEXT NOT NULL DEFAULT 'normal', due_at TEXT, created_at TEXT, updated_at TEXT, completed_at TEXT,
  entity_type TEXT, entity_id INTEGER,   -- what business record this work is about
  source TEXT NOT NULL DEFAULT 'manual', source_ref TEXT,   -- manual | ai_insight | followup | content | outreach
  progress INTEGER NOT NULL DEFAULT 0, result_note TEXT, blocker_note TEXT, review_note TEXT
);
CREATE TABLE IF NOT EXISTS task_events (
  id INTEGER PRIMARY KEY, task_id INTEGER NOT NULL REFERENCES tasks(id), user_id INTEGER REFERENCES users(id),
  kind TEXT NOT NULL, body TEXT, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS activity (
  id INTEGER PRIMARY KEY, at TEXT NOT NULL, user_id INTEGER REFERENCES users(id),
  entity_type TEXT NOT NULL, entity_id INTEGER, action TEXT NOT NULL, detail TEXT, customer_id INTEGER
);

-- ───────────────────────── Website, traffic & search
CREATE TABLE IF NOT EXISTS web_sessions (
  id TEXT PRIMARY KEY, visitor_id TEXT, started_at TEXT NOT NULL, source TEXT, medium TEXT, campaign TEXT,
  referrer TEXT, landing_path TEXT, device TEXT, city TEXT, pageviews INTEGER,
  customer_id INTEGER REFERENCES customers(id),   -- only set when the link is verifiable
  link_evidence TEXT
);
CREATE TABLE IF NOT EXISTS pageviews (
  id INTEGER PRIMARY KEY, session_id TEXT NOT NULL REFERENCES web_sessions(id), path TEXT NOT NULL,
  viewed_at TEXT NOT NULL, seconds INTEGER
);
CREATE TABLE IF NOT EXISTS form_submissions (
  id INTEGER PRIMARY KEY, session_id TEXT REFERENCES web_sessions(id), form TEXT, path TEXT, name TEXT, email TEXT,
  message TEXT, submitted_at TEXT NOT NULL, customer_id INTEGER REFERENCES customers(id),
  conversation_id INTEGER REFERENCES conversations(id)
);
CREATE TABLE IF NOT EXISTS search_queries (
  id INTEGER PRIMARY KEY, period_start TEXT, period_end TEXT, query TEXT NOT NULL, page_path TEXT,
  impressions INTEGER, clicks INTEGER, position REAL, results INTEGER,
  source TEXT NOT NULL             -- google | bing | site_search
);
CREATE TABLE IF NOT EXISTS ai_visibility (
  id INTEGER PRIMARY KEY, checked_at TEXT NOT NULL, engine TEXT NOT NULL, prompt TEXT NOT NULL,
  mentioned INTEGER NOT NULL, cited_url TEXT, competitors TEXT, note TEXT
);

-- ───────────────────────── CMS
CREATE TABLE IF NOT EXISTS cms_pages (
  id INTEGER PRIMARY KEY, path TEXT UNIQUE NOT NULL, title TEXT NOT NULL,
  type TEXT NOT NULL,              -- product | collection | blog | faq | page
  product_id INTEGER REFERENCES products(id), meta_description TEXT, body TEXT,
  status TEXT NOT NULL DEFAULT 'published', updated_at TEXT, updated_by INTEGER REFERENCES users(id)
);
CREATE TABLE IF NOT EXISTS cms_menus (
  id INTEGER PRIMARY KEY, menu TEXT NOT NULL, label TEXT NOT NULL, path TEXT NOT NULL,
  position INTEGER NOT NULL, parent_id INTEGER REFERENCES cms_menus(id)
);
CREATE TABLE IF NOT EXISTS cms_images (
  id INTEGER PRIMARY KEY, page_id INTEGER REFERENCES cms_pages(id), file TEXT NOT NULL, alt TEXT, caption TEXT
);
CREATE TABLE IF NOT EXISTS cms_drafts (
  id INTEGER PRIMARY KEY, page_id INTEGER REFERENCES cms_pages(id),
  kind TEXT NOT NULL,              -- edit | new_page
  new_path TEXT, new_title TEXT, new_type TEXT,
  title TEXT NOT NULL, rationale TEXT, before_body TEXT, proposed_body TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending_review',   -- pending_review | approved | rejected | published
  created_by INTEGER REFERENCES users(id), created_by_ai INTEGER NOT NULL DEFAULT 0,
  content_opportunity_id INTEGER, created_at TEXT, reviewed_by INTEGER REFERENCES users(id), reviewed_at TEXT,
  review_note TEXT, published_at TEXT
);

-- ───────────────────────── Knowledge
CREATE TABLE IF NOT EXISTS handbook_articles (
  id INTEGER PRIMARY KEY, title TEXT NOT NULL,
  category TEXT NOT NULL,          -- compatibility | warranty | returns | training | regulations | operations
  question TEXT, answer TEXT NOT NULL, evidence TEXT, applies_to TEXT,
  status TEXT NOT NULL,            -- draft | in_review | approved | needs_update
  author_id INTEGER REFERENCES users(id), reviewer_id INTEGER REFERENCES users(id),
  reviewed_at TEXT, review_due_at TEXT, created_at TEXT, updated_at TEXT
);

-- ───────────────────────── Data health
CREATE TABLE IF NOT EXISTS data_sources (
  id INTEGER PRIMARY KEY, key TEXT UNIQUE NOT NULL, name TEXT NOT NULL, system TEXT, feeds TEXT,
  location_id INTEGER REFERENCES locations(id),
  expected_every_minutes INTEGER NOT NULL, last_sync_at TEXT, last_success_at TEXT, last_record_at TEXT,
  last_status TEXT, last_error TEXT, records_last_sync INTEGER
);

-- ───────────────────────── AI layer
CREATE TABLE IF NOT EXISTS ai_insights (
  id INTEGER PRIMARY KEY, kind TEXT NOT NULL, title TEXT NOT NULL, summary TEXT, evidence TEXT,
  severity TEXT NOT NULL,          -- low | medium | high
  entity_type TEXT, entity_id INTEGER,
  status TEXT NOT NULL DEFAULT 'new',   -- new | tasked | dismissed | resolved
  task_id INTEGER REFERENCES tasks(id), fingerprint TEXT UNIQUE, suggested_task TEXT,
  created_at TEXT, decided_by INTEGER REFERENCES users(id), decided_at TEXT, decision_note TEXT
);
CREATE TABLE IF NOT EXISTS followup_rules (
  id INTEGER PRIMARY KEY, key TEXT UNIQUE NOT NULL, name TEXT NOT NULL, description TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  mode TEXT NOT NULL,              -- suggest | draft | auto_send
  params TEXT
);
CREATE TABLE IF NOT EXISTS followup_decisions (
  id INTEGER PRIMARY KEY, conversation_id INTEGER REFERENCES conversations(id), quote_id INTEGER REFERENCES quotes(id),
  decision TEXT NOT NULL,          -- send_follow_up | remind_on_date | stop_chasing | reply_needed | wait | blocked
  reason TEXT NOT NULL, evidence TEXT, evidence_message_id INTEGER REFERENCES messages(id), resume_at TEXT,
  draft_subject TEXT, draft_body TEXT,
  status TEXT NOT NULL DEFAULT 'proposed',   -- proposed | approved | sent | dismissed | applied | superseded
  rule_key TEXT, engine TEXT NOT NULL DEFAULT 'rules', fingerprint TEXT,
  created_at TEXT NOT NULL, decided_by INTEGER REFERENCES users(id), decided_at TEXT,
  outbox_id INTEGER, task_id INTEGER
);
CREATE TABLE IF NOT EXISTS outbox (
  id INTEGER PRIMARY KEY, conversation_id INTEGER REFERENCES conversations(id), customer_id INTEGER REFERENCES customers(id),
  to_addr TEXT NOT NULL, subject TEXT NOT NULL, body TEXT NOT NULL,
  status TEXT NOT NULL,            -- queued | sent | blocked | failed | cancelled
  mode TEXT NOT NULL,              -- manual | auto
  rule_key TEXT, scheduled_for TEXT, sent_at TEXT, transport TEXT, block_reason TEXT,
  created_by INTEGER REFERENCES users(id), created_at TEXT NOT NULL, decision_id INTEGER
);
CREATE TABLE IF NOT EXISTS outreach_lists (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, segment_key TEXT, purpose TEXT, owner_id INTEGER REFERENCES users(id),
  status TEXT NOT NULL DEFAULT 'active', created_at TEXT
);
CREATE TABLE IF NOT EXISTS outreach_members (
  id INTEGER PRIMARY KEY, list_id INTEGER NOT NULL REFERENCES outreach_lists(id),
  customer_id INTEGER NOT NULL REFERENCES customers(id), reason TEXT, talking_points TEXT, evidence TEXT,
  status TEXT NOT NULL DEFAULT 'to_contact',   -- to_contact | drafted | contacted | replied | converted | skipped
  assigned_to INTEGER REFERENCES users(id), draft_subject TEXT, draft_body TEXT, outcome TEXT, updated_at TEXT,
  UNIQUE (list_id, customer_id)
);
CREATE TABLE IF NOT EXISTS content_opportunities (
  id INTEGER PRIMARY KEY, topic_key TEXT UNIQUE NOT NULL, title TEXT NOT NULL, page_path TEXT,
  recommendation TEXT NOT NULL,    -- placement_fix | faq | comparison | new_page
  rationale TEXT, evidence TEXT,
  status TEXT NOT NULL DEFAULT 'new',   -- new | drafted | published | dismissed
  draft_id INTEGER, task_id INTEGER, created_at TEXT, published_at TEXT, baseline TEXT
);

-- ───────────────────────── Integrations (Shopify, Gmail)
CREATE TABLE IF NOT EXISTS integration_settings (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT);
CREATE TABLE IF NOT EXISTS sync_runs (
  id INTEGER PRIMARY KEY, source TEXT NOT NULL, started_at TEXT NOT NULL, finished_at TEXT,
  status TEXT NOT NULL, records INTEGER, detail TEXT
);

CREATE INDEX IF NOT EXISTS ix_conv_customer ON conversations(customer_id);
CREATE INDEX IF NOT EXISTS ix_msg_conv ON messages(conversation_id, sent_at);
CREATE INDEX IF NOT EXISTS ix_orders_customer ON orders(customer_id);
CREATE INDEX IF NOT EXISTS ix_orders_placed ON orders(placed_at);
CREATE INDEX IF NOT EXISTS ix_payments_order ON payments(order_id);
CREATE INDEX IF NOT EXISTS ix_refunds_order ON refunds(order_id);
CREATE INDEX IF NOT EXISTS ix_tasks_owner ON tasks(owner_id, status);
CREATE INDEX IF NOT EXISTS ix_tasks_entity ON tasks(entity_type, entity_id);
CREATE INDEX IF NOT EXISTS ix_activity_entity ON activity(entity_type, entity_id);
CREATE INDEX IF NOT EXISTS ix_activity_customer ON activity(customer_id, at);
CREATE INDEX IF NOT EXISTS ix_pv_session ON pageviews(session_id);
CREATE INDEX IF NOT EXISTS ix_pv_path ON pageviews(path, viewed_at);
CREATE INDEX IF NOT EXISTS ix_sessions_started ON web_sessions(started_at);
