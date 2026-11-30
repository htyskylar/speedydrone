// Rule-based reading of a customer's latest message: is it a question, a "wait until <date>",
// a "we bought it", a "no thanks", or a "stop emailing me"? Claude (if configured) can replace
// this; the rules are the always-available fallback and the test baseline.
import { addDays, atLocal, localDate, localWeekday, TZ } from '../lib/time.ts';

export type ReplyIntent = 'stop_contact' | 'declined' | 'ordered' | 'deferral' | 'deferral_undated' | 'question' | 'other';

export interface ReplyReading {
  intent: ReplyIntent;
  /** When the customer said they'd be ready (local date, YYYY-MM-DD) */
  date: string | null;
  /** The words that gave the date away */
  dateText: string | null;
  /** Suggested moment to resume contact (ISO) */
  resumeAt: string | null;
  signals: string[];
  hasQuestion: boolean;
}

const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
const MON_RE = '(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];

function monthIndex(s: string) {
  const k = s.toLowerCase().slice(0, 3);
  return MONTHS.findIndex((m) => m.startsWith(k));
}

function ymd(y: number, m: number, d: number) {
  return `${y}-${String(m + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

/** Find the most relevant future date mentioned in text, relative to `ref` (when the message was sent). */
export function extractDate(text: string, ref: Date): { date: string; text: string; kind: 'until' | 'on' | 'after' } | null {
  const t = text.toLowerCase().replace(/[’']/g, "'");
  const refLocal = localDate(ref);
  const [ry, rm] = refLocal.split('-').map(Number);
  const kindOf = (prefix: string): 'until' | 'on' | 'after' => (/until|till|til|back/.test(prefix) ? 'until' : /after|once/.test(prefix) ? 'after' : 'on');
  const candidates: Array<{ date: string; text: string; kind: 'until' | 'on' | 'after'; idx: number }> = [];

  // "December 8", "Dec. 8th", "8 December"
  const md = new RegExp(`(until|till|back on|back|on|after|by|before|around)?\\s*${MON_RE}\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?`, 'g');
  for (const m of t.matchAll(md)) {
    const mi = monthIndex(m[2]);
    const d = Number(m[3]);
    if (mi < 0 || d < 1 || d > 31) continue;
    let y = ry;
    if (mi + 1 < rm - 1) y = ry + 1; // e.g. "January 5" said in November
    candidates.push({ date: ymd(y, mi, d), text: m[0].trim(), kind: kindOf(m[1] ?? ''), idx: m.index ?? 0 });
  }
  const dm = new RegExp(`(until|till|back on|on|after|by)?\\s*(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?${MON_RE}`, 'g');
  for (const m of t.matchAll(dm)) {
    const mi = monthIndex(m[3]);
    const d = Number(m[2]);
    if (mi < 0 || d < 1 || d > 31) continue;
    let y = ry;
    if (mi + 1 < rm - 1) y = ry + 1;
    candidates.push({ date: ymd(y, mi, d), text: m[0].trim(), kind: kindOf(m[1] ?? ''), idx: m.index ?? 0 });
  }
  // relative phrases
  const rels: Array<[RegExp, (r: Date) => string, 'until' | 'on' | 'after']> = [
    [/\bnext week\b/, (r) => nextWeekday(r, 1, true), 'on'],
    [/\bin (two|2) weeks\b/, (r) => localDate(addDays(r, 14)), 'on'],
    [/\bin (three|3) weeks\b/, (r) => localDate(addDays(r, 21)), 'on'],
    [/\bnext month\b/, (r) => { const [y, m] = localDate(r).split('-').map(Number); return m === 12 ? ymd(y + 1, 0, 1) : ymd(y, m, 1); }, 'on'],
    [/\b(after the holidays|in the new year|early january|first week of january)\b/, (r) => { const [y] = localDate(r).split('-').map(Number); return ymd(y + 1, 0, 5); }, 'after'],
    [/\b(end of (the )?month)\b/, (r) => { const [y, m] = localDate(r).split('-').map(Number); return localDate(addDays(atLocal(m === 12 ? ymd(y + 1, 0, 1) : ymd(y, m, 1), 12), -1)); }, 'on'],
    [/\btomorrow\b/, (r) => localDate(addDays(r, 1)), 'on'],
  ];
  for (const [re, fn, kind] of rels) {
    const m = t.match(re);
    if (m) candidates.push({ date: fn(ref), text: m[0], kind, idx: m.index ?? 0 });
  }
  // weekday names ("on Monday", "until Thursday")
  const wd = /(until|till|on|after|by)\s+(sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b/g;
  for (const m of t.matchAll(wd)) {
    candidates.push({ date: nextWeekday(ref, WEEKDAYS.indexOf(m[2]), false), text: m[0], kind: kindOf(m[1]), idx: m.index ?? 0 });
  }
  const future = candidates.filter((c) => c.date >= refLocal);
  if (!future.length) return null;
  // prefer explicit "until/back/after" phrases, then the first mention
  future.sort((a, b) => (a.kind === 'on' ? 1 : 0) - (b.kind === 'on' ? 1 : 0) || a.idx - b.idx);
  const best = future[0];
  // report the customer's own wording (lowercasing keeps offsets for these characters)
  const pos = t.indexOf(best.text, best.idx);
  const original = pos >= 0 ? text.slice(pos, pos + best.text.length) : best.text;
  return { date: best.date, text: original, kind: best.kind };
}

function nextWeekday(ref: Date, weekday: number, nextWeek: boolean): string {
  const cur = localWeekday(ref);
  let delta = (weekday - cur + 7) % 7;
  if (delta === 0) delta = 7;
  if (nextWeek && delta < 7 - cur + 1) delta += 0; // "next week" → coming Monday
  return localDate(addDays(ref, delta));
}

const STOP = [/\b(stop|don't|do not|please don't) (email|e-mail|contact|message)/i, /\bunsubscribe\b/i, /\bremove me\b/i, /\bno more emails\b/i];
const DECLINED = [/\b(no longer|not) interested\b/i, /\bwent with (another|someone else|a different)/i, /\bbought (it )?elsewhere\b/i, /\bdecided (not to|against)\b/i, /\bnot (going|moving) (ahead|forward)\b/i, /\bwe'?ll pass\b/i];
const ORDERED = [/\b(i|we) (just |have |'ve )?(placed|put in) (an|the) order\b/i, /\b(i|we)('ve| have| just| went ahead and) ordered\b/i, /\bmy order (number|#)\s*\w+/i];
const DEFER = [
  /\bon (vacation|holiday|leave)\b/i, /\bout of (the )?office\b/i, /\baway until\b/i, /\bback (on|in|after)\b/i, /\b(he|she|they)'?s back\b/i, /\bonce (he|she|they)'?s? (is |are )?back\b/i,
  /\bhold off\b/i, /\bwait (until|till)\b/i, /\bdecide (once|after|when)\b/i, /\bmake a decision once\b/i, /\b(budget|council|board) (approval|meeting|decision)\b/i,
  /\bget back to you\b/i, /\bthink about it\b/i, /\bcheck (the )?dates\b/i, /\bnot (right )?now\b/i, /\bafter the holidays\b/i, /\bnext (month|week|season|year)\b/i,
];

/** Read one customer message. `sentAt` anchors relative dates ("next week"). */
export function readReply(body: string, sentAt: string | Date): ReplyReading {
  const ref = new Date(sentAt);
  const signals: string[] = [];
  const hasQuestion = /\?/.test(body) || /\b(can you|could you|would you|do you|is it|are you|what|when|how much)\b/i.test(body.split(/\n\s*\n/)[0] ?? body);
  const hit = (res: RegExp[], label: string) => {
    const m = res.map((r) => body.match(r)).find(Boolean);
    if (m) signals.push(`${label}: “${m[0]}”`);
    return !!m;
  };
  const base = { date: null, dateText: null, resumeAt: null, signals, hasQuestion } as ReplyReading;
  if (hit(STOP, 'asked to stop')) return { ...base, intent: 'stop_contact' };
  if (hit(DECLINED, 'declined')) return { ...base, intent: 'declined' };
  if (hit(ORDERED, 'says they ordered')) return { ...base, intent: 'ordered' };
  const deferred = hit(DEFER, 'deferral');
  const d = extractDate(body, ref);
  if (d) signals.push(`date: “${d.text}” → ${d.date}`);
  if (deferred && d && !hasQuestion) {
    // "until/back on X" → they're back on X; give them a working day → remind the day after at 9:00
    const remindDay = d.kind === 'on' ? d.date : localDate(addDays(atLocal(d.date, 12), 1));
    return { ...base, intent: 'deferral', date: d.date, dateText: d.text, resumeAt: atLocal(remindDay, 9).toISOString() };
  }
  if (hasQuestion) return { ...base, intent: 'question', date: d?.date ?? null, dateText: d?.text ?? null, resumeAt: d ? atLocal(d.date, 9).toISOString() : null };
  if (deferred) return { ...base, intent: 'deferral_undated' };
  return { ...base, intent: 'other', date: d?.date ?? null, dateText: d?.text ?? null };
}

export const INTENT_LABEL: Record<ReplyIntent, string> = {
  stop_contact: 'Asked us to stop',
  declined: 'Declined',
  ordered: 'Says they ordered',
  deferral: 'Wait until a date',
  deferral_undated: 'Will get back to us',
  question: 'Asked a question',
  other: 'Other reply',
};

export { TZ };
