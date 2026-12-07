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

export function openLibrary(dataDir: string) {
  mkdirSync(dataDir, { recursive: true });
  const db = new DatabaseSync(join(dataDir, 'library.db'));
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS docs (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      source TEXT NOT NULL,
      text TEXT NOT NULL,
      position INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    );
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);
  const getSetting = db.prepare('SELECT value FROM settings WHERE key = ?');
  const putSetting = db.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
  );
  const deleteSetting = db.prepare('DELETE FROM settings WHERE key = ?');
  const list = db.prepare(
    'SELECT id, title, source, length(text) AS chars, position, created_at, updated_at FROM docs ORDER BY updated_at DESC',
  );
  const get = db.prepare('SELECT id, title, source, text, length(text) AS chars, position, created_at, updated_at FROM docs WHERE id = ?');
  const insert = db.prepare('INSERT INTO docs (id, title, source, text) VALUES (?, ?, ?, ?)');
  const setPosition = db.prepare(
    "UPDATE docs SET position = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?",
  );
  const rename = db.prepare("UPDATE docs SET title = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?");
  const remove = db.prepare('DELETE FROM docs WHERE id = ?');

  return {
    list: () => list.all() as unknown as DocSummary[],
    get: (id: string) => get.get(id) as unknown as Doc | undefined,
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
    },
  };
}

export type Library = ReturnType<typeof openLibrary>;
