// Data freshness: lets every screen say "no orders" vs "orders not synced yet".
import { all, get } from '../db/db.ts';
import { now, rel, MIN } from '../lib/time.ts';

export interface DataSource {
  id: number;
  key: string;
  name: string;
  system: string;
  feeds: string;
  location_id: number | null;
  expected_every_minutes: number;
  last_sync_at: string | null;
  last_success_at: string | null;
  last_record_at: string | null;
  last_status: string | null;
  last_error: string | null;
  records_last_sync: number | null;
}

export type Freshness = 'fresh' | 'late' | 'stale' | 'error';

export function freshness(s: DataSource): { state: Freshness; label: string; ageMinutes: number | null } {
  const ageMin = s.last_success_at ? (now().getTime() - new Date(s.last_success_at).getTime()) / MIN : null;
  if (s.last_status === 'error') return { state: 'error', label: `Sync failing — last good data ${rel(s.last_success_at)}`, ageMinutes: ageMin };
  if (ageMin === null) return { state: 'stale', label: 'Never synced', ageMinutes: null };
  const ratio = ageMin / s.expected_every_minutes;
  if (ratio <= 1.5) return { state: 'fresh', label: `Updated ${rel(s.last_success_at)}`, ageMinutes: ageMin };
  if (ratio <= 3) return { state: 'late', label: `Late — updated ${rel(s.last_success_at)}`, ageMinutes: ageMin };
  return { state: 'stale', label: `Stale — updated ${rel(s.last_success_at)}`, ageMinutes: ageMin };
}

export function listSources(): Array<DataSource & { fresh: ReturnType<typeof freshness> }> {
  return all<DataSource>(`SELECT * FROM data_sources ORDER BY id`).map((s) => ({ ...s, fresh: freshness(s) }));
}

export function source(key: string): (DataSource & { fresh: ReturnType<typeof freshness> }) | undefined {
  const s = get<DataSource>(`SELECT * FROM data_sources WHERE key = ?`, key);
  return s ? { ...s, fresh: freshness(s) } : undefined;
}

/** Latest moment we can vouch for a source's data (null = unknown). */
export function syncedThrough(key: string): string | null {
  return get<{ last_success_at: string | null }>(`SELECT last_success_at FROM data_sources WHERE key = ?`, key)?.last_success_at ?? null;
}

export function problemSources() {
  return listSources().filter((s) => s.fresh.state !== 'fresh');
}
