// Audio cache on disk: one audio file plus one JSON sidecar (word timing) per
// synthesized passage, named by a hash of provider, voice and text. The cache
// has a size budget; the passages played least recently are removed first.
import { access, readdir, readFile, rename, stat, unlink, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { SpokenWord, SynthesisResult } from './tts/types.ts';

export interface CachedSpeech {
  file: string;
  mimeType: string;
  timing: 'exact' | 'estimated';
  words: SpokenWord[];
}

const KEY_RE = /^[a-f0-9]{64}$/u;
const STALE_PARTIAL_MS = 10 * 60_000;

function isEntry(value: unknown): value is CachedSpeech {
  const v = value as CachedSpeech | null;
  return Boolean(
    v && typeof v.file === 'string' && /^[a-f0-9]{64}\.[a-z0-9]{1,8}$/u.test(v.file) &&
      typeof v.mimeType === 'string' && (v.timing === 'exact' || v.timing === 'estimated') && Array.isArray(v.words),
  );
}

export function createAudioCache(dir: string, maxBytes: number, log: (line: string) => void = () => {}) {
  let totalBytes = 0;
  let sweeping: Promise<void> | null = null;

  /** Measure the cache, drop leftovers, and evict down to 80% when over budget. */
  async function sweep(): Promise<void> {
    const names = await readdir(dir).catch(() => [] as string[]);
    const groups = new Map<string, { files: Array<{ name: string; size: number }>; metaMtime: number | null; newest: number }>();
    for (const name of names) {
      const key = name.slice(0, 64);
      if (!KEY_RE.test(key)) continue;
      const info = await stat(join(dir, name)).catch(() => null);
      if (!info) continue;
      const group = groups.get(key) ?? { files: [], metaMtime: null, newest: 0 };
      group.files.push({ name, size: info.size });
      group.newest = Math.max(group.newest, info.mtimeMs);
      if (name === `${key}.json`) group.metaMtime = info.mtimeMs;
      groups.set(key, group);
    }

    const now = Date.now();
    const complete: Array<{ key: string; bytes: number; usedAt: number; names: string[] }> = [];
    let total = 0;
    for (const [key, group] of groups) {
      const bytes = group.files.reduce((sum, f) => sum + f.size, 0);
      const hasAudio = group.files.some((f) => !f.name.endsWith('.json') && !f.name.endsWith('.tmp'));
      if (group.metaMtime === null || !hasAudio) {
        // A write in progress, or what a crash left behind.
        if (now - group.newest > STALE_PARTIAL_MS) {
          await Promise.all(group.files.map((f) => unlink(join(dir, f.name)).catch(() => {})));
        } else total += bytes;
        continue;
      }
      total += bytes;
      complete.push({ key, bytes, usedAt: group.metaMtime, names: group.files.map((f) => f.name) });
    }

    if (total > maxBytes) {
      complete.sort((a, b) => a.usedAt - b.usedAt);
      const target = maxBytes * 0.8;
      let removed = 0;
      for (const item of complete) {
        if (total <= target) break;
        // Sidecar first, so a half-removed passage is never served.
        const ordered = [...item.names].sort((a, b) => Number(b.endsWith('.json')) - Number(a.endsWith('.json')));
        for (const name of ordered) await unlink(join(dir, name)).catch(() => {});
        total -= item.bytes;
        removed += 1;
      }
      log(`[cache] evicted ${removed} passages, now ${(total / 1048576).toFixed(0)} MB`);
    }
    totalBytes = total;
  }

  function scheduleSweep(): Promise<void> {
    sweeping ??= sweep()
      .catch((error) => log(`[cache] sweep failed: ${(error as Error).message}`))
      .finally(() => {
        sweeping = null;
      });
    return sweeping;
  }

  return {
    /** A stored passage, or undefined. Reading one marks it as recently used. */
    async get(key: string): Promise<CachedSpeech | undefined> {
      const metaPath = join(dir, `${key}.json`);
      let entry: unknown;
      try {
        entry = JSON.parse(await readFile(metaPath, 'utf8'));
      } catch {
        return undefined;
      }
      if (!isEntry(entry)) return undefined;
      try {
        await access(join(dir, entry.file));
      } catch {
        return undefined; // audio is gone: synthesize again
      }
      const now = new Date();
      void utimes(metaPath, now, now).catch(() => {});
      return entry;
    },

    async put(key: string, result: SynthesisResult): Promise<CachedSpeech> {
      const ext = result.mimeType === 'audio/mpeg' ? 'mp3' : result.mimeType.split('/')[1]?.replace(/[^a-z0-9]/giu, '').slice(0, 8).toLowerCase() || 'bin';
      const file = `${key}.${ext}`;
      // Write both files under temporary names so a reader never sees half of one.
      await writeFile(join(dir, `${file}.tmp`), result.audio);
      await rename(join(dir, `${file}.tmp`), join(dir, file));
      const entry: CachedSpeech = { file, mimeType: result.mimeType, timing: result.timing, words: result.words };
      const meta = JSON.stringify(entry);
      await writeFile(join(dir, `${key}.json.tmp`), meta);
      await rename(join(dir, `${key}.json.tmp`), join(dir, `${key}.json`));
      totalBytes += result.audio.byteLength + Buffer.byteLength(meta);
      if (totalBytes > maxBytes) void scheduleSweep();
      return entry;
    },

    pathFor: (file: string) => join(dir, file),
    sweep: scheduleSweep,
    stats: () => ({ bytes: totalBytes, maxBytes }),
  };
}

export type AudioCache = ReturnType<typeof createAudioCache>;
