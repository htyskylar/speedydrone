// Thin wrapper over Node's built-in SQLite (node:sqlite) — no native modules to compile.
import { createRequire } from 'node:module';
import { readFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DatabaseSync as DatabaseSyncType, SQLInputValue } from 'node:sqlite';

const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);

// node:sqlite prints an ExperimentalWarning on Node 22; keep the console clean.
const origEmit = process.emitWarning;
process.emitWarning = ((warning: any, ...rest: any[]) => {
  if (String(warning?.message ?? warning).includes('SQLite')) return;
  return (origEmit as any).call(process, warning, ...rest);
}) as typeof process.emitWarning;
const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');

export const DB_PATH = process.env.HQ_DB ?? join(here, '../../data/hq.db');

let _db: DatabaseSyncType | null = null;

export function db(): DatabaseSyncType {
  if (_db) return _db;
  if (DB_PATH !== ':memory:') mkdirSync(dirname(DB_PATH), { recursive: true });
  _db = new DatabaseSync(DB_PATH);
  _db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 3000;');
  return _db;
}

export function closeDb() {
  _db?.close();
  _db = null;
}

export function initSchema() {
  db().exec(readFileSync(join(here, 'schema.sql'), 'utf8'));
}

/** Drop every table (used by `npm run seed` to rebuild demo data). */
export function dropAll() {
  const d = db();
  d.exec('PRAGMA foreign_keys = OFF');
  const tables = all<{ name: string }>(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`);
  for (const t of tables) d.exec(`DROP TABLE IF EXISTS "${t.name}"`);
  d.exec('PRAGMA foreign_keys = ON');
}

export function isSeeded(): boolean {
  try {
    return !!get<{ value: string }>(`SELECT value FROM meta WHERE key = 'seeded_at'`);
  } catch {
    return false;
  }
}

type P = unknown;
function norm(params: P[]): SQLInputValue[] {
  return params.map((p) => {
    if (p === undefined) return null;
    if (typeof p === 'boolean') return p ? 1 : 0;
    if (p instanceof Date) return p.toISOString();
    return p as SQLInputValue;
  });
}

export function all<T = any>(sql: string, ...params: P[]): T[] {
  return db().prepare(sql).all(...norm(params)) as T[];
}

export function get<T = any>(sql: string, ...params: P[]): T | undefined {
  return db().prepare(sql).get(...norm(params)) as T | undefined;
}

export function run(sql: string, ...params: P[]): { changes: number; id: number } {
  const r = db().prepare(sql).run(...norm(params));
  return { changes: Number(r.changes), id: Number(r.lastInsertRowid) };
}

/** Insert a row from an object; returns the new id. */
export function insert(table: string, row: Record<string, unknown>): number {
  const keys = Object.keys(row);
  const sql = `INSERT INTO ${table} (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`;
  return run(sql, ...keys.map((k) => row[k])).id;
}

/** Update a row by id from an object. */
export function update(table: string, id: number, patch: Record<string, unknown>) {
  const keys = Object.keys(patch);
  if (!keys.length) return;
  run(`UPDATE ${table} SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`, ...keys.map((k) => patch[k]), id);
}

let depth = 0;
export function tx<T>(fn: () => T): T {
  const d = db();
  if (depth > 0) return fn(); // nested: join the outer transaction
  d.exec('BEGIN');
  depth++;
  try {
    const out = fn();
    d.exec('COMMIT');
    return out;
  } catch (e) {
    d.exec('ROLLBACK');
    throw e;
  } finally {
    depth--;
  }
}

export function meta(key: string): string | undefined {
  return get<{ value: string }>(`SELECT value FROM meta WHERE key = ?`, key)?.value;
}
export function setMeta(key: string, value: string) {
  run(`INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`, key, value);
}
