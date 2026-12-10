// Whole-app tests: the real server on a local port, with a stand-in for
// ElevenLabs and a local web server for link imports.
import assert from 'node:assert/strict';
import { readdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { boot, GOOD_KEY, makeEpub, makePdf, webServer, type Booted } from './helpers.ts';
import { createVoiceKit, healthUrl, type VoiceServerConnection } from '../server/voiceKit.ts';

interface Imported { status: number; title?: string; text?: string; error?: string }

const TEXT = `${'This sentence is here to be read aloud by the voice. '.repeat(60)}\n\nA closing paragraph ends it.`;

async function addDoc(app: Booted, text = TEXT, title = 'Sample'): Promise<string> {
  const res = await app.json('POST', '/api/docs/text', { title, text });
  assert.equal(res.status, 201);
  return ((await res.json()) as { id: string }).id;
}
async function saveKey(app: Booted): Promise<void> {
  assert.equal((await app.json('PUT', '/api/settings', { elevenlabsApiKey: GOOD_KEY })).status, 204);
}
const speech = (app: Booted, id: string, chunk: number, voiceId = 'myclone') => app.json('POST', `/api/docs/${id}/speech`, { chunk, voiceId });

test('with no password the app is open, and the library works end to end', async () => {
  const app = await boot();
  try {
    assert.deepEqual(await (await app.call('/api/session')).json(), { authenticated: true, required: false });
    assert.deepEqual(await (await app.call('/api/health')).json(), { ok: true, provider: null, auth: false });

    const id = await addDoc(app, TEXT, '  My   title\n');
    const list = (await (await app.call('/api/docs')).json()) as { docs: Array<{ id: string; title: string; chars: number; position: number }> };
    assert.equal(list.docs.length, 1);
    assert.equal(list.docs[0]!.title, 'My title');

    const opened = (await (await app.call(`/api/docs/${id}`)).json()) as { doc: { text: string }; chunks: Array<{ start: number; end: number }> };
    assert.ok(opened.chunks.length >= 2);
    assert.equal(opened.doc.text.slice(opened.chunks[0]!.start, opened.chunks[0]!.start + 4), 'This');

    // Position saves, and a value past the end is clamped to the end.
    assert.equal((await app.json('PATCH', `/api/docs/${id}`, { position: 120 })).status, 204);
    assert.equal((await app.json('PATCH', `/api/docs/${id}`, { position: 99_999_999 })).status, 204);
    const after = (await (await app.call('/api/docs')).json()) as typeof list;
    assert.equal(after.docs[0]!.position, after.docs[0]!.chars);
    assert.equal((await app.json('PATCH', `/api/docs/${id}`, { position: -5 })).status, 404);

    assert.equal((await app.json('PATCH', `/api/docs/${id}`, { title: 'Renamed' })).status, 204);
    assert.equal(((await (await app.call(`/api/docs/${id}`)).json()) as { doc: { title: string } }).doc.title, 'Renamed');

    assert.equal((await app.call(`/api/docs/${id}`, { method: 'DELETE' })).status, 204);
    assert.equal((await app.call(`/api/docs/${id}`)).status, 404);
    assert.equal((await app.call(`/api/docs/${id}`, { method: 'DELETE' })).status, 404);
    assert.equal((await app.call('/api/nope')).status, 404);
  } finally {
    await app.close();
  }
});

test('the page is served with its security policy and never cached blindly', async () => {
  const app = await boot({ production: true });
  try {
    const page = await app.call('/');
    assert.equal(page.status, 200);
    assert.match(await page.text(), /Comprosody Lite/u);
    const csp = page.headers.get('content-security-policy') ?? '';
    assert.match(csp, /default-src 'self'/u);
    assert.match(csp, /frame-ancestors 'none'/u);
    assert.equal(page.headers.get('x-content-type-options'), 'nosniff');
    assert.ok(page.headers.get('strict-transport-security'));
    assert.equal(page.headers.get('cache-control'), 'no-cache');
    for (const asset of ['/app.js', '/styles.css', '/silence.mp3']) assert.equal((await app.call(asset)).status, 200, asset);
    assert.equal((await app.call('/api/docs')).headers.get('cache-control'), 'no-store');
  } finally {
    await app.close();
  }
});

test('a password gates everything, and guessing is cut off', async () => {
  const app = await boot({ password: 'correct horse' });
  try {
    assert.deepEqual(await (await app.call('/api/session')).json(), { authenticated: false, required: true });
    for (const path of ['/api/docs', '/api/settings', '/api/voices', '/api/usage', `/api/audio/${'a'.repeat(64)}.mp3`]) {
      assert.equal((await app.call(path)).status, 401, path);
    }
    assert.equal((await app.json('POST', '/api/docs/text', { text: 'x' })).status, 401);
    assert.equal((await app.call('/api/health')).status, 200);

    for (let i = 0; i < 8; i += 1) assert.equal((await app.json('POST', '/api/login', { password: `guess ${i}` })).status, 401);
    const locked = await app.json('POST', '/api/login', { password: 'correct horse' });
    assert.equal(locked.status, 429);
    assert.ok(Number(locked.headers.get('retry-after')) > 0);
  } finally {
    await app.close();
  }

  const fresh = await boot({ password: 'correct horse' });
  try {
    const ok = await fresh.json('POST', '/api/login', { password: 'correct horse' });
    assert.equal(ok.status, 200);
    assert.match(ok.headers.get('set-cookie') ?? '', /HttpOnly; SameSite=Lax/u);
    assert.deepEqual(await (await fresh.call('/api/session')).json(), { authenticated: true, required: true });
    assert.equal((await fresh.call('/api/docs')).status, 200);
    await fresh.call('/api/logout', { method: 'POST' });
    assert.equal((await fresh.call('/api/docs')).status, 401);
  } finally {
    await fresh.close();
  }
});

test('the ElevenLabs key is checked before saving and never sent back', async () => {
  const app = await boot();
  try {
    const bad = await app.json('PUT', '/api/settings', { elevenlabsApiKey: 'sk_wrong_key_000000' });
    assert.equal(bad.status, 400);
    assert.match(((await bad.json()) as { error: string }).error, /rejected that key/u);
    assert.equal((await app.json('PUT', '/api/settings', { elevenlabsApiKey: 'has spaces in it' })).status, 400);
    assert.equal(((await (await app.call('/api/voices')).json()) as { provider: unknown }).provider, null);

    await saveKey(app);
    const settings = await (await app.call('/api/settings')).text();
    assert.ok(!settings.includes(GOOD_KEY));
    assert.match(settings, /"keyHint":"…9f3a"/u);
    assert.match(settings, /"keySource":"app"/u);

    const voices = (await (await app.call('/api/voices')).json()) as { provider: string; defaultVoiceId: string; voices: Array<{ id: string }> };
    assert.equal(voices.provider, 'elevenlabs');
    assert.equal(voices.defaultVoiceId, 'myclone'); // your clone sorts first
    await app.call('/api/voices');
    assert.equal(app.fake.state.voiceCalls, 2); // one for the key check, one list; the second list came from memory

    assert.equal((await app.json('PUT', '/api/settings', { elevenlabsVoiceId: 'stock' })).status, 204);
    assert.equal(((await (await app.call('/api/voices')).json()) as typeof voices).defaultVoiceId, 'stock');
    assert.equal((await app.json('PUT', '/api/settings', { elevenlabsVoiceId: 'bad id!' })).status, 400);
    assert.equal((await app.json('PUT', '/api/settings', { provider: 'other' })).status, 400);

    const usage = (await (await app.call('/api/usage')).json()) as { today: number; provider: { used: number; limit: number } };
    assert.equal(usage.provider.limit, 100000);
    assert.equal(usage.today, 0);

    assert.equal((await app.json('PUT', '/api/settings', { clearElevenlabsKey: true })).status, 204);
    assert.equal(((await (await app.call('/api/voices')).json()) as { provider: unknown }).provider, null);
  } finally {
    await app.close();
  }
});

test('an environment key works without any saved setting', async () => {
  const app = await boot({ env: { ELEVENLABS_API_KEY: GOOD_KEY, ELEVENLABS_VOICE_ID: 'stock' } });
  try {
    const settings = (await (await app.call('/api/settings')).json()) as { elevenlabs: { keySource: string } };
    assert.equal(settings.elevenlabs.keySource, 'server');
    const id = await addDoc(app);
    assert.equal((await app.json('POST', `/api/docs/${id}/speech`, { chunk: 0 })).status, 200); // falls back to the default voice
  } finally {
    await app.close();
  }
});

test('each passage is synthesized once, then served from disk', async () => {
  const app = await boot();
  try {
    const id = await addDoc(app);
    const none = await speech(app, id, 0);
    assert.equal(none.status, 503);
    assert.match(((await none.json()) as { error: string }).error, /ElevenLabs key in Settings/u);

    await saveKey(app);
    const first = await speech(app, id, 0);
    assert.equal(first.status, 200);
    const body = (await first.json()) as { audioUrl: string; timing: string; words: Array<{ charStart: number; start: number }>; chunk: { start: number; end: number } };
    assert.equal(body.timing, 'exact');
    assert.ok(body.words.length > 100);
    assert.equal(body.words[0]!.charStart, 0);

    const audio = await app.call(body.audioUrl);
    assert.equal(audio.status, 200);
    assert.equal(audio.headers.get('content-type'), 'audio/mpeg');
    assert.match(audio.headers.get('cache-control') ?? '', /immutable/u);
    assert.match(Buffer.from(await audio.arrayBuffer()).toString(), /^ID3-fake-audio/u);
    const ranged = await app.call(body.audioUrl, { headers: { range: 'bytes=0-3' } });
    assert.equal(ranged.status, 206);

    await speech(app, id, 0);
    assert.equal(app.fake.state.synthCalls, 1);

    // Three requests for the same new passage at once: one synthesis.
    app.fake.state.delayMs = 40;
    const burst = await Promise.all([speech(app, id, 1), speech(app, id, 1), speech(app, id, 1)]);
    assert.deepEqual(burst.map((r) => r.status), [200, 200, 200]);
    assert.equal(app.fake.state.synthCalls, 2);
    app.fake.state.delayMs = 0;

    // A different voice is a different recording.
    await speech(app, id, 0, 'stock');
    assert.equal(app.fake.state.synthCalls, 3);

    assert.equal((await speech(app, id, 9999)).status, 400);
    assert.equal((await app.json('POST', `/api/docs/${id}/speech`, { chunk: 'zero' })).status, 400);
    assert.equal((await speech(app, 'no-such-doc', 0)).status, 404);
    assert.equal((await app.call('/api/audio/../../library.db')).status, 404);
    assert.equal((await app.call(`/api/audio/${'f'.repeat(64)}.mp3`)).status, 404);

    const usage = (await (await app.call('/api/usage')).json()) as { today: number; cache: { bytes: number } };
    assert.ok(usage.today > 3000);
  } finally {
    await app.close();
  }
});

test('a missing audio file is made again instead of failing playback', async () => {
  const app = await boot();
  try {
    const id = await addDoc(app);
    await saveKey(app);
    const first = (await (await speech(app, id, 0)).json()) as { audioUrl: string };
    const audioDir = join(app.instance.cache.pathFor('x'), '..');
    for (const name of await readdir(audioDir)) if (name.endsWith('.mp3')) await unlink(join(audioDir, name));
    assert.equal((await app.call(first.audioUrl)).status, 404);
    const again = (await (await speech(app, id, 0)).json()) as { audioUrl: string };
    assert.equal(app.fake.state.synthCalls, 2);
    assert.equal((await app.call(again.audioUrl)).status, 200);
  } finally {
    await app.close();
  }
});

test('provider trouble is retried, reported clearly, and logged', async () => {
  const app = await boot();
  try {
    const id = await addDoc(app);
    await saveKey(app);

    app.fake.state.failNext = 2;
    assert.equal((await speech(app, id, 0)).status, 200);
    assert.equal(app.fake.state.synthCalls, 3);

    app.fake.state.failNext = 99;
    const down = await speech(app, id, 1);
    assert.equal(down.status, 502);
    assert.equal(((await down.json()) as { retryable: boolean }).retryable, true);
    assert.ok(app.logs.some((l) => l.startsWith('[tts] elevenlabs failed status=502')));

    app.fake.state.failNext = 0;
    app.fake.state.quotaExceeded = true;
    const quota = await speech(app, id, 1);
    assert.equal(quota.status, 402);
    const quotaBody = (await quota.json()) as { error: string; retryable: boolean };
    assert.match(quotaBody.error, /credits/u);
    assert.equal(quotaBody.retryable, false);

    // After the failure clears, the same passage works: failures are not cached.
    app.fake.state.quotaExceeded = false;
    assert.equal((await speech(app, id, 1)).status, 200);
  } finally {
    await app.close();
  }
});

test('timing falls back to estimates when alignment is unusable, and survives collapsed whitespace', async () => {
  const app = await boot();
  try {
    await saveKey(app);
    const id = await addDoc(app, 'First paragraph here.\n\nSecond paragraph follows it.');
    app.fake.state.collapseWhitespace = true;
    const exact = (await (await speech(app, id, 0)).json()) as { timing: string; words: unknown[] };
    assert.equal(exact.timing, 'exact');
    assert.equal(exact.words.length, 7);

    app.fake.state.breakAlignment = true;
    const estimated = (await (await speech(app, id, 0, 'stock')).json()) as { timing: string; words: Array<{ start: number; end: number }> };
    assert.equal(estimated.timing, 'estimated');
    assert.equal(estimated.words.length, 7);
    assert.equal(estimated.words.at(-1)!.end, 1);
  } finally {
    await app.close();
  }
});

test('a daily limit stops new synthesis but not replays', async () => {
  const app = await boot({ env: { DAILY_CHAR_LIMIT: '2500' } });
  try {
    await saveKey(app);
    const id = await addDoc(app);
    assert.equal((await speech(app, id, 0)).status, 200);
    const over = await speech(app, id, 1);
    assert.equal(over.status, 429);
    assert.match(((await over.json()) as { error: string }).error, /limit is reached/u);
    assert.equal((await speech(app, id, 0)).status, 200);
    assert.equal(app.fake.state.synthCalls, 1);
    const usage = (await (await app.call('/api/usage')).json()) as { dailyLimit: number };
    assert.equal(usage.dailyLimit, 2500);
  } finally {
    await app.close();
  }
});

test('links import through the fetcher: articles, redirects, PDFs, and failures', async () => {
  const article = `<!doctype html><html><head><meta charset="utf-8"><title>Blog | Reading Aloud</title></head><body>
    <nav><a href="/">Home</a> <a href="/tags">Tags</a></nav>
    <article><h1>Reading Aloud</h1>${'<p>Listening to a text changes how its sentences land on the ear.</p>'.repeat(14)}</article></body></html>`;
  const web = await webServer((req, res) => {
    if (req.url === '/post') return void res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(article);
    if (req.url === '/moved') return void res.writeHead(301, { location: '/post' }).end();
    if (req.url === '/latin1') return void res.writeHead(200, { 'content-type': 'text/html; charset=iso-8859-1' }).end(Buffer.from('<p>Un caf\xe9 tr\xe8s bon, servi chaud.</p>', 'latin1'));
    if (req.url === '/paper.pdf') return void res.writeHead(200, { 'content-type': 'application/pdf' }).end(makePdf([['A paper served as a PDF link.']]));
    if (req.url === '/notes.txt') return void res.writeHead(200, { 'content-type': 'text/plain' }).end('Plain notes over HTTP.');
    if (req.url === '/image') return void res.writeHead(200, { 'content-type': 'image/png' }).end(Buffer.from([0x89, 0x50]));
    if (req.url === '/paywall') return void res.writeHead(403).end('no');
    res.writeHead(404).end('missing');
  });
  const app = await boot();
  try {
    const text = async (path: string): Promise<Imported> => {
      const res = await app.json('POST', '/api/docs/url', { url: `${web.url}${path}` });
      const body = (await res.json()) as { id?: string; error?: string };
      if (!body.id) return { status: res.status, error: body.error };
      const { title, text } = ((await (await app.call(`/api/docs/${body.id}`)).json()) as { doc: { title: string; text: string } }).doc;
      return { status: res.status, title, text };
    };
    const post = await text('/post');
    assert.equal(post.status, 201);
    assert.match(post.title!, /Reading Aloud/u);
    assert.match(post.text!, /^Reading Aloud\n\nListening to a text/u);
    assert.doesNotMatch(post.text!, /Tags/u);

    assert.match((await text('/moved')).text!, /Listening to a text/u);
    assert.equal((await text('/latin1')).text, 'Un café très bon, servi chaud.');
    assert.equal((await text('/paper.pdf')).text, 'A paper served as a PDF link.');
    assert.equal((await text('/notes.txt')).text, 'Plain notes over HTTP.');

    assert.deepEqual(await text('/image'), { status: 415, error: 'That link is not a web page, PDF, or text file' });
    assert.match((await text('/paywall')).error!, /blocks automated readers/u);
    assert.match((await text('/nowhere')).error!, /not found/u);
    assert.equal((await app.json('POST', '/api/docs/url', { url: 'not a link at all' })).status, 400);
    assert.equal((await app.json('POST', '/api/docs/url', { url: '' })).status, 400);
  } finally {
    await app.close();
    await web.close();
  }
});

test('link import refuses private addresses in normal operation', async () => {
  const app = await boot({ allowPrivateNetwork: false });
  try {
    for (const url of ['http://127.0.0.1:3000/', 'http://169.254.169.254/latest/meta-data/', 'http://localhost/', 'http://[::1]/', 'http://service.railway.internal/']) {
      const res = await app.json('POST', '/api/docs/url', { url });
      assert.equal(res.status, 400, url);
      assert.equal(((await res.json()) as { error: string }).error, 'That address is not public');
    }
    // The Qwen server address gets the same treatment.
    assert.equal((await app.json('PUT', '/api/settings', { provider: 'qwen', qwenUrl: 'http://example.com/tts' })).status, 400);
    assert.equal((await app.json('PUT', '/api/settings', { provider: 'qwen', qwenUrl: 'https://127.0.0.1/tts' })).status, 204);
    const id = await addDoc(app);
    const res = await app.json('POST', `/api/docs/${id}/speech`, { chunk: 0 });
    assert.equal(res.status, 400);
    assert.match(((await res.json()) as { error: string }).error, /public https address/u);
  } finally {
    await app.close();
  }
});

test('the Qwen provider plays audio from a voice server, with estimated timing', async () => {
  let seen: { text: string; voice: string; auth: string | undefined } | undefined;
  let fail = 1;
  const voiceServer = await webServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      if (fail > 0) { fail -= 1; return void res.writeHead(503).end(); }
      seen = { ...(JSON.parse(raw) as { text: string; voice: string }), auth: req.headers.authorization };
      res.writeHead(200, { 'content-type': 'audio/wav' }).end(Buffer.from('RIFF-fake-wav'));
    });
  });
  const app = await boot();
  try {
    assert.equal((await app.json('PUT', '/api/settings', { provider: 'qwen', qwenUrl: `${voiceServer.url}/tts`, qwenToken: 'tok_12345678', qwenVoiceId: 'zach' })).status, 204);
    const voices = (await (await app.call('/api/voices')).json()) as { provider: string; defaultVoiceId: string };
    assert.deepEqual([voices.provider, voices.defaultVoiceId], ['qwen', 'zach']);
    const id = await addDoc(app, 'Read this in my own voice.');
    const res = await app.json('POST', `/api/docs/${id}/speech`, { chunk: 0, voiceId: 'zach' });
    assert.equal(res.status, 200); // the first 503 was retried
    const body = (await res.json()) as { timing: string; audioUrl: string; words: unknown[] };
    assert.equal(body.timing, 'estimated');
    assert.equal(body.words.length, 6);
    assert.match(body.audioUrl, /\.wav$/u);
    assert.deepEqual(seen, { text: 'Read this in my own voice.', voice: 'zach', auth: 'Bearer tok_12345678' });
    assert.equal((await app.call(body.audioUrl)).headers.get('content-type'), 'audio/wav');
    const settings = await (await app.call('/api/settings')).text();
    assert.ok(!settings.includes('tok_12345678'));
  } finally {
    await app.close();
    await voiceServer.close();
  }
});

