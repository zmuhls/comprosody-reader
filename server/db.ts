import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

export interface DocSummary {
  id: string;
  title: string;
  source: string;
  chars: number;
  position: number;
  created_at: string;
  updated_at: string;
}

export interface Doc extends DocSummary {
  text: string;
}

export const MAX_DOCS = 2000;
const NOW = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";

export function openLibrary(dataDir: string) {
  mkdirSync(dataDir, { recursive: true });
  const db = new DatabaseSync(join(dataDir, 'library.db'));
  // Every statement here is additive, so an older database opens unchanged.
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS docs (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      source TEXT NOT NULL,
      text TEXT NOT NULL,
      position INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (${NOW}),
      updated_at TEXT NOT NULL DEFAULT (${NOW})
    );
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS usage (
      day TEXT PRIMARY KEY,
      chars INTEGER NOT NULL DEFAULT 0
    );
  `);

  const list = db.prepare(
    `SELECT id, title, source, length(text) AS chars, position, created_at, updated_at
     FROM docs ORDER BY updated_at DESC LIMIT ${MAX_DOCS}`,
  );
  const get = db.prepare('SELECT id, title, source, text, length(text) AS chars, position, created_at, updated_at FROM docs WHERE id = ?');
  const count = db.prepare('SELECT count(*) AS n FROM docs');
  const insert = db.prepare('INSERT INTO docs (id, title, source, text) VALUES (?, ?, ?, ?)');
  // A position past the end of the text is clamped to the end.
  const setPosition = db.prepare(`UPDATE docs SET position = min(?, length(text)), updated_at = ${NOW} WHERE id = ?`);
  const rename = db.prepare(`UPDATE docs SET title = ?, updated_at = ${NOW} WHERE id = ?`);
  const remove = db.prepare('DELETE FROM docs WHERE id = ?');

  const getSetting = db.prepare('SELECT value FROM settings WHERE key = ?');
  const putSetting = db.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
  );
  const deleteSetting = db.prepare('DELETE FROM settings WHERE key = ?');

  const getUsage = db.prepare('SELECT chars FROM usage WHERE day = ?');
  const addUsage = db.prepare(
    'INSERT INTO usage (day, chars) VALUES (?, ?) ON CONFLICT(day) DO UPDATE SET chars = chars + excluded.chars',
  );
  const pruneUsage = db.prepare('DELETE FROM usage WHERE day < ?');

  return {
    list: () => list.all() as unknown as DocSummary[],
    get: (id: string) => get.get(id) as unknown as Doc | undefined,
    count: () => (count.get() as { n: number }).n,
    create(title: string, source: string, text: string): string {
      const id = randomUUID();
      insert.run(id, title.slice(0, 300), source.slice(0, 2000), text);
      return id;
    },
    setPosition: (id: string, position: number) => setPosition.run(position, id).changes > 0,
    rename: (id: string, title: string) => rename.run(title.slice(0, 300), id).changes > 0,
    remove: (id: string) => remove.run(id).changes > 0,
    settings: {
      get: (key: string) => (getSetting.get(key) as { value: string } | undefined)?.value,
      /** Empty string or null removes the setting. */
      set(key: string, value: string | null): void {
        if (value === null || value === '') deleteSetting.run(key);
        else putSetting.run(key, value);
      },
      /** Apply several changes together: all of them, or none. */
      setMany(updates: Array<[string, string | null]>): void {
        db.exec('BEGIN');
        try {
          for (const [key, value] of updates) {
            if (value === null || value === '') deleteSetting.run(key);
            else putSetting.run(key, value);
          }
          db.exec('COMMIT');
        } catch (error) {
          db.exec('ROLLBACK');
          throw error;
        }
      },
    },
    /** Characters sent for new synthesis, per UTC day (cached replays are free). */
    usage: {
      get: (day: string) => (getUsage.get(day) as { chars: number } | undefined)?.chars ?? 0,
      add(day: string, chars: number): void {
        addUsage.run(day, chars);
        pruneUsage.run(new Date(Date.parse(day) - 90 * 86_400_000).toISOString().slice(0, 10));
      },
    },
    ping: () => (db.prepare('SELECT 1 AS ok').get() as { ok: number }).ok === 1,
    close: () => db.close(),
  };
}

export type Library = ReturnType<typeof openLibrary>;
