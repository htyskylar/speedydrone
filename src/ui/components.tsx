/** @jsxImportSource hono/jsx */
// Small shared building blocks so every module looks and behaves the same.
import type { Child, FC } from 'hono/jsx';
import { dueLabel, fmtDate, fmtDateTime, rel, type Tone } from '../lib/time.ts';
import { titleCase, initials } from '../lib/format.ts';
import { entityHref } from '../lib/activity.ts';
import type { User } from '../lib/auth.ts';

export const Badge: FC<{ tone?: Tone | 'neutral' | 'ai'; children?: Child; title?: string }> = ({ tone = 'neutral', children, title }) => (
  <span class={`badge ${tone}`} title={title}>{children}</span>
);

const STATUS_TONE: Record<string, Tone | 'neutral' | 'ai'> = {
  todo: 'neutral', in_progress: 'info', blocked: 'bad', in_review: 'warn', returned: 'bad', done: 'ok', cancelled: 'muted',
  open: 'info', closed: 'muted', sent: 'info', accepted: 'ok', expired: 'muted', declined: 'muted', draft: 'neutral',
  won: 'ok', lost: 'muted', new: 'info', qualified: 'info', quoted: 'warn', negotiating: 'warn',
  matched: 'ok', awaiting_feed: 'warn', missing: 'bad', requested: 'warn', verified: 'info', processed: 'ok', rejected: 'muted',
  ordered: 'info', partial: 'warn', received: 'ok', pending_review: 'warn', approved: 'ok', published: 'ok', needs_update: 'bad',
  proposed: 'warn', applied: 'ok', dismissed: 'muted', superseded: 'muted', queued: 'info', tasked: 'info', resolved: 'ok',
  fresh: 'ok', late: 'warn', stale: 'bad', error: 'bad', unfulfilled: 'warn', ready_for_pickup: 'info', shipped: 'info', delivered: 'ok', picked_up: 'ok',
  to_contact: 'neutral', drafted: 'info', contacted: 'info', replied: 'warn', converted: 'ok', skipped: 'muted', high: 'bad', medium: 'warn', low: 'neutral', urgent: 'bad', normal: 'neutral',
};

export const Status: FC<{ s?: string | null; label?: string }> = ({ s, label }) => (s ? <Badge tone={STATUS_TONE[s] ?? 'neutral'}>{label ?? titleCase(s)}</Badge> : null);

export const Due: FC<{ d?: string | null; done?: boolean }> = ({ d, done }) => {
  if (done) return <span class="muted">{fmtDate(d)}</span>;
  const l = dueLabel(d);
  return <span class={`due ${l.tone}`} title={d ? fmtDateTime(d) : 'No due date'}>{l.text}</span>;
};

export const When: FC<{ d?: string | null }> = ({ d }) => <time title={d ? fmtDateTime(d) : ''}>{d ? rel(d) : '—'}</time>;

export const Person: FC<{ name?: string | null; empty?: string }> = ({ name, empty = 'Unassigned' }) =>
  name ? (
    <span class="person"><span class="avatar xs">{initials(name)}</span>{name}</span>
  ) : (
    <span class="person none">{empty}</span>
  );

export const Card: FC<{ title?: Child; actions?: Child; children?: Child; class?: string; id?: string; sub?: Child }> = ({ title, actions, children, class: cls, id, sub }) => (
  <section class={`card ${cls ?? ''}`} id={id}>
    {title || actions ? (
      <div class="card-head">
        <div>
          {title ? <h2>{title}</h2> : null}
          {sub ? <p class="card-sub">{sub}</p> : null}
        </div>
        {actions ? <div class="card-actions">{actions}</div> : null}
      </div>
    ) : null}
    {children}
  </section>
);

export const Kpi: FC<{ label: string; value: Child; hint?: Child; tone?: Tone | 'neutral'; href?: string }> = ({ label, value, hint, tone = 'neutral', href }) => {
  const inner = (
    <>
      <div class="kpi-label">{label}</div>
      <div class="kpi-value">{value}</div>
      {hint ? <div class="kpi-hint">{hint}</div> : null}
    </>
  );
  return href ? <a class={`kpi ${tone}`} href={href}>{inner}</a> : <div class={`kpi ${tone}`}>{inner}</div>;
};