test('files import by type; anything else is refused with a reason', async () => {
  const app = await boot();
  try {
    const upload = async (name: string, body: Buffer): Promise<Imported> => {
      const res = await app.call(`/api/docs/file?name=${encodeURIComponent(name)}`, { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: new Uint8Array(body) });
      const out = (await res.json()) as { id?: string; error?: string };
      if (!out.id) return { status: res.status, error: out.error };
      const { title, text } = ((await (await app.call(`/api/docs/${out.id}`)).json()) as { doc: { title: string; text: string } }).doc;
      return { status: res.status, title, text };
    };
    assert.deepEqual(await upload('notes.txt', Buffer.from('Some plain notes.')), { status: 201, title: 'notes', text: 'Some plain notes.' });
    assert.equal((await upload('paper.pdf', makePdf([['First page text.'], ['Second page text.']]))).text, 'First page text.\n\nSecond page text.');
    assert.equal((await upload('mislabeled.txt', makePdf([['Detected by its header.']]))).text, 'Detected by its header.');
    assert.equal((await upload('book.epub', await makeEpub('Tiny Book', ['<p>Chapter text.</p>']))).title, 'Tiny Book');

    assert.equal((await upload('photo.png', Buffer.from([0x89, 0x50, 0x4e, 0x47]))).status, 415);
    assert.equal((await upload('blob.txt', Buffer.from([1, 0, 2, 0, 0]))).status, 415);
    assert.equal((await upload('empty.txt', Buffer.alloc(0))).status, 400);
    assert.match((await upload('scan.pdf', makePdf([[]]))).error!, /no text layer/u);
    assert.match((await upload('symbols.txt', Buffer.from('*** --- ***'))).error!, /no readable words/u);
    const big = await app.call('/api/docs/file?name=huge.txt', { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: new Uint8Array(41 * 1024 * 1024).fill(97) });
    assert.equal(big.status, 413);
  } finally {
    await app.close();
  }
});

