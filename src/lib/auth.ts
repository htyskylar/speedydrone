// Users, roles and module-level permissions. One registry drives both the navigation and access checks.
import { all, get } from '../db/db.ts';

export type Level = 'none' | 'view' | 'edit' | 'manage';
export const LEVELS: Level[] = ['none', 'view', 'edit', 'manage'];
export const ROLES = ['owner', 'manager', 'sales', 'ops', 'finance', 'marketing', 'staff'] as const;
export type Role = (typeof ROLES)[number];

export interface User {
  id: number;
  name: string;
  email: string;
  role: Role;
  title: string | null;
  location_id: number | null;
  active: number;
}

export interface ModuleDef {
  key: string;
  label: string;
  path: string;
  group: string;
  layer: 1 | 2;
  blurb: string;
}

export const MODULES: ModuleDef[] = [
  { key: 'today', label: 'Today', path: '/', group: 'Run the day', layer: 1, blurb: 'Overdue, next 15 days, and work with no owner or date' },
  { key: 'my_work', label: 'My Work', path: '/my-work', group: 'Run the day', layer: 1, blurb: 'Tasks and conversations assigned to me; reviews waiting on me' },
  { key: 'tasks', label: 'Tasks & Projects', path: '/tasks', group: 'Run the day', layer: 1, blurb: 'Assign owners, write done criteria, track progress and reviews' },
  { key: 'inbox', label: 'Sales Inbox & Quotes', path: '/inbox', group: 'Customers & sales', layer: 1, blurb: 'Inquiries as trackable sales records: who replies, quotes, outcomes' },
  { key: 'customers', label: 'Customer 360', path: '/customers', group: 'Customers & sales', layer: 1, blurb: 'What a customer bought, asked, and whether we may contact them' },
  { key: 'crm', label: 'CRM & Work Boards', path: '/crm', group: 'Customers & sales', layer: 1, blurb: 'Contacts, inquiries, quotes, opportunities, orders and owners in one board' },
  { key: 'growth', label: 'Growth Results', path: '/growth', group: 'Customers & sales', layer: 1, blurb: 'Inquiries → opportunities → won → won with cash received' },
  { key: 'orders', label: 'Orders & Cash', path: '/orders', group: 'Money & stock', layer: 1, blurb: 'Orders, payments, refunds, bank matching, shipping and after-sales' },
  { key: 'inventory', label: 'Inventory & Catalogue', path: '/inventory', group: 'Money & stock', layer: 1, blurb: 'Stock by product, SKU, bundle and location' },
  { key: 'purchasing', label: 'Purchasing & Receiving', path: '/purchasing', group: 'Money & stock', layer: 1, blurb: 'Supplier availability vs. ordered vs. received' },
  { key: 'visitors', label: 'Visitor Insights', path: '/visitors', group: 'Website', layer: 1, blurb: 'Where visitors come from, where they land, which became inquiries' },
  { key: 'seo', label: 'Website & SEO', path: '/seo', group: 'Website', layer: 1, blurb: 'Search demand, page exposure and pages that need work' },
  { key: 'cms', label: 'Website CMS', path: '/cms', group: 'Website', layer: 1, blurb: 'Pages, menus, image text and drafts waiting for review' },
  { key: 'handbook', label: 'Company Handbook', path: '/handbook', group: 'Knowledge & admin', layer: 1, blurb: 'Reviewed answers on compatibility, warranty, returns and training' },
  { key: 'data_health', label: 'Data Health', path: '/data-health', group: 'Knowledge & admin', layer: 1, blurb: 'How fresh each data feed is — “no orders” vs “not synced”' },
  { key: 'connections', label: 'Connections', path: '/connections', group: 'Knowledge & admin', layer: 1, blurb: 'Shopify and Gmail: connection status, sync and setup' },
  { key: 'access', label: 'Access', path: '/access', group: 'Knowledge & admin', layer: 1, blurb: 'People, roles and what each role can see' },
  { key: 'followups', label: 'Follow-up Autopilot', path: '/ai/followups', group: 'AI next steps', layer: 2, blurb: 'When to follow up, when to wait, when to stop — and rule-based sending' },
  { key: 'analysis', label: 'Customer Analysis', path: '/ai/customers', group: 'AI next steps', layer: 2, blurb: 'Journeys and who is worth contacting, with the reason' },
  { key: 'outreach', label: 'Outreach', path: '/ai/outreach', group: 'AI next steps', layer: 2, blurb: 'Contact lists, drafts, assignment and outcomes' },
  { key: 'insights', label: 'AI Insights', path: '/ai/insights', group: 'AI next steps', layer: 2, blurb: 'Findings from real records, turned into staff tasks' },
  { key: 'search_ai', label: 'Search & AI', path: '/ai/search', group: 'AI next steps', layer: 2, blurb: 'Real customer questions → page fixes, FAQs and blog drafts → results' },
];

