// Gmail: connect a mailbox with Google sign-in (OAuth, offline access), import sales threads as
// conversations, and send replies through the same thread. Only mail matching GMAIL_QUERY (or the
// configured sales addresses) is imported — personal mail never enters HQ.
import { randomBytes } from 'node:crypto';
import { all, get, insert, update, run, tx, meta, setMeta } from '../db/db.ts';
import { addDays, now, nowIso } from '../lib/time.ts';
import { logActivity } from '../lib/activity.ts';
import { gmailConfig, saveSetting, setting } from './settings.ts';
import { ensureSource, recordRun } from './runs.ts';
import { TOPICS } from '../ai/content.ts';

type Fetch = typeof fetch;
let fetchImpl: Fetch = (input, init) => fetch(input, init);
export function setGmailFetch(f: Fetch | null) {
  fetchImpl = f ?? ((input, init) => fetch(input, init));
  cached = null;
}

export const SCOPES = ['https://www.googleapis.com/auth/gmail.readonly', 'https://www.googleapis.com/auth/gmail.send'];
const API = 'https://gmail.googleapis.com/gmail/v1/users/me';
let cached: { token: string; expiresAt: number } | null = null;

// ───────── OAuth
export function redirectUri() {
  return `${gmailConfig().baseUrl}/connections/gmail/callback`;
}
export function authUrl(): string {
  const c = gmailConfig();
  if (!c.appConfigured) throw new Error('Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET first (see the setup steps).');
  const state = randomBytes(16).toString('hex');
  saveSetting('GMAIL_OAUTH_STATE', state);
  const q = new URLSearchParams({ client_id: c.clientId!, redirect_uri: redirectUri(), response_type: 'code', scope: SCOPES.join(' '), access_type: 'offline', prompt: 'consent', include_granted_scopes: 'true', state });
  return `https://accounts.google.com/o/oauth2/v2/auth?${q}`;
}

export async function handleCallback(code: string, state: string): Promise<string> {
  if (!state || state !== setting('GMAIL_OAUTH_STATE')) throw new Error('Sign-in session expired or was tampered with — try Connect again.');
  const c = gmailConfig();
  const res = await fetchImpl('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ code, client_id: c.clientId!, client_secret: c.clientSecret!, redirect_uri: redirectUri(), grant_type: 'authorization_code' }),
  });
  const j = (await res.json()) as { access_token?: string; refresh_token?: string; expires_in?: number; error?: string; error_description?: string };
  if (!res.ok || !j.refresh_token) throw new Error(`Google did not return offline access (${j.error ?? res.status}${j.error_description ? `: ${j.error_description}` : ''}). Remove HQ from your Google account's third-party access and connect again.`);
  saveSetting('GMAIL_REFRESH_TOKEN', j.refresh_token);
  saveSetting('GMAIL_OAUTH_STATE', null);
  cached = { token: j.access_token!, expiresAt: Date.now() + (j.expires_in ?? 3600) * 1000 };
  const profile = await gmailApi<{ emailAddress: string }>('/profile');
  saveSetting('GMAIL_ACCOUNT', profile.emailAddress);
  ensureGmailSource();
  return profile.emailAddress;
}

export function disconnectGmail() {
  saveSetting('GMAIL_REFRESH_TOKEN', null);
  saveSetting('GMAIL_ACCOUNT', null);
  cached = null;
}

async function accessToken(): Promise<string> {
  if (cached && cached.expiresAt > Date.now() + 60_000) return cached.token;
  const c = gmailConfig();
  if (!c.connected) throw new Error('Gmail is not connected.');
  const res = await fetchImpl('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: c.clientId!, client_secret: c.clientSecret!, refresh_token: c.refreshToken!, grant_type: 'refresh_token' }),
  });
  const j = (await res.json()) as { access_token?: string; expires_in?: number; error?: string };
  if (!res.ok || !j.access_token) throw new Error(`Gmail access was refused (${j.error ?? res.status}) — reconnect Gmail on the Connections page.`);
  cached = { token: j.access_token, expiresAt: Date.now() + (j.expires_in ?? 3600) * 1000 };
  return j.access_token;
}

