/** @jsxImportSource hono/jsx */
// Access — people, roles and what each role can see or change.
import type { App, Ctx } from '../http.ts';
import { allowed, act, formData, setFlash, back } from '../http.ts';
import { Layout, Forbidden } from '../ui/layout.tsx';
import { Card, Badge, Kpi } from '../ui/components.tsx';
import { all, get, insert, update, run, tx } from '../db/db.ts';
import { titleCase } from '../lib/format.ts';
import { logActivity } from '../lib/activity.ts';
import { MODULES, ROLES, LEVELS, invalidatePermissions, levelFor, type Level, type Role } from '../lib/auth.ts';

function deny(c: Ctx, msg = 'Only an owner can change access.') {
  setFlash(c, 'error', msg);
  return back(c);
}

const LEVEL_TONE: Record<Level, 'muted' | 'info' | 'warn' | 'ok'> = { none: 'muted', view: 'info', edit: 'warn', manage: 'ok' };
const ROLE_BLURB: Record<string, string> = {
  owner: 'Everything, including access', manager: 'Runs operations; approves work; assigns conversations', sales: 'Customers, inbox, quotes, CRM, outreach',
  ops: 'Stock, purchasing, receiving, refund checks', finance: 'Orders, payments, refunds, bank matching', marketing: 'Website, SEO, CMS, Search & AI, outreach', staff: 'Their own work, stock lookups, the handbook',
};