export const moduleByKey = (k: string) => MODULES.find((m) => m.key === k)!;

/** Default permission matrix, written to role_permissions on seed (editable in Access). */
export function defaultPermissions(): Array<{ role: Role; module: string; level: Level }> {
  const m: Record<Role, Record<string, Level>> = {
    owner: Object.fromEntries(MODULES.map((x) => [x.key, 'manage'])) as Record<string, Level>,
    manager: { ...Object.fromEntries(MODULES.map((x) => [x.key, 'manage'])), access: 'view' } as Record<string, Level>,
    sales: {
      today: 'edit', my_work: 'edit', tasks: 'edit', inbox: 'edit', customers: 'edit', crm: 'edit', growth: 'view',
      orders: 'view', inventory: 'view', purchasing: 'view', visitors: 'view', handbook: 'view', data_health: 'view',
      followups: 'edit', analysis: 'view', outreach: 'edit', insights: 'view', search_ai: 'view',
    },
    ops: {
      today: 'edit', my_work: 'edit', tasks: 'edit', inbox: 'view', customers: 'view', orders: 'edit', inventory: 'manage',
      purchasing: 'manage', handbook: 'view', data_health: 'view', insights: 'edit',
    },
    finance: {
      today: 'edit', my_work: 'edit', tasks: 'edit', customers: 'view', orders: 'manage', purchasing: 'view', growth: 'view',
      inventory: 'view', handbook: 'view', data_health: 'view', insights: 'edit',
    },
    marketing: {
      today: 'edit', my_work: 'edit', tasks: 'edit', inbox: 'view', customers: 'view', growth: 'view', visitors: 'manage',
      seo: 'manage', cms: 'manage', handbook: 'edit', data_health: 'view', analysis: 'edit', outreach: 'edit', insights: 'edit',
      search_ai: 'manage',
    },
    staff: { today: 'view', my_work: 'edit', tasks: 'view', inbox: 'view', inventory: 'view', orders: 'view', handbook: 'view' },
  };
  const out: Array<{ role: Role; module: string; level: Level }> = [];
  for (const role of ROLES) for (const mod of MODULES) out.push({ role, module: mod.key, level: m[role][mod.key] ?? 'none' });
  return out;
}

let permCache: Map<string, Level> | null = null;
export function invalidatePermissions() {
  permCache = null;
}
function perms(): Map<string, Level> {
  if (!permCache) {
    permCache = new Map(all<{ role: string; module: string; level: Level }>(`SELECT * FROM role_permissions`).map((r) => [`${r.role}:${r.module}`, r.level]));
  }
  return permCache;
}

export function levelFor(user: Pick<User, 'role'> | null | undefined, module: string): Level {
  if (!user) return 'none';
  return perms().get(`${user.role}:${module}`) ?? 'none';
}

export function can(user: Pick<User, 'role'> | null | undefined, module: string, need: Level = 'view'): boolean {
  return LEVELS.indexOf(levelFor(user, module)) >= LEVELS.indexOf(need);
}

/** Managers/owners approve work and assign conversations. */
export const isManager = (u?: Pick<User, 'role'> | null) => !!u && (u.role === 'owner' || u.role === 'manager');

export function getUser(id: number | string | null | undefined): User | undefined {
  if (!id) return undefined;
  return get<User>(`SELECT * FROM users WHERE id = ? AND active = 1`, Number(id));
}

export function listUsers(): User[] {
  return all<User>(`SELECT * FROM users WHERE active = 1 ORDER BY CASE role WHEN 'owner' THEN 0 WHEN 'manager' THEN 1 ELSE 2 END, name`);
}

export function userName(id?: number | null): string {
  if (!id) return 'Unassigned';
  return get<{ name: string }>(`SELECT name FROM users WHERE id = ?`, id)?.name ?? 'Unknown';
}
