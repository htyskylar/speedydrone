// Runs every configured integration. Each one records its own success/failure in Data Health,
// so one broken feed never blocks the others.
import { shopifyConfig, gmailConfig } from './settings.ts';
import { syncShopify } from './shopify.ts';
import { syncGmail } from './gmail.ts';

export interface SyncResult { source: string; ok: boolean; detail: string }

let running: Promise<SyncResult[]> | null = null;

export function syncAll(opts: { full?: boolean; only?: 'shopify' | 'gmail' } = {}): Promise<SyncResult[]> {
  if (running) return running;
  running = (async () => {
    const out: SyncResult[] = [];
    if ((!opts.only || opts.only === 'shopify') && shopifyConfig().configured) {
      try {
        const s = await syncShopify({ full: opts.full });
        out.push({ source: 'shopify', ok: true, detail: `${s.orders} orders, ${s.customers} customers, ${s.variants} variants, ${s.inventory} stock levels, ${s.locations} locations` });
      } catch (e: any) {
        out.push({ source: 'shopify', ok: false, detail: String(e?.message ?? e) });
      }
    }
    const g = gmailConfig();
    if ((!opts.only || opts.only === 'gmail') && g.connected) {
      try {
        const r = await syncGmail({ full: opts.full });
        out.push({ source: 'gmail', ok: true, detail: `${r.records} new messages (${r.detail})` });
      } catch (e: any) {
        out.push({ source: 'gmail', ok: false, detail: String(e?.message ?? e) });
      }
    }
    return out;
  })().finally(() => { running = null; });
  return running;
}

export const anyIntegration = () => shopifyConfig().configured || gmailConfig().connected;
