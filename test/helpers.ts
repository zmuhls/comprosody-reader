import { once } from 'node:events';
import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import JSZip from 'jszip';
import { createApp, type AppOptions } from '../server/app.ts';

export const GOOD_KEY = 'sk_test_good_key_9f3a';

/** A stand-in for the ElevenLabs API, with switches for failure modes. */
export function fakeElevenLabs() {
  const state = {
    synthCalls: 0,
    voiceCalls: 0,
    failNext: 0, // respond 500 this many times
    quotaExceeded: false,
    breakAlignment: false,
    collapseWhitespace: false,
    voicePages: 1,
    delayMs: 0,
  };
  const reply = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

  const fetchImpl: typeof globalThis.fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    if (url.hostname !== 'api.elevenlabs.io') throw new Error(`unexpected host ${url.hostname}`);
    if (new Headers(init.headers).get('xi-api-key') !== GOOD_KEY) {
      // The real API answers a bad key with HTTP 400 and this body.
      return reply({ detail: { type: 'authentication_error', code: 'invalid_api_key', message: 'API key is invalid.', status: 'invalid_api_key', param: 'api_key' } }, 400);
    }
    if (url.pathname === '/v2/voices') {
      state.voiceCalls += 1;
      const page = Number(url.searchParams.get('next_page_token') ?? 0);
      const voices = page === 0
        ? [{ voice_id: 'stock', name: 'Stock', category: 'premade' }, { voice_id: 'myclone', name: 'My Voice', category: 'cloned' }]
        : [{ voice_id: `extra${page}`, name: `Extra ${page}`, category: 'premade' }];
      const more = page + 1 < state.voicePages;
      return reply({ voices, has_more: more, next_page_token: more ? String(page + 1) : null });
    }
    if (url.pathname === '/v1/user/subscription') {
      return reply({ character_count: 1234, character_limit: 100000, next_character_count_reset_unix: 1800000000 });
    }
    if (url.pathname.startsWith('/v1/text-to-speech/')) {
      state.synthCalls += 1;
      if (state.delayMs) await new Promise((r) => setTimeout(r, state.delayMs));
      if (state.failNext > 0) {
        state.failNext -= 1;
        return reply({ detail: 'upstream error' }, 500);
      }
      if (state.quotaExceeded) return reply({ detail: { status: 'quota_exceeded', message: 'quota' } }, 401);
      const { text } = JSON.parse(String(init.body)) as { text: string };
      let spoken = state.collapseWhitespace ? text.replace(/\s+/gu, ' ') : text;
      if (state.breakAlignment) spoken = spoken.replace(/[aeiou]/u, '#');
      const chars = [...spoken];
      return reply({
        audio_base64: Buffer.from(`ID3-fake-audio-for:${text.slice(0, 20)}`).toString('base64'),
        alignment: {
          characters: chars,
          character_start_times_seconds: chars.map((_, i) => i * 0.05),
          character_end_times_seconds: chars.map((_, i) => (i + 1) * 0.05),
        },
      });
    }
    return reply({ detail: 'not found' }, 404);
  };
  return { state, fetchImpl };
}

export interface Booted {
  base: string;
  fake: ReturnType<typeof fakeElevenLabs>;
  instance: ReturnType<typeof createApp>;
  logs: string[];
  /** fetch against the app, keeping cookies between calls. */
  call: (path: string, init?: RequestInit) => Promise<Response>;
  json: (method: string, path: string, body?: unknown, headers?: Record<string, string>) => Promise<Response>;
  close: () => Promise<void>;
}

export async function boot(options: Partial<AppOptions> = {}): Promise<Booted> {
  const dataDir = await mkdtemp(join(tmpdir(), 'comprosody-lite-'));
  const fake = fakeElevenLabs();
  const logs: string[] = [];
  const instance = createApp({
    dataDir,
    env: {},
    fetchImpl: fake.fetchImpl,
    sleep: async () => {},
    log: (line) => logs.push(line),
    allowPrivateNetwork: true,
    publicDir: join(import.meta.dirname, '..', 'public'),
    ...options,
  });
  const server = instance.app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  let cookie = '';
  const call = async (path: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    if (cookie) headers.set('cookie', cookie);
    const res = await fetch(base + path, { ...init, headers });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0] as string;
    return res;
  };
  return {
    base,
    fake,
    instance,
    logs,
    call,
    json: (method, path, body, headers = {}) =>
      call(path, { method, headers: { 'content-type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) }),
    async close() {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
      instance.close();
      await rm(dataDir, { recursive: true, force: true });
    },
  };
}

/** A local web server for import tests. */
export async function webServer(handler: http.RequestListener): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    async close() {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    },
  };
}

/** A minimal text PDF: one array of lines per page. */
export function makePdf(pages: string[][]): Buffer {
  const esc = (s: string) => s.replace(/[\\()]/gu, '\\$&');
  const objects: Array<Buffer | null> = [Buffer.from('<< /Type /Catalog /Pages 2 0 R >>'), null, Buffer.from('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>')];
  const kids: number[] = [];
  for (const lines of pages) {
    const stream = Buffer.from(`BT /F1 12 Tf 72 720 Td 16 TL ${lines.map((l) => `(${esc(l)}) Tj T*`).join(' ')} ET`);
    objects.push(Buffer.concat([Buffer.from(`<< /Length ${stream.length} >>\nstream\n`), stream, Buffer.from('\nendstream')]));
    const contentId = objects.length;
    objects.push(Buffer.from(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${contentId} 0 R /Resources << /Font << /F1 3 0 R >> >> >>`));
    kids.push(objects.length);
  }
  objects[1] = Buffer.from(`<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(' ')}] /Count ${kids.length} >>`);
  let out = Buffer.from('%PDF-1.4\n');
  const offsets: number[] = [];
  objects.forEach((obj, i) => {
    offsets.push(out.length);
    out = Buffer.concat([out, Buffer.from(`${i + 1} 0 obj\n`), obj as Buffer, Buffer.from('\nendobj\n')]);
  });
  const xref = out.length;
  const table = offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('');
  return Buffer.concat([
    out,
    Buffer.from(`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${table}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`),
  ]);
}

export async function makeEpub(title: string, chapters: string[], extra: Record<string, string> = {}): Promise<Buffer> {
  const zip = new JSZip();
  zip.file('mimetype', 'application/epub+zip');
  zip.file('META-INF/container.xml', '<container><rootfiles><rootfile full-path="OEBPS/content.opf"/></rootfiles></container>');
  const items = chapters.map((_, i) => `<item id="c${i}" href="text/ch%20${i}.xhtml" media-type="application/xhtml+xml"/>`).join('');
  const refs = chapters.map((_, i) => `<itemref idref="c${i}"/>`).join('');
  zip.file('OEBPS/content.opf', `<package><metadata><dc:title>${title}</dc:title></metadata><manifest>${items}</manifest><spine>${refs}</spine></package>`);
  chapters.forEach((html, i) => zip.file(`OEBPS/text/ch ${i}.xhtml`, `<html><body>${html}</body></html>`));
  for (const [path, content] of Object.entries(extra)) zip.file(path, content);
  return zip.generateAsync({ type: 'nodebuffer' });
}
