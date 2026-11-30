// Time helpers. Timestamps are stored as UTC ISO strings and shown in the business time zone.
export const TZ = process.env.HQ_TZ ?? 'America/Toronto';

let frozen: Date | null = process.env.HQ_NOW ? new Date(process.env.HQ_NOW) : null;

/** Current time; can be frozen for tests/demos via HQ_NOW or setNow(). */
export function now(): Date {
  return frozen ? new Date(frozen) : new Date();
}
export function setNow(d: Date | string | null) {
  frozen = d ? new Date(d) : null;
}
export const nowIso = () => now().toISOString();

export const MIN = 60_000;
export const HOUR = 60 * MIN;
export const DAY = 24 * HOUR;

export const addMinutes = (d: Date | string, m: number) => new Date(new Date(d).getTime() + m * MIN);
export const addHours = (d: Date | string, h: number) => new Date(new Date(d).getTime() + h * HOUR);
export const addDays = (d: Date | string, n: number) => new Date(new Date(d).getTime() + n * DAY);

/** YYYY-MM-DD of a moment in the business time zone. */
export function localDate(d: Date | string = now()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(d));
}

/** Local hour (0–23) of a moment in the business time zone. */
export function localHour(d: Date | string = now()): number {
  return Number(new Intl.DateTimeFormat('en-US', { timeZone: TZ, hour: 'numeric', hour12: false }).format(new Date(d))) % 24;
}

/** Local weekday 0=Sun … 6=Sat. */
export function localWeekday(d: Date | string = now()): number {
  const w = new Intl.DateTimeFormat('en-US', { timeZone: TZ, weekday: 'short' }).format(new Date(d));
  return ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(w);
}

/** Offset (ms) of TZ from UTC at a given moment. */
function tzOffset(d: Date): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: TZ, hour12: false, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(d);
  const v = (t: string) => Number(parts.find((p) => p.type === t)?.value);
  const asUtc = Date.UTC(v('year'), v('month') - 1, v('day'), v('hour') % 24, v('minute'), v('second'));
  return asUtc - Math.floor(d.getTime() / 1000) * 1000;
}

/** UTC instant for a local wall-clock time in TZ (date = YYYY-MM-DD). */
export function atLocal(date: string, hour = 0, minute = 0): Date {
  const [y, m, dd] = date.split('-').map(Number);
  const guess = new Date(Date.UTC(y, m - 1, dd, hour, minute));
  const first = new Date(guess.getTime() - tzOffset(guess));
  // second pass handles DST boundaries
  return new Date(guess.getTime() - tzOffset(first));
}

export const startOfLocalDay = (d: Date | string = now()) => atLocal(localDate(d));
/** Same local wall-clock day shifted by n days, at a given hour. */
export const localDayAt = (n: number, hour = 9, minute = 0, from: Date | string = now()) =>
  atLocal(localDate(addDays(atLocal(localDate(from), 12), n)), hour, minute);

/** Whole local calendar days from a to b (b - a). */
export function dayDiff(a: Date | string, b: Date | string): number {
  const da = atLocal(localDate(a), 12).getTime();
  const dbb = atLocal(localDate(b), 12).getTime();
  return Math.round((dbb - da) / DAY);
}

export function fmtDate(d?: string | Date | null, opts: Intl.DateTimeFormatOptions = { month: 'short', day: 'numeric' }): string {
  if (!d) return '—';
  const date = new Date(d);
  const sameYear = localDate(date).slice(0, 4) === localDate().slice(0, 4);
  return new Intl.DateTimeFormat('en-CA', { timeZone: TZ, ...opts, ...(sameYear ? {} : { year: 'numeric' }) }).format(date);
}
export function fmtDateTime(d?: string | Date | null): string {
  if (!d) return '—';
  return new Intl.DateTimeFormat('en-CA', { timeZone: TZ, month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(new Date(d));
}
export function fmtWeekday(d: string | Date): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: TZ, weekday: 'short', month: 'short', day: 'numeric' }).format(new Date(d));
}
/** Long form used inside customer-facing text, e.g. "December 8". */
export function fmtLong(d: string | Date): string {
  return new Intl.DateTimeFormat('en-US', { timeZone: TZ, month: 'long', day: 'numeric' }).format(new Date(d));
}
/** For <input type="date"> values. */
export const inputDate = (d?: string | null) => (d ? localDate(d) : '');

/** Human relative time: "3h ago", "in 2d". */
export function rel(d?: string | Date | null): string {
  if (!d) return '—';
  const ms = new Date(d).getTime() - now().getTime();
  const abs = Math.abs(ms);
  if (abs < MIN) return 'just now';
  const s = abs < HOUR ? `${Math.round(abs / MIN)}m` : abs < DAY ? `${Math.round(abs / HOUR)}h` : `${Math.round(abs / DAY)}d`;
  return ms < 0 ? `${s} ago` : `in ${s}`;
}

export type Tone = 'bad' | 'warn' | 'ok' | 'muted' | 'info';

/** Due label relative to the local calendar day. */
export function dueLabel(d?: string | null): { text: string; tone: Tone } {
  if (!d) return { text: 'No date', tone: 'muted' };
  const diff = dayDiff(now(), d);
  if (diff < 0) return { text: `Overdue ${-diff}d`, tone: 'bad' };
  if (diff === 0) return new Date(d) < now() ? { text: 'Due today', tone: 'bad' } : { text: 'Today', tone: 'warn' };
  if (diff === 1) return { text: 'Tomorrow', tone: 'warn' };
  return { text: `In ${diff}d`, tone: 'ok' };
}
