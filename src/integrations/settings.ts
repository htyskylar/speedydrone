// Integration configuration: environment variables first, then values saved from the Connections page
// (e.g. the Gmail refresh token from "Connect Gmail"). Saved values live in the local database only.
import { get, run, all } from '../db/db.ts';
import { nowIso } from '../lib/time.ts';

export function setting(key: string): string | undefined {
  const env = process.env[key];
  if (env !== undefined && env !== '') return env;
  try {
    return get<{ value: string }>(`SELECT value FROM integration_settings WHERE key = ?`, key)?.value ?? undefined;
  } catch {
    return undefined; // database not migrated yet
  }
}

export function saveSetting(key: string, value: string | null) {
  if (value === null) run(`DELETE FROM integration_settings WHERE key = ?`, key);
  else run(`INSERT INTO integration_settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`, key, value, nowIso());
}

/** Where a setting came from, for the Connections page (never shows secret values). */
export function settingSource(key: string): 'env' | 'saved' | null {
  if (process.env[key]) return 'env';
  return get(`SELECT 1 FROM integration_settings WHERE key = ?`, key) ? 'saved' : null;
}

export const list = (raw?: string) => (raw ?? '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);

export function shopifyConfig() {
  const store = setting('SHOPIFY_STORE')?.replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  const token = setting('SHOPIFY_ADMIN_TOKEN');
  const clientId = setting('SHOPIFY_CLIENT_ID');
  const clientSecret = setting('SHOPIFY_CLIENT_SECRET');
  return {
    store,
    apiVersion: setting('SHOPIFY_API_VERSION') ?? '2026-10',
    token,
    clientId,
    clientSecret,
    auth: token ? ('token' as const) : clientId && clientSecret ? ('client_credentials' as const) : null,
    syncDays: Number(setting('SHOPIFY_SYNC_DAYS') ?? 365),
    configured: !!store && !!(token || (clientId && clientSecret)),
  };
}

export function gmailConfig() {
  const salesAddresses = list(setting('GMAIL_SALES_ADDRESSES'));
  return {
    clientId: setting('GOOGLE_CLIENT_ID'),
    clientSecret: setting('GOOGLE_CLIENT_SECRET'),
    refreshToken: setting('GMAIL_REFRESH_TOKEN'),
    account: setting('GMAIL_ACCOUNT'),
    salesAddresses,
    /** Which mail counts as sales mail. Required before syncing so personal mail never lands in HQ. */
    query: setting('GMAIL_QUERY') ?? (salesAddresses.length ? `{${salesAddresses.map((a) => `to:${a} from:${a} deliveredto:${a}`).join(' ')}} -category:promotions -category:social` : undefined),
    ignoreSenders: [...list(setting('GMAIL_IGNORE_SENDERS')), 'no-reply', 'noreply', 'donotreply', 'do-not-reply', 'mailer-daemon', 'postmaster', 'notifications@', 'notification@', 'bounce', '@shopify.com', '@shopifyemail.com'],
    syncDays: Number(setting('GMAIL_SYNC_DAYS') ?? 90),
    baseUrl: (setting('HQ_BASE_URL') ?? `http://localhost:${process.env.PORT ?? 3000}`).replace(/\/$/, ''),
    connected: !!(setting('GOOGLE_CLIENT_ID') && setting('GOOGLE_CLIENT_SECRET') && setting('GMAIL_REFRESH_TOKEN')),
    appConfigured: !!(setting('GOOGLE_CLIENT_ID') && setting('GOOGLE_CLIENT_SECRET')),
  };
}

export function recentRuns(limit = 20) {
  return all<{ id: number; source: string; started_at: string; finished_at: string | null; status: string; records: number | null; detail: string | null }>(
    `SELECT * FROM sync_runs ORDER BY id DESC LIMIT ?`, limit,
  );
}