test('bad input gets a clear refusal, not a crash', async () => {
  const app = await boot();
  try {
    const malformed = await app.call('/api/docs/text', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"text": ' });
    assert.equal(malformed.status, 400);
    assert.equal((await app.json('POST', '/api/docs/text', { text: '   ' })).status, 400);
    assert.equal((await app.json('POST', '/api/docs/text', { text: 12 })).status, 400);
    const huge = await app.call('/api/docs/text', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: 'x'.repeat(13 * 1024 * 1024) }) });
    assert.equal(huge.status, 413);

    // Another site cannot drive the API from a visitor's browser.
    const cross = await app.json('POST', '/api/docs/text', { text: 'Injected text' }, { 'sec-fetch-site': 'cross-site' });
    assert.equal(cross.status, 403);
    assert.equal((await app.json('POST', '/api/docs/text', { text: 'Same origin text' }, { 'sec-fetch-site': 'same-origin' })).status, 201);
    assert.equal(app.logs.filter((l) => l.startsWith('[error]')).length, 0);
  } finally {
    await app.close();
  }
});

test('a text longer than the limit is kept up to a paragraph break, and says so', async () => {
  const app = await boot();
  try {
    const paragraph = `${'Every word of this long book counts toward the limit. '.repeat(40)}`.trim();
    const res = await app.json('POST', '/api/docs/text', { title: 'Very long', text: Array.from({ length: 1000 }, () => paragraph).join('\n\n') });
    assert.equal(res.status, 201);
    const { id, truncated } = (await res.json()) as { id: string; truncated: boolean };
    assert.equal(truncated, true);
    const { doc, chunks } = (await (await app.call(`/api/docs/${id}`)).json()) as { doc: { text: string }; chunks: unknown[] };
    assert.ok(doc.text.length <= 2_000_000 && doc.text.length > 1_900_000);
    assert.match(doc.text, /limit\.$/u);
    assert.ok(chunks.length > 1000);
    const short = (await (await app.json('POST', '/api/docs/text', { text: 'A short one.' })).json()) as { truncated: boolean };
    assert.equal(short.truncated, false);
  } finally {
    await app.close();
  }
});

