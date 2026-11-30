/** @jsxImportSource hono/jsx */
// Page shell: sidebar navigation (filtered by role permissions), header, user switcher and flash messages.
import type { Child, FC } from 'hono/jsx';
import { raw } from 'hono/html';
import { MODULES, can, listUsers, type User } from '../lib/auth.ts';
import { initials } from '../lib/format.ts';
import { problemSources } from '../domain/dataHealth.ts';
import { get } from '../db/db.ts';
import { llmEnabled } from '../ai/llm.ts';

export interface PageProps {
  title: string;
  user: User;
  active: string;
  children?: Child;
  subtitle?: Child;
  actions?: Child;
  flash?: { kind: 'ok' | 'error'; text: string } | null;
  wide?: boolean;
}

function navCounts(user: User): Record<string, number> {
  const n = (sql: string, ...p: unknown[]) => get<{ n: number }>(sql, ...p)?.n ?? 0;
  return {
    my_work: n(`SELECT COUNT(*) n FROM tasks WHERE owner_id = ? AND status IN ('todo','in_progress','blocked','returned')`, user.id) + n(`SELECT COUNT(*) n FROM conversations WHERE assigned_to = ? AND status = 'open' AND waiting_on = 'us'`, user.id),
    inbox: n(`SELECT COUNT(*) n FROM conversations WHERE status = 'open' AND waiting_on = 'us'`),
    followups: n(`SELECT COUNT(*) n FROM followup_decisions WHERE status = 'proposed'`),
    insights: n(`SELECT COUNT(*) n FROM ai_insights WHERE status = 'new'`),
    cms: n(`SELECT COUNT(*) n FROM cms_drafts WHERE status = 'pending_review'`),
    data_health: problemSources().length,
  };
}

export const Layout: FC<PageProps> = ({ title, user, active, children, subtitle, actions, flash, wide }) => {
  const counts = navCounts(user);
  const groups: Array<{ name: string; layer: number; items: typeof MODULES }> = [];
  for (const m of MODULES) {
    if (!can(user, m.key)) continue;
    let g = groups.find((x) => x.name === m.group);
    if (!g) groups.push((g = { name: m.group, layer: m.layer, items: [] }));
    g.items.push(m);
  }
  const users = listUsers();
  return (
    <>
    {raw('<!doctype html>')}
    <html lang="en">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>{`${title} · SpeedyDrone HQ`}</title>
        <link rel="stylesheet" href="/static/styles.css" />
        <link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'%3E%3Crect width='32' height='32' rx='8' fill='%230f766e'/%3E%3Cpath d='M8 12h6M18 12h6M11 12v3h10v-3M13 15l-2 6M19 15l2 6' stroke='white' stroke-width='2.2' fill='none' stroke-linecap='round'/%3E%3C/svg%3E" />
      </head>
      <body>
        <input type="checkbox" id="navtoggle" class="navtoggle" />
        <aside class="sidebar">
          <a href="/" class="brand">
            <span class="brand-mark">SD</span>
            <span>
              <strong>SpeedyDrone</strong>
              <small>Retail Operations HQ · {process.env.HQ_MODE === 'live' ? 'Live data' : 'Demo data'}</small>
            </span>
          </a>
          <nav>
            {groups.map((g, i) => (
              <div class="navgroup">
                {g.layer === 2 && groups[i - 1]?.layer === 1 ? <div class="layer-divider">AI layer</div> : null}
                <div class="navgroup-title">{g.name}</div>
                {g.items.map((m) => (
                  <a href={m.path} class={`navlink ${active === m.key ? 'active' : ''}`} title={m.blurb}>
                    <span>{m.label}</span>
                    {counts[m.key] ? <span class={`navcount ${m.key === 'data_health' ? 'warn' : ''}`}>{counts[m.key]}</span> : null}
                  </a>
                ))}
              </div>
            ))}
          </nav>
          <form method="post" action="/session/switch" class="switcher">
            <label for="switch-user">Viewing as</label>
            <div class="switcher-row">
              <span class="avatar">{initials(user.name)}</span>
              <select id="switch-user" name="user_id" onchange="this.form.submit()">
                {users.map((u) => (
                  <option value={u.id} selected={u.id === user.id}>{`${u.name} — ${u.role}`}</option>
                ))}
              </select>
            </div>
            <noscript><button class="btn small">Switch</button></noscript>
            <small class="muted">Demo login. {llmEnabled() ? 'Claude: on' : 'AI: rules engine (no API key)'}</small>
          </form>
        </aside>
        <main class={`main ${wide ? 'wide' : ''}`}>
          <header class="pagehead">
            <label for="navtoggle" class="navbtn" aria-label="Menu">☰</label>
            <div class="pagehead-text">
              <h1>{title}</h1>
              {subtitle ? <p class="subtitle">{subtitle}</p> : null}
            </div>
            {actions ? <div class="pagehead-actions">{actions}</div> : null}
          </header>
          {flash ? <div class={`flash ${flash.kind}`} role="status">{flash.text}</div> : null}
          {children}
        </main>
      </body>
    </html>
    </>
  );
};

export const Forbidden: FC<{ user: User; module: string }> = ({ user, module }) => (
  <Layout title="No access" user={user} active="">
    <div class="card empty">
      <h2>You don’t have access to {MODULES.find((m) => m.key === module)?.label ?? module}</h2>
      <p class="muted">Your role ({user.role}) can’t view this module. Ask an owner to change it in Access.</p>
    </div>
  </Layout>
);
