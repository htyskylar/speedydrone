// The activity log is the glue that lets anyone follow one business thread end-to-end.
import { insert, all } from '../db/db.ts';
import { nowIso } from './time.ts';

export interface ActivityInput {
  userId?: number | null;
  entityType: string;
  entityId?: number | null;
  action: string;
  detail?: string;
  customerId?: number | null;
  at?: string;
}

export function logActivity(a: ActivityInput) {
  insert('activity', {
    at: a.at ?? nowIso(),
    user_id: a.userId ?? null,
    entity_type: a.entityType,
    entity_id: a.entityId ?? null,
    action: a.action,
    detail: a.detail ?? null,
    customer_id: a.customerId ?? null,
  });
}

export interface ActivityRow {
  id: number;
  at: string;
  user_id: number | null;
  user_name: string | null;
  entity_type: string;
  entity_id: number | null;
  action: string;
  detail: string | null;
  customer_id: number | null;
}

export function activityFor(entityType: string, entityId: number, limit = 50): ActivityRow[] {
  return all<ActivityRow>(
    `SELECT a.*, u.name AS user_name FROM activity a LEFT JOIN users u ON u.id = a.user_id
     WHERE a.entity_type = ? AND a.entity_id = ? ORDER BY a.at DESC LIMIT ?`,
    entityType, entityId, limit,
  );
}

export function activityForCustomer(customerId: number, limit = 100): ActivityRow[] {
  return all<ActivityRow>(
    `SELECT a.*, u.name AS user_name FROM activity a LEFT JOIN users u ON u.id = a.user_id
     WHERE a.customer_id = ? ORDER BY a.at DESC LIMIT ?`,
    customerId, limit,
  );
}

/** Canonical link for any record type, so every list can link to the thing it mentions. */
export function entityHref(type?: string | null, id?: number | null): string | null {
  if (!type || !id) return null;
  switch (type) {
    case 'customer': return `/customers/${id}`;
    case 'conversation': return `/inbox/${id}`;
    case 'quote': return `/inbox/quotes/${id}`;
    case 'opportunity': return `/crm/opportunities/${id}`;
    case 'order': return `/orders/${id}`;
    case 'refund': return `/orders/refunds/${id}`;
    case 'sku': return `/inventory/skus/${id}`;
    case 'purchase_order': return `/purchasing/${id}`;
    case 'task': return `/tasks/${id}`;
    case 'project': return `/tasks/projects/${id}`;
    case 'cms_page': return `/cms/pages/${id}`;
    case 'cms_draft': return `/cms/drafts/${id}`;
    case 'handbook': return `/handbook/${id}`;
    case 'data_source': return `/data-health`;
    case 'insight': return `/ai/insights#i${id}`;
    case 'content_opportunity': return `/ai/search/opportunities/${id}`;
    case 'outreach_list': return `/ai/outreach/${id}`;
    default: return null;
  }
}