export const Empty: FC<{ children?: Child }> = ({ children }) => <div class="empty-row">{children ?? 'Nothing here.'}</div>;

export const Tabs: FC<{ tabs: Array<{ key: string; label: string; count?: number; href: string }>; active: string }> = ({ tabs, active }) => (
  <nav class="tabs">
    {tabs.map((t) => (
      <a href={t.href} class={t.key === active ? 'active' : ''}>
        {t.label}
        {t.count !== undefined ? <span class="tabcount">{t.count}</span> : null}
      </a>
    ))}
  </nav>
);

export const EntityLink: FC<{ type?: string | null; id?: number | null; label?: string | null }> = ({ type, id, label }) => {
  const href = entityHref(type, id);
  if (!label) return null;
  return href ? <a href={href}>{label}</a> : <span>{label}</span>;
};

export const UserSelect: FC<{ name: string; users: User[]; value?: number | null; allowNone?: boolean; noneLabel?: string; required?: boolean }> = ({ name, users, value, allowNone = true, noneLabel = '— Unassigned —', required }) => (
  <select name={name} required={required}>
    {allowNone ? <option value="">{noneLabel}</option> : null}
    {users.map((u) => (
      <option value={u.id} selected={u.id === value}>{`${u.name} (${u.title ?? u.role})`}</option>
    ))}
  </select>
);

/** A form that posts and comes back with a flash message. */
export const ActionForm: FC<{ action: string; children?: Child; class?: string; confirm?: string }> = ({ action, children, class: cls, confirm }) => (
  <form method="post" action={action} class={cls ?? 'inline'} onsubmit={confirm ? `return confirm(${JSON.stringify(confirm)})` : undefined}>
    {children}
  </form>
);

export const Evidence: FC<{ items: string[] }> = ({ items }) => (
  <ul class="evidence">
    {items.map((e) => (
      <li>{e}</li>
    ))}
  </ul>
);

/** Multi-line text with preserved line breaks. */
export const Text: FC<{ children?: string | null }> = ({ children }) => <div class="pre">{children ?? ''}</div>;

/** Tiny horizontal bar for in-table comparisons. */
export const Bar: FC<{ value: number; max: number; tone?: string; label?: string }> = ({ value, max, tone = 'accent', label }) => (
  <span class="bar" title={label ?? String(value)}>
    <span class={`bar-fill ${tone}`} style={`width:${max ? Math.max(2, Math.round((value / max) * 100)) : 0}%`} />
  </span>
);

/** Render a little bit of markdown (headings, bold, lists, tables, quotes) safely for CMS previews. */
export const Markdown: FC<{ src: string }> = ({ src }) => {
  const out: Child[] = [];
  const lines = src.split('\n');
  let i = 0;
  const inline = (s: string): Child => {
    const parts = s.split(/(\*\*[^*]+\*\*)/g);
    return parts.map((p) => (p.startsWith('**') && p.endsWith('**') ? <strong>{p.slice(2, -2)}</strong> : p));
  };
  while (i < lines.length) {
    const l = lines[i];
    if (l.startsWith('## ')) { out.push(<h3>{inline(l.slice(3))}</h3>); i++; continue; }
    if (l.startsWith('- ')) {
      const items: string[] = [];
      while (i < lines.length && lines[i].startsWith('- ')) items.push(lines[i++].slice(2));
      out.push(<ul>{items.map((x) => <li>{inline(x)}</li>)}</ul>);
      continue;
    }
    if (l.startsWith('|')) {
      const rows: string[][] = [];
      while (i < lines.length && lines[i].startsWith('|')) {
        const cells = lines[i].split('|').slice(1, -1).map((c) => c.trim());
        if (!cells.every((c) => /^-+$/.test(c))) rows.push(cells);
        i++;
      }
      out.push(<table class="md-table"><tbody>{rows.map((r, ri) => <tr>{r.map((c) => (ri === 0 ? <th>{inline(c)}</th> : <td>{inline(c)}</td>))}</tr>)}</tbody></table>);
      continue;
    }
    if (l.startsWith('> ')) { out.push(<blockquote>{inline(l.slice(2))}</blockquote>); i++; continue; }
    if (l.trim()) out.push(<p>{inline(l)}</p>);
    i++;
  }
  return <div class="md">{out}</div>;
};
