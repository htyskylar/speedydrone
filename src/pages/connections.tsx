/** @jsxImportSource hono/jsx */
// Connections: Shopify and Gmail status, test/sync buttons, Google sign-in for the sales mailbox,
// and the exact setup steps. Secrets are never shown.
import type { App } from '../http.ts';
import { allowed, act, formData, setFlash } from '../http.ts';
import { Layout, Forbidden } from '../ui/layout.tsx';
import { Card, Badge, Status, Empty } from '../ui/components.tsx';
import { shopifyConfig, gmailConfig, settingSource, saveSetting, recentRuns, setting } from '../integrations/settings.ts';
import { testShopify } from '../integrations/shopify.ts';
import { authUrl, handleCallback, disconnectGmail, testGmail, redirectUri, SCOPES } from '../integrations/gmail.ts';
import { syncAll } from '../integrations/sync.ts';
import { runEngines } from '../ai/run.ts';
import { transport, transportLabel } from '../ai/outbox.ts';
import { source } from '../domain/dataHealth.ts';
import { all } from '../db/db.ts';
import { fmtDateTime, rel } from '../lib/time.ts';

const SHOPIFY_SCOPES = ['read_products', 'read_inventory', 'read_locations', 'read_customers', 'read_orders', 'read_all_orders'];
const LIVE = () => process.env.HQ_MODE === 'live';

const Src = ({ k }: { k: string }) => {
  const s = settingSource(k);
  return s ? <Badge tone="ok">{s === 'env' ? 'set in .env' : 'saved by Connect'}</Badge> : <Badge tone="muted">not set</Badge>;
};