export async function gmailApi<T = any>(path: string, init: RequestInit = {}): Promise<T> {
  for (let attempt = 0; attempt < 4; attempt++) {
    const res = await fetchImpl(`${API}${path}`, { ...init, headers: { ...(init.headers ?? {}), Authorization: `Bearer ${await accessToken()}` } });
    if (res.status === 429 || res.status >= 500) { await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt)); continue; }
    if (!res.ok) throw new Error(`Gmail API ${res.status}: ${(await res.text()).slice(0, 200)}`);
    return (await res.json()) as T;
  }
  throw new Error('Gmail API kept failing after retries.');
}

// ───────── parsing
interface Part { mimeType?: string; filename?: string; body?: { data?: string; size?: number }; parts?: Part[]; headers?: Array<{ name: string; value: string }> }
export interface GmailMessage { id: string; threadId: string; labelIds?: string[]; internalDate: string; payload: Part & { headers: Array<{ name: string; value: string }> } }

const b64 = (s: string) => Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
export const header = (m: GmailMessage, name: string) => m.payload.headers.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value ?? '';

export function parseAddress(v: string): { name: string | null; email: string } | null {
  const m = v.match(/^\s*"?([^"<]*?)"?\s*<([^>]+)>\s*$/) ?? v.match(/^\s*()([^\s<>]+@[^\s<>]+)\s*$/);
  if (!m) return null;
  return { name: m[1]?.trim() || null, email: m[2].trim().toLowerCase() };
}
export const parseAddressList = (v: string) => v.split(/,(?=(?:[^"]*"[^"]*")*[^"]*$)/).map(parseAddress).filter(Boolean) as Array<{ name: string | null; email: string }>;

function findPart(p: Part, mime: string): Part | null {
  if (p.mimeType === mime && p.body?.data && !p.filename) return p;
  for (const c of p.parts ?? []) { const f = findPart(c, mime); if (f) return f; }
  return null;
}

/** Plain-text body without the quoted history underneath a reply. */
export function bodyText(m: GmailMessage): string {
  const plain = findPart(m.payload, 'text/plain');
  let text = plain?.body?.data ? b64(plain.body.data) : '';
  if (!text) {
    const html = findPart(m.payload, 'text/html');
    text = html?.body?.data ? b64(html.body.data).replace(/<br\s*\/?>/gi, '\n').replace(/<\/p>/gi, '\n\n').replace(/<style[\s\S]*?<\/style>/gi, '').replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#39;/g, "'").replace(/&quot;/g, '"') : '';
  }
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (/^On .{5,200}wrote:\s*$/.test(l) || (/^On .{5,200}$/.test(l) && /wrote:\s*$/.test(lines[i + 1] ?? '')) || /^-{2,}\s*Original Message/i.test(l) || /^_{5,}$/.test(l) || (/^From: /.test(l) && /^(Sent|Date): /.test(lines[i + 1] ?? ''))) break;
    if (/^>/.test(l)) continue;
    out.push(l);
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

// ───────── import
export function ensureGmailSource() {
  const c = gmailConfig();
  ensureSource('gmail_sales', { name: `Gmail — ${c.account ?? 'sales inbox'}`, system: 'Google Workspace / Gmail', feeds: 'Sales Inbox & Quotes, Follow-up Autopilot', expected_every_minutes: 5 });
}

const ours = (email: string) => {
  const c = gmailConfig();
  return [...c.salesAddresses, (c.account ?? '').toLowerCase()].filter(Boolean).includes(email.toLowerCase());
};
const ignored = (email: string) => gmailConfig().ignoreSenders.some((s) => email.includes(s));

function topicFor(text: string): string | null {
  return TOPICS.find((t) => t.msg.test(text))?.key ?? null;
}

/** Import one thread. Returns the number of new messages. */
export function importThread(thread: { id: string; messages: GmailMessage[] }): number {
  const msgs = [...thread.messages].sort((a, b) => Number(a.internalDate) - Number(b.internalDate));
  if (!msgs.length) return 0;
  // who is the customer? the first outside address in the thread
  let counterpart: { name: string | null; email: string } | null = null;
  for (const m of msgs) {
    const from = parseAddress(header(m, 'From'));
    if (from && !ours(from.email)) { counterpart = from; break; }
    const to = parseAddressList(header(m, 'To')).find((a) => !ours(a.email));
    if (to) { counterpart = to; break; }
  }
  if (!counterpart || ignored(counterpart.email)) return 0;

  return tx(() => {
    let conv = get<any>(`SELECT * FROM conversations WHERE gmail_thread_id = ?`, thread.id);
    let customerId = conv?.customer_id as number | undefined;
    if (!customerId) {
      customerId = get<{ id: number }>(`SELECT id FROM customers WHERE lower(email) = ?`, counterpart!.email)?.id;
      if (!customerId) {
        customerId = insert('customers', { name: counterpart!.name || counterpart!.email.split('@')[0], email: counterpart!.email, source: 'Email', segment: 'consumer', email_consent: 'unknown', consent_source: 'Email inquiry (implied consent, 6 months)', created_at: new Date(Number(msgs[0].internalDate)).toISOString() });
      }
    }
    let added = 0;
    for (const m of msgs) {
      if (get(`SELECT 1 FROM messages WHERE external_id = ?`, m.id)) continue;
      if (m.labelIds?.includes('DRAFT')) continue;
      const from = parseAddress(header(m, 'From'));
      const direction = from && ours(from.email) ? 'out' : 'in';
      const sentAt = new Date(Number(m.internalDate)).toISOString();
      const subject = header(m, 'Subject');
      const body = bodyText(m);
      if (!conv) {
        const id = insert('conversations', {
          customer_id: customerId, subject: subject.replace(/^((re|fwd?|fw)\s*:\s*)+/i, '') || '(no subject)', channel: 'email', mailbox: gmailConfig().salesAddresses[0] ?? gmailConfig().account ?? 'gmail',
          status: 'open', waiting_on: direction === 'in' ? 'us' : 'customer', topic: topicFor(`${subject}\n${body}`), created_at: sentAt, gmail_thread_id: thread.id,
        });
        conv = get<any>(`SELECT * FROM conversations WHERE id = ?`, id);
        logActivity({ entityType: 'conversation', entityId: id, action: 'created', detail: `Email: ${conv.subject}`, customerId, at: sentAt });
      }
      insert('messages', {
        conversation_id: conv.id, direction, from_addr: from?.email ?? null, to_addr: parseAddressList(header(m, 'To')).map((a) => a.email).join(', '), subject, body: body || '(no text content)',
        sent_at: sentAt, status: 'sent', external_id: m.id, rfc822_id: header(m, 'Message-ID') || null,
      });
      added++;
      if (direction === 'in') run(`UPDATE conversations SET last_inbound_at = MAX(COALESCE(last_inbound_at, ''), ?) WHERE id = ?`, sentAt, conv.id);
      else run(`UPDATE conversations SET last_outbound_at = MAX(COALESCE(last_outbound_at, ''), ?) WHERE id = ?`, sentAt, conv.id);
    }
    if (added && conv) {
      const c2 = get<any>(`SELECT * FROM conversations WHERE id = ?`, conv.id);
      const lastIn = c2.last_inbound_at ?? '';
      const lastOut = c2.last_outbound_at ?? '';
      if (lastIn > lastOut) {
        // a new customer message re-opens the conversation and puts the turn on us
        update('conversations', conv.id, { waiting_on: 'us', status: 'open', closed_reason: c2.status === 'closed' ? null : c2.closed_reason });
        if (c2.status === 'closed') logActivity({ entityType: 'conversation', entityId: conv.id, action: 'reopened', detail: 'Customer wrote again', customerId });
      } else if (c2.waiting_on === 'us') update('conversations', conv.id, { waiting_on: 'customer' });
    }
    return added;
  });
}

export async function syncGmail(opts: { full?: boolean } = {}) {
  const c = gmailConfig();
  if (!c.connected) throw new Error('Gmail is not connected.');
  if (!c.query) throw new Error('Tell HQ which mail is sales mail first: set GMAIL_SALES_ADDRESSES (e.g. sales@speedydrone.ca) or GMAIL_QUERY. HQ will not import a whole personal mailbox.');
  ensureGmailSource();
  return recordRun(['gmail_sales'], async () => {
    const last = opts.full ? null : meta('sync:gmail_last');
    const since = last ? addDays(last, -1 / 24) : addDays(now(), -c.syncDays);
    const q = `(${c.query}) after:${Math.floor(since.getTime() / 1000)}`;
    const threadIds = new Set<string>();
    let pageToken: string | undefined;
    do {
      const page = await gmailApi<{ messages?: Array<{ id: string; threadId: string }>; nextPageToken?: string }>(`/messages?${new URLSearchParams({ q, maxResults: '200', ...(pageToken ? { pageToken } : {}) })}`);
      for (const m of page.messages ?? []) threadIds.add(m.threadId);
      pageToken = page.nextPageToken;
    } while (pageToken && threadIds.size < 2000);
    let added = 0;
    for (const id of threadIds) {
      const thread = await gmailApi<{ id: string; messages: GmailMessage[] }>(`/threads/${id}?format=full`);
      added += importThread(thread);
    }
    setMeta('sync:gmail_last', nowIso());
    return { records: added, detail: `${threadIds.size} threads checked`, lastRecordAt: added ? nowIso() : null };
  });
}

// ───────── sending
function encodeHeader(v: string) {
  return /^[\x20-\x7e]*$/.test(v) ? v : `=?UTF-8?B?${Buffer.from(v, 'utf8').toString('base64')}?=`;
}

export function buildRaw(o: { from: string; to: string; subject: string; body: string; inReplyTo?: string | null }): string {
  const lines = [
    `From: ${o.from}`, `To: ${o.to}`, `Subject: ${encodeHeader(o.subject)}`, 'MIME-Version: 1.0', 'Content-Type: text/plain; charset="UTF-8"', 'Content-Transfer-Encoding: 8bit',
    ...(o.inReplyTo ? [`In-Reply-To: ${o.inReplyTo}`, `References: ${o.inReplyTo}`] : []),
    '', o.body,
  ];
  return Buffer.from(lines.join('\r\n'), 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Send through Gmail in the conversation's thread. Returns Gmail ids. */
export async function sendViaGmail(o: { conversationId: number | null; to: string; subject: string; body: string }): Promise<{ id: string; threadId: string }> {
  const c = gmailConfig();
  const from = c.salesAddresses[0] ?? c.account;
  if (!from) throw new Error('No sending address — connect Gmail first.');
  const conv = o.conversationId ? get<any>(`SELECT gmail_thread_id FROM conversations WHERE id = ?`, o.conversationId) : null;
  const lastRef = o.conversationId ? get<{ rfc822_id: string }>(`SELECT rfc822_id FROM messages WHERE conversation_id = ? AND rfc822_id IS NOT NULL ORDER BY sent_at DESC LIMIT 1`, o.conversationId)?.rfc822_id : null;
  const raw = buildRaw({ from, to: o.to, subject: o.subject, body: o.body, inReplyTo: lastRef });
  return gmailApi<{ id: string; threadId: string }>('/messages/send', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ raw, ...(conv?.gmail_thread_id ? { threadId: conv.gmail_thread_id } : {}) }) });
}

export async function testGmail(): Promise<string> {
  const p = await gmailApi<{ emailAddress: string; messagesTotal: number }>('/profile');
  return `Connected to ${p.emailAddress}.`;
}

export { all };