test('imports are capped per address', async () => {
  const app = await boot();
  try {
    for (let i = 0; i < 60; i += 1) assert.equal((await app.json('POST', '/api/docs/text', { text: `Document number ${i}.` })).status, 201);
    const over = await app.json('POST', '/api/docs/text', { text: 'One too many.' });
    assert.equal(over.status, 429);
    assert.match(((await over.json()) as { error: string }).error, /Too many imports/u);
    assert.equal(((await (await app.call('/api/docs')).json()) as { docs: unknown[] }).docs.length, 60);
  } finally {
    await app.close();
  }
});

test('data survives a restart on the same volume', async () => {
  const app = await boot();
  const dataDir = join(app.instance.cache.pathFor('x'), '..', '..');
  const id = await addDoc(app);
  await saveKey(app);
  await app.json('PATCH', `/api/docs/${id}`, { position: 321 });
  const first = (await (await speech(app, id, 0)).json()) as { audioUrl: string };
  // Stop the server but keep the directory, then start a new instance on it.
  app.instance.close();
  const { createApp } = await import('../server/app.ts');
  const reopened = createApp({ dataDir, env: {}, fetchImpl: app.fake.fetchImpl, log: () => {}, sleep: async () => {} });
  try {
    const doc = reopened.library.get(id)!;
    assert.equal(doc.position, 321);
    assert.equal(reopened.providerId(), 'elevenlabs'); // the saved key is still there
    assert.ok(await reopened.cache.get(first.audioUrl.split('/').pop()!.split('.')[0]!));
  } finally {
    reopened.close();
    await app.close().catch(() => {});
  }
});

