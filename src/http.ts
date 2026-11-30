// HTTP helpers shared by every page module.
import type { Context, Hono } from 'hono';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import type { User, Level } from './lib/auth.ts';
import { can } from './lib/auth.ts';

export type Env = { Variables: { user: User; flash: { kind: 'ok' | 'error'; text: string } | null } };
export type App = Hono<Env>;
export type Ctx = Context<Env>;

export function setFlash(c: Ctx, kind: 'ok' | 'error', text: string) {
  setCookie(c, 'hq_flash', encodeURIComponent(JSON.stringify({ kind, text })), { path: '/', httpOnly: true, sameSite: 'Lax', maxAge: 60 });
}
export function takeFlash(c: Ctx): { kind: 'ok' | 'error'; text: string } | null {
  const raw = getCookie(c, 'hq_flash');
  if (!raw) return null;
  deleteCookie(c, 'hq_flash', { path: '/' });
  try {
    return JSON.parse(decodeURIComponent(raw));
  } catch {
    return null;
  }
}

/** Parsed form body as plain strings. */
export async function formData(c: Ctx): Promise<Record<string, string>> {
  const body = await c.req.parseBody();
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(body)) out[k] = typeof v === 'string' ? v : '';
  return out;
}

export const num = (v?: string | null) => (v === undefined || v === null || v === '' ? null : Number(v));

/** Redirect to where the user came from (or a fallback). */
export function back(c: Ctx, fallback = '/') {
  const ref = c.req.header('referer');
  let to = fallback;
  if (ref) {
    try {
      const u = new URL(ref);
      to = u.pathname + u.search + u.hash;
    } catch { /* ignore */ }
  }
  return c.redirect(to, 303);
}

/** Run a mutation; show its message (or its error) on the next page. */
export async function act(c: Ctx, fn: () => string | void | Promise<string | void>, redirectTo?: string) {
  try {
    const msg = await fn();
    if (msg) setFlash(c, 'ok', msg);
  } catch (e: any) {
    setFlash(c, 'error', e?.message ?? 'Something went wrong');
  }
  return redirectTo ? c.redirect(redirectTo, 303) : back(c);
}

/** Permission check for a module; returns true if allowed. */
export function allowed(c: Ctx, module: string, level: Level = 'view') {
  return can(c.get('user'), module, level);
}

/** Local date input (YYYY-MM-DD) → ISO at 17:00 local, or null. */
export { atLocal } from './lib/time.ts';
