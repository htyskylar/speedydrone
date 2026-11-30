// Every sync records a run and updates its data_sources row, which drives Data Health and every
// "is this number current?" warning in HQ.
import { get, insert, update, run } from '../db/db.ts';
import { nowIso } from '../lib/time.ts';

export function ensureSource(key: string, row: { name: string; system: string; feeds: string; expected_every_minutes: number; location_id?: number | null }) {
  const existing = get<{ id: number }>(`SELECT id FROM data_sources WHERE key = ?`, key);
  if (existing) {
    update('data_sources', existing.id, { name: row.name, system: row.system, feeds: row.feeds, expected_every_minutes: row.expected_every_minutes, location_id: row.location_id ?? null });
    return existing.id;
  }
  return insert('data_sources', { key, ...row, location_id: row.location_id ?? null, last_status: 'never' });
}

export async function recordRun<T extends { records: number; detail?: string; lastRecordAt?: string | null }>(sources: string[], fn: () => Promise<T>): Promise<T> {
  const started = nowIso();
  const runId = insert('sync_runs', { source: sources.join(','), started_at: started, status: 'running' });
  try {
    const r = await fn();
    const done = nowIso();
    for (const key of sources) {
      run(`UPDATE data_sources SET last_sync_at = ?, last_success_at = ?, last_status = 'ok', last_error = NULL, records_last_sync = ?, last_record_at = COALESCE(?, last_record_at) WHERE key = ?`, done, done, r.records, r.lastRecordAt ?? null, key);
    }
    update('sync_runs', runId, { finished_at: done, status: 'ok', records: r.records, detail: r.detail ?? null });
    return r;
  } catch (e: any) {
    const msg = String(e?.message ?? e).slice(0, 500);
    for (const key of sources) run(`UPDATE data_sources SET last_sync_at = ?, last_status = 'error', last_error = ? WHERE key = ?`, nowIso(), msg, key);
    update('sync_runs', runId, { finished_at: nowIso(), status: 'error', detail: msg });
    throw e;
  }
}