export function register(app: App) {
  app.get('/connections', (c) => {
    const user = c.get('user');
    if (!allowed(c, 'connections')) return c.html(<Forbidden user={user} module="connections" />, 403);
    const canManage = allowed(c, 'connections', 'manage');
    const sh = shopifyConfig();
    const gm = gmailConfig();
    const shopifySources = all<{ key: string }>(`SELECT key FROM data_sources WHERE key LIKE 'shopify_%' ORDER BY id`).map((r) => source(r.key)!).filter(Boolean);
    const gmailSource = source('gmail_sales');
    const runs = recentRuns(15);
    return c.html(
      <Layout title="Connections" user={user} active="connections" flash={c.get('flash')}
        subtitle="Where HQ's real data comes from. Shopify supplies locations, products, stock, customers and orders (read-only). Gmail supplies the sales conversations and, once you allow it, sends replies in the same thread.">
        <div class={`callout ${LIVE() ? 'ok' : 'warn'}`}>
          <strong>{LIVE() ? 'Live mode — this HQ shows your real data' : 'Demo mode — this HQ shows made-up demo data'}</strong>
          {LIVE()
            ? <>Database: <code class="mono">{process.env.HQ_DB}</code>. Demo data lives in a separate file and is never mixed in.</>
            : <>Put Shopify and/or Google settings in <code class="mono">.env</code> (or set <code class="mono">HQ_MODE=live</code>) and restart: HQ switches to a separate live database, so demo records never mix with real ones.</>}
        </div>

        <div class="split-even">
          <Card title="Shopify" sub="Read-only Admin API sync every 10 minutes: locations, products & variants, stock per location, customers with email-marketing consent, orders with payments, refunds and shipments."
            actions={sh.configured ? <Badge tone="ok">Configured</Badge> : <Badge tone="warn">Not configured</Badge>}>
            <table class="table compact">
              <tbody>
                <tr><td>Store</td><td>{sh.store ? <span class="mono">{sh.store}</span> : <span class="muted">SHOPIFY_STORE not set</span>} <Src k="SHOPIFY_STORE" /></td></tr>
                <tr><td>Sign-in</td><td>{sh.auth === 'token' ? 'Admin API access token (legacy custom app)' : sh.auth === 'client_credentials' ? 'Dev Dashboard app — client credentials (24 h tokens, renewed automatically)' : <span class="muted">No credentials</span>}</td></tr>
                <tr><td>API version</td><td class="mono">{sh.apiVersion}</td></tr>
                <tr><td>First import</td><td>Orders from the last {sh.syncDays} days, then only what changed</td></tr>
              </tbody>
            </table>
            {shopifySources.length ? (
              <table class="table compact" style="margin-top:8px">
                <thead><tr><th>Feed</th><th>Status</th><th>Last good sync</th><th class="num">Records</th></tr></thead>
                <tbody>{shopifySources.map((s) => <tr><td>{s.name}{s.last_error ? <span class="sub" style="color:var(--bad)">{s.last_error}</span> : null}</td><td><Status s={s.last_status === 'never' ? 'draft' : s.fresh.state} label={s.last_status === 'never' ? 'Not synced yet' : undefined} /></td><td>{s.last_success_at ? rel(s.last_success_at) : '—'}</td><td class="num">{s.records_last_sync ?? '—'}</td></tr>)}</tbody>
              </table>
            ) : null}
            {canManage && sh.configured ? (
              <div class="row" style="margin-top:10px">
                <form method="post" action="/connections/shopify/test" class="inline"><button class="btn">Test connection</button></form>
                <form method="post" action="/connections/shopify/sync" class="inline"><button class="btn primary">Sync now</button></form>
                <form method="post" action="/connections/shopify/sync?full=1" class="inline"><button class="btn ghost" title="Re-import everything from the start date">Full re-import</button></form>
              </div>
            ) : null}
            <details open={!sh.configured} style="margin-top:12px">
              <summary>How to connect Shopify</summary>
              <ol class="small" style="padding-left:18px">
                <li>In Shopify admin: <strong>Settings → Apps → Develop apps</strong> (opens the Dev Dashboard). Create an app named “SpeedyDrone HQ”.</li>
                <li>On the app version, choose these Admin API scopes (read-only): <span class="mono">{SHOPIFY_SCOPES.join(', ')}</span>. <span class="muted">read_all_orders is only needed for orders older than 60 days.</span></li>
                <li>Release the version and <strong>install the app on your store</strong>.</li>
                <li>In the app's <strong>Settings</strong>, copy the Client ID and Client secret into <span class="mono">.env</span>:
                  <pre class="mono" style="white-space:pre-wrap;background:var(--panel-2);padding:8px;border-radius:6px">{`SHOPIFY_STORE=${sh.store ?? 'your-store.myshopify.com'}\nSHOPIFY_CLIENT_ID=...\nSHOPIFY_CLIENT_SECRET=...`}</pre>
                  If you still have a legacy custom app, its <span class="mono">shpat_…</span> token works too: <span class="mono">SHOPIFY_ADMIN_TOKEN=…</span>
                </li>
                <li>Restart HQ (<span class="mono">npm run dev</span>) — it switches to live mode and starts the first import. Or run <span class="mono">npm run sync</span>.</li>
              </ol>
            </details>
          </Card>

          <Card title="Gmail — sales inbox" sub="Imports sales threads every 10 minutes (customer's words, who wrote last) and sends replies from HQ in the same Gmail thread — only when sending is switched on."
            actions={gm.connected ? <Badge tone="ok">Connected</Badge> : gm.appConfigured ? <Badge tone="warn">Ready to connect</Badge> : <Badge tone="warn">Not configured</Badge>}>
            <table class="table compact">
              <tbody>
                <tr><td>Mailbox</td><td>{gm.account ? <span class="mono">{gm.account}</span> : <span class="muted">Not connected</span>}</td></tr>
                <tr><td>Which mail is sales mail</td><td>{gm.query ? <span class="mono small">{gm.query}</span> : <span style="color:var(--bad)">Not set — HQ won't import anything until you say (protects personal mail)</span>}</td></tr>
                <tr><td>Google OAuth app</td><td>Client ID <Src k="GOOGLE_CLIENT_ID" /> · Secret <Src k="GOOGLE_CLIENT_SECRET" /></td></tr>
                <tr><td>Sending</td><td>{transport() === 'gmail' ? <Badge tone="bad">Real emails via Gmail</Badge> : <Badge tone="muted">Dry run</Badge>} <span class="muted small">{transportLabel()}</span></td></tr>
                {gmailSource ? <tr><td>Last good sync</td><td>{gmailSource.last_success_at ? rel(gmailSource.last_success_at) : 'never'}{gmailSource.last_error ? <span class="sub" style="color:var(--bad)">{gmailSource.last_error}</span> : null}</td></tr> : null}
              </tbody>
            </table>
            {canManage ? (
              <div class="stack" style="margin-top:10px">
                <form method="post" action="/connections/gmail/settings" class="stack-form">
                  <label class="field">Sales addresses <span class="hint">comma-separated — mail to/from these is imported; replies are sent from the first</span>
                    <input type="text" name="addresses" value={setting('GMAIL_SALES_ADDRESSES') ?? ''} placeholder="sales@speedydrone.ca" disabled={settingSource('GMAIL_SALES_ADDRESSES') === 'env'} />
                  </label>
                  <div><button class="btn small" disabled={settingSource('GMAIL_SALES_ADDRESSES') === 'env'}>Save</button>{settingSource('GMAIL_SALES_ADDRESSES') === 'env' ? <span class="muted small"> Set in .env</span> : null}</div>
                </form>
                <div class="row">
                  {gm.appConfigured ? <a class="btn primary" href="/connections/gmail/start">{gm.connected ? 'Reconnect with Google' : 'Connect with Google'}</a> : null}
                  {gm.connected ? <form method="post" action="/connections/gmail/test" class="inline"><button class="btn">Test</button></form> : null}
                  {gm.connected ? <form method="post" action="/connections/gmail/sync" class="inline"><button class="btn">Sync now</button></form> : null}
                  {gm.connected && settingSource('GMAIL_REFRESH_TOKEN') === 'saved' ? <form method="post" action="/connections/gmail/disconnect" class="inline" onsubmit="return confirm('Disconnect Gmail? Imported conversations stay in HQ.')"><button class="btn danger">Disconnect</button></form> : null}
                </div>
              </div>
            ) : null}
            <details open={!gm.connected} style="margin-top:12px">
              <summary>How to connect the sales mailbox</summary>
              <ol class="small" style="padding-left:18px">
                <li>In Google Cloud Console, create (or pick) a project and <strong>enable the Gmail API</strong>.</li>
                <li>Set up the OAuth consent screen. If sales@ is on Google Workspace, choose <strong>Internal</strong> (no Google review needed).</li>
                <li>Create an <strong>OAuth client ID → Web application</strong> with this authorized redirect URI: <span class="mono">{redirectUri()}</span></li>
                <li>Put the client in <span class="mono">.env</span>, plus which mail is sales mail:
                  <pre class="mono" style="white-space:pre-wrap;background:var(--panel-2);padding:8px;border-radius:6px">{`GOOGLE_CLIENT_ID=...apps.googleusercontent.com\nGOOGLE_CLIENT_SECRET=...\nGMAIL_SALES_ADDRESSES=sales@speedydrone.ca\nHQ_BASE_URL=${gmailConfig().baseUrl}`}</pre>
                </li>
                <li>Restart HQ, click <strong>Connect with Google</strong> and sign in <strong>as the sales mailbox</strong> (not a personal account). HQ asks only for: <span class="mono">{SCOPES.map((s) => s.split('/').pop()).join(', ')}</span>.</li>
                <li>Check a few imported conversations, then switch on real sending with <span class="mono">HQ_MAIL_TRANSPORT=gmail</span>. Until then every email is a dry run.</li>
              </ol>
            </details>
          </Card>
        </div>

        <Card title="Recent syncs" class="flush">
          {runs.length ? (
            <table class="table compact">
              <thead><tr><th>When</th><th>Feed</th><th>Result</th><th class="num">Records</th></tr></thead>
              <tbody>{runs.map((r) => <tr><td class="nowrap">{fmtDateTime(r.started_at)}</td><td class="mono small">{r.source}</td><td><Status s={r.status === 'ok' ? 'approved' : r.status === 'running' ? 'queued' : 'error'} label={r.status} />{r.detail ? <span class="sub">{r.detail}</span> : null}</td><td class="num">{r.records ?? '—'}</td></tr>)}</tbody>
            </table>
          ) : <Empty>No syncs yet.</Empty>}
        </Card>
      </Layout>,
    );
  });

  const guard = (c: any) => {
    if (!allowed(c, 'connections', 'manage')) throw new Error('Only owners and managers can change connections.');
  };

  app.post('/connections/shopify/test', (c) => act(c, async () => { guard(c); return testShopify(); }, '/connections'));
  app.post('/connections/shopify/sync', (c) => act(c, async () => {
    guard(c);
    const [r] = await syncAll({ only: 'shopify', full: c.req.query('full') === '1' });
    if (!r) throw new Error('Shopify is not configured.');
    if (!r.ok) throw new Error(`Shopify sync failed: ${r.detail}`);
    await runEngines({ actorId: c.get('user').id });
    return `Shopify synced: ${r.detail}.`;
  }, '/connections'));

  app.post('/connections/gmail/settings', async (c) => {
    const f = await formData(c);
    return act(c, () => {
      guard(c);
      const addrs = (f.addresses ?? '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
      if (addrs.some((a) => !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(a))) throw new Error('That doesn’t look like an email address.');
      saveSetting('GMAIL_SALES_ADDRESSES', addrs.length ? addrs.join(',') : null);
      return addrs.length ? `Sales mail = mail to or from ${addrs.join(', ')}.` : 'Sales addresses cleared — Gmail import paused.';
    }, '/connections');
  });

  app.get('/connections/gmail/start', (c) => {
    if (!allowed(c, 'connections', 'manage')) return c.redirect('/connections');
    try {
      return c.redirect(authUrl());
    } catch (e: any) {
      setFlash(c, 'error', e.message);
      return c.redirect('/connections');
    }
  });

  app.get('/connections/gmail/callback', async (c) => {
    if (!allowed(c, 'connections', 'manage')) return c.redirect('/connections');
    const err = c.req.query('error');
    try {
      if (err) throw new Error(`Google sign-in was cancelled (${err}).`);
      const account = await handleCallback(c.req.query('code') ?? '', c.req.query('state') ?? '');
      setFlash(c, 'ok', `Gmail connected: ${account}. ${gmailConfig().query ? 'Click Sync now to import sales threads.' : 'Next: tell HQ which addresses are sales mail.'}`);
    } catch (e: any) {
      setFlash(c, 'error', e.message);
    }
    return c.redirect('/connections');
  });

  app.post('/connections/gmail/disconnect', (c) => act(c, () => { guard(c); disconnectGmail(); return 'Gmail disconnected. Imported conversations stay in HQ.'; }, '/connections'));
  app.post('/connections/gmail/test', (c) => act(c, async () => { guard(c); return testGmail(); }, '/connections'));
  app.post('/connections/gmail/sync', (c) => act(c, async () => {
    guard(c);
    const [r] = await syncAll({ only: 'gmail' });
    if (!r) throw new Error('Gmail is not connected.');
    if (!r.ok) throw new Error(r.detail);
    await runEngines({ actorId: c.get('user').id });
    return `Gmail synced: ${r.detail}.`;
  }, '/connections'));
}