// ---------- Voice kit: the owner's computer serving the Qwen voice ----------

async function kitDir(): Promise<string> {
  const { mkdtemp, writeFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const dir = await mkdtemp(join(tmpdir(), 'voice-kit-'));
  await writeFile(join(dir, 'ref.wav'), Buffer.from('RIFF-reference-recording'));
  await writeFile(join(dir, 'ref.txt'), 'The words spoken in the recording.');
  return dir;
}

/** Stands in for legion/qwen_voice_server.py. */
async function fakeVoiceServer() {
  const calls: Array<{ text: string; auth?: string }> = [];
  const server = await webServer((req, res) => {
    if (req.url === '/health') return void res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      if (req.headers.authorization !== 'Bearer tok_abcdefgh') return void res.writeHead(401).end();
      const { text } = JSON.parse(raw) as { text: string };
      calls.push({ text, auth: req.headers.authorization });
      // One piece per sentence, three seconds each.
      const segments: Array<[number, number]> = [];
      let seconds = 0;
      for (const m of text.matchAll(/[^.!?]+[.!?]+\s*/gu)) segments.push([m.index + m[0].length, (seconds += 3)]);
      res.writeHead(200, { 'content-type': 'audio/mpeg', 'x-segments': JSON.stringify(segments) }).end(Buffer.from('ID3-voice-server-audio'));
    });
  });
  return { ...server, calls };
}