export function register(app: App) {
  app.get('/access', (c) => {
    const user = c.get('user');
    if (!allowed(c, 'access')) return c.html(<Forbidden user={user} module="access" />, 403);
    const canManage = allowed(c, 'access', 'manage');
    const users = all<any>(`SELECT u.*, l.name AS location FROM users u LEFT JOIN locations l ON l.id = u.location_id ORDER BY u.active DESC, CASE u.role WHEN 'owner' THEN 0 WHEN 'manager' THEN 1 ELSE 2 END, u.name`);
    const locations = all<any>(`SELECT id, name FROM locations ORDER BY id`);
    const groups = [...new Set(MODULES.map((m) => m.group))];
    const byRole = ROLES.map((r) => ({ role: r, n: users.filter((u) => u.role === r && u.active).length }));

    return c.html(
      <Layout
        title="Access"
        user={user}
        active="access"
        flash={c.get('flash')}
        subtitle="Who works here, what role they have, and what each role can see. Navigation and every action check these levels."
      >
        <div class="kpis">
          <Kpi label="Active people" value={users.filter((u) => u.active).length} />
          {byRole.filter((r) => r.n).map((r) => <Kpi label={titleCase(r.role)} value={r.n} hint={ROLE_BLURB[r.role]} />)}
        </div>

        {!canManage ? <div class="callout info"><strong>Read-only</strong>Only an owner can change roles or permissions.</div> : null}

        <Card title="People" class="flush">
          <div class="table-wrap">
            <table class="table">
              <thead><tr><th>Name</th><th>Role</th><th>Title</th><th>Location</th><th>Status</th>{canManage ? <th></th> : null}</tr></thead>
              <tbody>
                {users.map((u) => (
                  <tr style={u.active ? '' : 'opacity:.6'}>
                    <td><strong>{u.name}</strong><span class="sub">{u.email}</span></td>
                    {canManage ? (
                      <>
                        <td colSpan={3}>
                          <form method="post" action={`/access/users/${u.id}`} class="row" style="gap:6px;flex-wrap:nowrap" id={`u${u.id}`}>
                            <select name="role" style="width:auto;min-width:120px">{ROLES.map((r) => <option value={r} selected={u.role === r}>{titleCase(r)}</option>)}</select>
                            <input type="text" name="title" value={u.title ?? ''} style="min-width:160px;max-width:300px" />
                            <select name="location_id" style="width:auto"><option value="">—</option>{locations.map((l) => <option value={l.id} selected={l.id === u.location_id}>{l.name}</option>)}</select>
                            <button class="btn small">Save</button>
                          </form>
                        </td>
                        <td>{u.active ? <Badge tone="ok">Active</Badge> : <Badge tone="muted">Inactive</Badge>}</td>
                        <td>
                          {u.id !== user.id ? (
                            <form method="post" action={`/access/users/${u.id}/${u.active ? 'deactivate' : 'activate'}`} class="inline" onsubmit={u.active ? `return confirm('Deactivate ${u.name.replace(/'/g, '')}? Their open work stays assigned.')` : undefined}>
                              <button class={`btn small ${u.active ? 'danger' : ''}`}>{u.active ? 'Deactivate' : 'Reactivate'}</button>
                            </form>
                          ) : <span class="muted small">You</span>}
                        </td>
                      </>
                    ) : (
                      <>
                        <td><Badge>{titleCase(u.role)}</Badge></td>
                        <td>{u.title}</td>
                        <td>{u.location ?? '—'}</td>
                        <td>{u.active ? <Badge tone="ok">Active</Badge> : <Badge tone="muted">Inactive</Badge>}</td>
                      </>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {canManage ? (
            <div style="padding:12px 18px">
              <details>
                <summary>Add a person</summary>
                <form method="post" action="/access/users" class="form-grid">
                  <label class="field">Name<input type="text" name="name" required /></label>
                  <label class="field">Work email<input type="email" name="email" required /></label>
                  <label class="field">Role<select name="role">{ROLES.map((r) => <option value={r} selected={r === 'staff'}>{titleCase(r)}</option>)}</select></label>
                  <label class="field">Title<input type="text" name="title" /></label>
                  <label class="field">Location<select name="location_id"><option value="">—</option>{locations.map((l) => <option value={l.id}>{l.name}</option>)}</select></label>
                  <div style="align-self:end"><button class="btn primary">Add person</button></div>
                </form>
              </details>
            </div>
          ) : null}
        </Card>

        <Card title="What each role can do" sub="None = hidden from the menu · View = read only · Edit = can change records · Manage = can approve, configure and do finance/admin actions.">
          <form method="post" action="/access/permissions">
            <div class="table-wrap">
              <table class="table compact">
                <thead>
                  <tr><th>Module</th>{ROLES.map((r) => <th class="num" title={ROLE_BLURB[r]}>{titleCase(r)}</th>)}</tr>
                </thead>
                <tbody>
                  {groups.map((g) => (
                    <>
                      <tr><td colSpan={ROLES.length + 1} style="background:var(--panel-2);font-weight:650">{g}</td></tr>
                      {MODULES.filter((m) => m.group === g).map((m) => (
                        <tr>
                          <td>{m.label}<span class="sub">{m.blurb}</span></td>
                          {ROLES.map((r) => {
                            const lvl = levelFor({ role: r as Role }, m.key);
                            const locked = r === 'owner' && m.key === 'access';
                            return (
                              <td class="num">
                                {canManage && !locked ? (
                                  <select name={`p_${r}_${m.key}`} style="width:auto;font-size:12px;padding:3px 4px">
                                    {LEVELS.map((l) => <option value={l} selected={l === lvl}>{titleCase(l)}</option>)}
                                  </select>
                                ) : <Badge tone={LEVEL_TONE[lvl]} title={locked ? 'Owners always manage access' : undefined}>{titleCase(lvl)}</Badge>}
                              </td>
                            );
                          })}
                        </tr>
                      ))}
                    </>
                  ))}
                </tbody>
              </table>
            </div>
            {canManage ? <div style="margin-top:12px"><button class="btn primary">Save permissions</button></div> : null}
          </form>
        </Card>
      </Layout>,
    );
  });

  app.post('/access/permissions', async (c) => {
    if (!allowed(c, 'access', 'manage')) return deny(c);
    const f = await formData(c);
    return act(c, () => {
      let changed = 0;
      tx(() => {
        for (const r of ROLES) {
          for (const m of MODULES) {
            if (r === 'owner' && m.key === 'access') continue;
            const v = f[`p_${r}_${m.key}`] as Level | undefined;
            if (!v || !LEVELS.includes(v)) continue;
            const cur = get<{ level: string }>(`SELECT level FROM role_permissions WHERE role = ? AND module = ?`, r, m.key);
            if (cur?.level === v) continue;
            run(`INSERT INTO role_permissions (role, module, level) VALUES (?, ?, ?) ON CONFLICT(role, module) DO UPDATE SET level = excluded.level`, r, m.key, v);
            changed++;
          }
        }
        if (changed) logActivity({ userId: c.get('user').id, entityType: 'access', action: 'permissions_changed', detail: `${changed} permission${changed === 1 ? '' : 's'} changed` });
      });
      invalidatePermissions();
      return changed ? `${changed} permission${changed === 1 ? '' : 's'} updated.` : 'No changes.';
    }, '/access');
  });

  app.post('/access/users', async (c) => {
    if (!allowed(c, 'access', 'manage')) return deny(c);
    const f = await formData(c);
    return act(c, () => {
      if (!f.name?.trim() || !f.email?.trim()) throw new Error('Name and email are required.');
      if (!ROLES.includes(f.role as Role)) throw new Error('Choose a role.');
      if (get(`SELECT id FROM users WHERE email = ?`, f.email.trim().toLowerCase())) throw new Error('Someone already has that email.');
      const id = insert('users', { name: f.name.trim(), email: f.email.trim().toLowerCase(), role: f.role, title: f.title?.trim() || null, location_id: f.location_id ? Number(f.location_id) : null, active: 1 });
      logActivity({ userId: c.get('user').id, entityType: 'user', entityId: id, action: 'user_added', detail: `${f.name.trim()} added as ${f.role}` });
      return `${f.name.trim()} added.`;
    }, '/access');
  });

  app.post('/access/users/:id', async (c) => {
    if (!allowed(c, 'access', 'manage')) return deny(c);
    const id = Number(c.req.param('id'));
    const f = await formData(c);
    return act(c, () => {
      const u = get<any>(`SELECT * FROM users WHERE id = ?`, id);
      if (!u) throw new Error('Person not found.');
      if (!ROLES.includes(f.role as Role)) throw new Error('Choose a role.');
      if (u.role === 'owner' && f.role !== 'owner') {
        const owners = get<{ n: number }>(`SELECT COUNT(*) n FROM users WHERE role = 'owner' AND active = 1`)!.n;
        if (owners <= 1) throw new Error('There must always be at least one active owner.');
      }
      update('users', id, { role: f.role, title: f.title?.trim() || null, location_id: f.location_id ? Number(f.location_id) : null });
      if (u.role !== f.role) logActivity({ userId: c.get('user').id, entityType: 'user', entityId: id, action: 'role_changed', detail: `${u.name}: ${u.role} → ${f.role}` });
      return `${u.name} updated.`;
    }, '/access');
  });

  app.post('/access/users/:id/:action', (c) => {
    if (!allowed(c, 'access', 'manage')) return deny(c);
    const id = Number(c.req.param('id'));
    const action = c.req.param('action');
    return act(c, () => {
      const u = get<any>(`SELECT * FROM users WHERE id = ?`, id);
      if (!u) throw new Error('Person not found.');
      if (id === c.get('user').id) throw new Error('You can’t deactivate yourself.');
      if (action === 'deactivate') {
        if (u.role === 'owner' && get<{ n: number }>(`SELECT COUNT(*) n FROM users WHERE role = 'owner' AND active = 1`)!.n <= 1) throw new Error('There must always be at least one active owner.');
        update('users', id, { active: 0 });
        const open = get<{ n: number }>(`SELECT COUNT(*) n FROM tasks WHERE owner_id = ? AND status IN ('todo','in_progress','blocked','returned','in_review')`, id)!.n;
        logActivity({ userId: c.get('user').id, entityType: 'user', entityId: id, action: 'deactivated', detail: `${u.name} deactivated` });
        return `${u.name} deactivated.${open ? ` They still own ${open} open task${open === 1 ? '' : 's'} — reassign them in Tasks.` : ''}`;
      }
      if (action === 'activate') {
        update('users', id, { active: 1 });
        logActivity({ userId: c.get('user').id, entityType: 'user', entityId: id, action: 'activated', detail: `${u.name} reactivated` });
        return `${u.name} reactivated.`;
      }
      throw new Error('Unknown action');
    }, '/access');
  });
}
