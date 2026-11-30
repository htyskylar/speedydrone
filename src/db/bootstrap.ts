// First start in live mode: an empty HQ with roles, Autopilot rules and an owner account.
// Locations, products, stock, customers, orders and conversations then arrive from Shopify and Gmail.
import { get, insert, setMeta, meta, run } from './db.ts';
import { nowIso } from '../lib/time.ts';
import { ensureRules } from '../ai/followups.ts';
import { shopifyConfig, gmailConfig } from '../integrations/settings.ts';
import { ensureShopifySources } from '../integrations/shopify.ts';
import { ensureGmailSource } from '../integrations/gmail.ts';

export function bootstrapLive() {
  ensureRules();
  if (!meta('live_bootstrapped')) {
    // with real customers, nothing goes out automatically until a manager turns it on
    run(`UPDATE followup_rules SET mode = 'draft' WHERE key = 'quote_follow_up_small'`);
    setMeta('live_bootstrapped', nowIso());
    setMeta('seeded_at', nowIso());
    setMeta('mode', 'live');
  }
  if (!get(`SELECT id FROM users WHERE active = 1 LIMIT 1`)) {
    const domain = (shopifyConfig().store ?? 'example.com').replace(/\.myshopify\.com$/, '.example');
    insert('users', { name: process.env.HQ_OWNER_NAME ?? 'HQ Owner', email: process.env.HQ_OWNER_EMAIL ?? `owner@${domain}`, role: 'owner', title: 'Owner', active: 1 });
  }
  if (shopifyConfig().configured) ensureShopifySources();
  if (gmailConfig().connected) ensureGmailSource();
}