test('without a kit key, or without a recording, the voice kit does not exist', async () => {
  const none = await boot();
  const noFiles = await boot({ env: { VOICE_KIT_KEY: 'kit_key_12345678' }, voiceKitDir: join(import.meta.dirname, 'no-such-folder') });
  try {
    for (const app of [none, noFiles]) {
      assert.equal((await app.call('/api/voice-kit/ref.wav', { headers: { authorization: 'Bearer kit_key_12345678' } })).status, 404);
      assert.equal((await app.json('POST', '/api/voice-kit/register', { url: 'https://x.example/tts', token: 'tok_abcdefgh' }, { authorization: 'Bearer kit_key_12345678' })).status, 404);
    }
  } finally {
    await none.close();
    await noFiles.close();
  }
});

test('the voice kit hands out the recording and connects a voice server, by key', async () => {
  const dir = await kitDir();
  const voice = await fakeVoiceServer();
  // A sign-in password does not gate the kit; its own key does.
  const app = await boot({ env: { VOICE_KIT_KEY: 'kit_key_12345678' }, voiceKitDir: dir, password: 'reader pw' });
  const kit = { authorization: 'Bearer kit_key_12345678' };
  try {
    assert.equal((await app.call('/api/voice-kit/ref.wav')).status, 401);
    assert.equal((await app.call('/api/voice-kit/ref.wav', { headers: { authorization: 'Bearer wrong_key_000000' } })).status, 401);
    const wav = await app.call('/api/voice-kit/ref.wav', { headers: kit });
    assert.equal(wav.status, 200);
    assert.equal(wav.headers.get('content-type'), 'audio/wav');
    assert.equal(Buffer.from(await wav.arrayBuffer()).toString(), 'RIFF-reference-recording');
    assert.equal(await (await app.call('/api/voice-kit/ref.txt', { headers: kit })).text(), 'The words spoken in the recording.');
    assert.equal((await app.call('/api/voice-kit/library.db', { headers: kit })).status, 404);

    // Registration is refused until the address really answers.
    assert.equal((await app.json('POST', '/api/voice-kit/register', { url: 'http://127.0.0.1:9/tts', token: 'tok_abcdefgh' }, kit)).status, 502);
    assert.equal((await app.json('POST', '/api/voice-kit/register', { url: `${voice.url}/tts`, token: 'short' }, kit)).status, 400);
    assert.equal((await app.json('POST', '/api/voice-kit/register', { url: 'not a url', token: 'tok_abcdefgh' }, kit)).status, 400);
    assert.equal((await app.json('POST', '/api/voice-kit/register', { url: `${voice.url}/tts`, token: 'tok_abcdefgh' })).status, 401);
    const ok = await app.json('POST', '/api/voice-kit/register', { url: `${voice.url}/tts`, token: 'tok_abcdefgh', model: 'Qwen3-TTS-12Hz-1.7B-Base', device: 'NVIDIA RTX 4070 (8 GB)', voice: 'zach-1a2b3c4d' }, kit);
    assert.equal(ok.status, 200);
    assert.ok(app.logs.some((l) => l.includes('voice server connected: Qwen3-TTS-12Hz-1.7B-Base')));

    // The app now reads with that server.
    await app.json('POST', '/api/login', { password: 'reader pw' });
    const settings = (await (await app.call('/api/settings')).json()) as { provider: string; qwen: { url: string; model: string; device: string; tokenSet: boolean } };
    assert.equal(settings.provider, 'qwen');
    assert.equal(settings.qwen.model, 'Qwen3-TTS-12Hz-1.7B-Base');
    assert.ok(!JSON.stringify(settings).includes('tok_abcdefgh'));
    const voices = (await (await app.call('/api/voices')).json()) as { provider: string; defaultVoiceId: string };
    assert.deepEqual([voices.provider, voices.defaultVoiceId], ['qwen', 'zach-1a2b3c4d']);
    const status = (await (await app.call('/api/voice-status')).json()) as { online: boolean; configured: boolean; device: string };
    assert.deepEqual([status.configured, status.online, status.device], [true, true, 'NVIDIA RTX 4070 (8 GB)']);

    // Passages are shorter for a home GPU, and each word is timed within its sentence.
    const id = await addDoc(app, Array.from({ length: 90 }, (_, i) => `Sentence number ${i + 1} is here to be read aloud by the voice.`).join(' '));
    const { chunks } = (await (await app.call(`/api/docs/${id}`)).json()) as { chunks: Array<{ start: number; end: number }> };
    assert.ok(chunks.length >= 5);
    for (const c of chunks) assert.ok(c.end - c.start <= 700);
    const res = await app.json('POST', `/api/docs/${id}/speech`, { chunk: 0, start: chunks[0]!.start });
    assert.equal(res.status, 200);
    const speech = (await res.json()) as { timing: string; audioUrl: string; words: Array<{ start: number; end: number }> };
    assert.equal(speech.timing, 'exact');
    assert.equal(speech.words[0]!.start, 0);
    assert.ok(speech.words.at(-1)!.end > 20);
    assert.match(speech.audioUrl, /\.mp3$/u);
    assert.equal(voice.calls.length, 1);
    assert.equal(voice.calls[0]!.auth, 'Bearer tok_abcdefgh');

    // A page that still holds the old passage list is told to reload.
    const stale = await app.json('POST', `/api/docs/${id}/speech`, { chunk: 1, start: 99999 });
    assert.equal(stale.status, 409);
    assert.equal((await app.json('POST', `/api/docs/${id}/speech`, { chunk: 1, start: chunks[1]!.start })).status, 200);

    // A new tunnel address after a restart keeps the audio already made.
    const again = await app.json('POST', '/api/voice-kit/register', { url: `${voice.url}/tts?restarted=1`, token: 'tok_abcdefgh', model: 'Qwen3-TTS-12Hz-1.7B-Base', voice: 'zach-1a2b3c4d' }, kit);
    assert.equal(again.status, 200);
    assert.equal((await app.json('POST', `/api/docs/${id}/speech`, { chunk: 0, start: chunks[0]!.start })).status, 200);
    assert.equal(voice.calls.length, 2); // still only the two passages made above

    // When the computer is off: a clear status, a retryable error, no crash.
    await voice.close();
    const down = (await (await app.call('/api/voice-status')).json()) as { online: boolean; configured: boolean };
    assert.deepEqual([down.configured, down.online], [true, false]);
    const failed = await app.json('POST', `/api/docs/${id}/speech`, { chunk: 2, start: chunks[2]!.start });
    assert.equal(failed.status, 502);
    const body = (await failed.json()) as { error: string; retryable: boolean };
    assert.match(body.error, /not answering/u);
    assert.equal(body.retryable, true);
    // Passages already heard still play from the saved audio.
    assert.equal((await app.json('POST', `/api/docs/${id}/speech`, { chunk: 0, start: chunks[0]!.start })).status, 200);
  } finally {
    await app.close();
    await voice.close().catch(() => {});
  }
});

test('the status endpoint answers for either provider', async () => {
  const app = await boot();
  try {
    assert.deepEqual(await (await app.call('/api/voice-status')).json(), { provider: 'elevenlabs', configured: false, online: false });
    assert.deepEqual(await (await app.call('/api/voice-status?provider=qwen')).json(), { provider: 'qwen', configured: false, online: false });
    await saveKey(app);
    assert.deepEqual(await (await app.call('/api/voice-status')).json(), { provider: 'elevenlabs', configured: true, online: true });
  } finally {
    await app.close();
  }
});

test('the voice kit works on its own inside another app, which decides what a connection means', async () => {
  const { default: express } = await import('express');
  const dir = await kitDir();
  const voice = await fakeVoiceServer();
  const connections: VoiceServerConnection[] = [];
  const host = express();
  const kit = createVoiceKit({
    key: 'kit_key_12345678',
    dir,
    clientOf: () => 'one-caller',
    now: () => Date.parse('2026-01-02T03:04:05Z'),
    allowPrivateNetwork: true,
    connect: (connection) => connections.push(connection),
  });
  assert.equal(kit.ready, true);
  host.use('/api/voice-kit', kit.router);
  // The host's own sign-in wall comes after the kit, as in an app with accounts.
  host.use('/api', (_req, res) => void res.status(401).json({ error: 'Sign in first' }));
  host.use((err: { status?: number; message: string }, _req: unknown, res: { status: (n: number) => { json: (b: unknown) => void } }, _next: unknown) => {
    res.status(err.status ?? 500).json({ error: err.message });
  });
  const server = await webServer(host);
  const headers = { authorization: 'Bearer kit_key_12345678', 'content-type': 'application/json' };
  try {
    assert.equal((await fetch(`${server.url}/api/docs`)).status, 401);
    assert.equal((await fetch(`${server.url}/api/voice-kit/ref.txt`)).status, 401);
    assert.equal(await (await fetch(`${server.url}/api/voice-kit/ref.txt`, { headers })).text(), 'The words spoken in the recording.');

    const refused = await fetch(`${server.url}/api/voice-kit/register`, { method: 'POST', headers, body: JSON.stringify({ url: 'http://127.0.0.1:9/tts', token: 'tok_abcdefgh' }) });
    assert.equal(refused.status, 502);
    assert.equal(connections.length, 0);

    const ok = await fetch(`${server.url}/api/voice-kit/register`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ url: `${voice.url}/tts`, token: 'tok_abcdefgh', model: 'Qwen3-TTS-12Hz-1.7B-Base', device: 'RTX <script>', voice: 'my-voice-1a2b3c4d' }),
    });
    assert.equal(ok.status, 200);
    assert.deepEqual(connections, [{
      url: `${voice.url}/tts`,
      token: 'tok_abcdefgh',
      voice: 'my-voice-1a2b3c4d',
      model: 'Qwen3-TTS-12Hz-1.7B-Base',
      device: 'RTX script',
      connectedAt: '2026-01-02T03:04:05.000Z',
    }]);
  } finally {
    await server.close();
    await voice.close();
  }
});

test('the status address sits beside the speech address, whatever its path', () => {
  assert.equal(healthUrl(new URL('https://box.example.ts.net/tts')).toString(), 'https://box.example.ts.net/health');
  assert.equal(healthUrl(new URL('https://box.example.ts.net/voice/tts/?x=1')).toString(), 'https://box.example.ts.net/voice/health');
  assert.equal(healthUrl(new URL('https://box.example.ts.net/')).toString(), 'https://box.example.ts.net/health');
});
