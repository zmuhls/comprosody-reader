import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm, unlink, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createAudioCache } from '../server/cache.ts';
import { chunkText } from '../server/chunk.ts';
import { capText, cleanText, decodeBody, ExtractError, extractEpub, extractHtml, extractPdf, extractTextFile, htmlToText, unwrapHardWrapped } from '../server/extract.ts';
import { createRateLimiter, createSemaphore } from '../server/limits.ts';
import { guardedLookup, isPrivateAddress, NetError, safeGet, safeRequest } from '../server/net.ts';
import { alignWords, createElevenLabsProvider, errorFromResponse, parseAlignment } from '../server/tts/elevenlabs.ts';
import { providerFromConfig, resolveConfig } from '../server/tts/index.ts';
import { estimateWordTiming, TtsError, withRetry } from '../server/tts/types.ts';
import { fakeElevenLabs, GOOD_KEY, makeEpub, makePdf, webServer } from './helpers.ts';

const noSleep = async () => {};

// ---------- Chunking ----------

test('chunks cover every word exactly once, within the size limit', () => {
  const para = 'One sentence here. Another follows, with a comma! A third? ';
  const text = `${para.repeat(60)}\n\n${'word '.repeat(900)}`;
  const chunks = chunkText(text, 500);
  assert.ok(chunks.length > 3);
  const joined = chunks.map((c) => text.slice(c.start, c.end)).join(' ');
  assert.deepEqual(joined.split(/\s+/u), text.trim().split(/\s+/u));
  for (const c of chunks) assert.ok(c.end - c.start <= 500);
  for (let i = 1; i < chunks.length; i += 1) assert.ok(chunks[i]!.start >= chunks[i - 1]!.end);
  assert.deepEqual(chunks.map((c) => c.index), chunks.map((_, i) => i));
});

test('chunks prefer sentence boundaries', () => {
  const text = 'Alpha beta gamma. '.repeat(40);
  for (const c of chunkText(text, 200)) assert.match(text.slice(c.start, c.end), /\.$/u);
});

test('a stretch with nothing to pronounce is not sent for synthesis', () => {
  const text = `Real words first.\n\n${'* * * '.repeat(12)}\n\nAnd real words after.`;
  const chunks = chunkText(text, 60);
  assert.ok(chunks.length >= 2);
  for (const c of chunks) assert.match(text.slice(c.start, c.end), /[a-z]/iu);
  assert.deepEqual(chunkText('*** --- ***'), []);
});

// ---------- Alignment ----------

const perChar = (s: string) => {
  const chars = [...s];
  return {
    characters: chars,
    character_start_times_seconds: chars.map((_, i) => i * 0.1),
    character_end_times_seconds: chars.map((_, i) => i * 0.1 + 0.1),
  };
};

test('character alignment collapses onto words', () => {
  const text = 'Hi there, you.';
  const words = alignWords(text, parseAlignment(perChar(text))!)!;
  assert.deepEqual(words.map((w) => text.slice(w.charStart, w.charEnd)), ['Hi', 'there,', 'you.']);
  assert.ok(Math.abs(words[1]!.start - 0.3) < 1e-9);
  assert.ok(Math.abs(words[1]!.end - 0.9) < 1e-9);
});

test('alignment survives a provider that collapses line breaks and spaces', () => {
  const text = 'First line.\n\nSecond   line here.';
  const words = alignWords(text, parseAlignment(perChar('First line. Second line here.'))!)!;
  assert.equal(words.length, 5);
  assert.equal(text.slice(words[2]!.charStart, words[2]!.charEnd), 'Second');
  for (let i = 1; i < words.length; i += 1) assert.ok(words[i]!.start >= words[i - 1]!.end - 1e-9);
});

test('alignment that differs from the text is refused, not trusted', () => {
  assert.equal(alignWords('Hello world', parseAlignment(perChar('Hello wurld'))!), null);
  assert.equal(alignWords('Hello world', parseAlignment(perChar('Hello world and more'))!), null);
  assert.equal(parseAlignment({ characters: ['a'], character_start_times_seconds: [1], character_end_times_seconds: [0] }), null);
  assert.equal(parseAlignment(null), null);
});

test('estimated timing spans 0..1 in order', () => {
  const w = estimateWordTiming('A short line. Then more words, here.');
  assert.equal(w[0]!.start, 0);
  assert.equal(w.at(-1)!.end, 1);
  for (let i = 1; i < w.length; i += 1) assert.ok(w[i]!.start >= w[i - 1]!.start);
});

// ---------- ElevenLabs provider ----------

function provider(fake: ReturnType<typeof fakeElevenLabs>, extra: Record<string, unknown> = {}) {
  return createElevenLabsProvider({ apiKey: GOOD_KEY, fetchImpl: fake.fetchImpl, sleep: noSleep, ...extra });
}

test('synthesis calls the timed endpoint and returns exact word timing', async () => {
  const fake = fakeElevenLabs();
  let calledUrl = '';
  const p = createElevenLabsProvider({
    apiKey: GOOD_KEY,
    sleep: noSleep,
    fetchImpl: (input, init) => {
      calledUrl = String(input);
      return fake.fetchImpl(input, init);
    },
  });
  const result = await p.synthesize('Read me now.', 'voice_1');
  assert.match(calledUrl, /\/v1\/text-to-speech\/voice_1\/with-timestamps\?output_format=mp3_44100_128/u);
  assert.equal(result.timing, 'exact');
  assert.equal(result.words.length, 3);
  assert.equal(result.mimeType, 'audio/mpeg');
});

test('unusable alignment keeps the audio and falls back to estimated timing', async () => {
  const fake = fakeElevenLabs();
  fake.state.breakAlignment = true;
  const logs: string[] = [];
  const result = await provider(fake, { log: (l: string) => logs.push(l) }).synthesize('Some words to speak aloud.', 'v');
  assert.equal(result.timing, 'estimated');
  assert.equal(result.words.length, 5);
  assert.ok(result.audio.byteLength > 0);
  assert.equal(logs.length, 1);
});

test('a provider outage is retried; a spent quota is not', async () => {
  const fake = fakeElevenLabs();
  fake.state.failNext = 2;
  const ok = await provider(fake).synthesize('Retry until it works.', 'v');
  assert.equal(ok.timing, 'exact');
  assert.equal(fake.state.synthCalls, 3);

  fake.state.failNext = 5;
  await assert.rejects(provider(fake).synthesize('Still down.', 'v'), (e: TtsError) => e.retryable && e.status === 502);

  fake.state.failNext = 0;
  fake.state.quotaExceeded = true;
  const before = fake.state.synthCalls;
  await assert.rejects(provider(fake).synthesize('No credits.', 'v'), (e: TtsError) => e.status === 402 && !e.retryable && /credits/u.test(e.message));
  assert.equal(fake.state.synthCalls, before + 1);
});

test('a dropped connection is retried', async () => {
  const fake = fakeElevenLabs();
  let calls = 0;
  const p = createElevenLabsProvider({
    apiKey: GOOD_KEY,
    sleep: noSleep,
    fetchImpl: (input, init) => {
      calls += 1;
      if (calls === 1) throw new TypeError('fetch failed');
      return fake.fetchImpl(input, init);
    },
  });
  assert.equal((await p.synthesize('Hello again.', 'v')).words.length, 2);
  assert.equal(calls, 2);
});

test('error responses become messages a reader can act on', () => {
  // Shapes recorded from the live API: a bad key is HTTP 400, a missing one 401.
  const badKey = { detail: { type: 'authentication_error', code: 'invalid_api_key', message: 'API key is invalid.', status: 'invalid_api_key', param: 'api_key' } };
  const noKey = { detail: { type: 'authentication_error', code: 'unauthorized', message: 'Neither authorization header nor xi-api-key received.', status: 'needs_authorization' } };
  for (const [status, body] of [[400, badKey], [401, noKey], [401, {}], [403, undefined]] as const) {
    const e = errorFromResponse(status, body);
    assert.match(e.message, /rejected the API key/u);
    assert.equal(e.retryable, false);
  }
  assert.equal(errorFromResponse(401, { detail: { status: 'quota_exceeded', type: 'authentication_error' } }).status, 402);
  assert.match(errorFromResponse(401, { detail: { status: 'missing_permissions' } }).message, /permission/u);
  assert.match(errorFromResponse(400, { detail: { code: 'voice_not_found' } }).message, /voice/u);
  assert.match(errorFromResponse(404, {}).message, /voice/u);
  assert.equal(errorFromResponse(429, {}).retryable, true);
  assert.equal(errorFromResponse(400, { detail: { status: 'too_many_concurrent_requests' } }).retryable, true);
  assert.equal(errorFromResponse(503, undefined).retryable, true);
  // Anything unrecognised passes the provider's own words along, trimmed.
  const other = errorFromResponse(422, { detail: { status: 'max_character_limit_exceeded', message: `Text is   too long. ${'x'.repeat(400)}` } });
  assert.equal(other.retryable, false);
  assert.match(other.message, /^ElevenLabs refused this passage: Text is too long\. x+$/u);
  assert.ok(other.message.length < 230);
  assert.match(errorFromResponse(422, { detail: [{ msg: 'bad' }] }).message, /\(422\)/u);
});

test('the voice list follows every page and puts clones first', async () => {
  const fake = fakeElevenLabs();
  fake.state.voicePages = 3;
  const voices = await provider(fake).listVoices();
  assert.equal(fake.state.voiceCalls, 3);
  assert.equal(voices.length, 4);
  assert.equal(voices[0]!.id, 'myclone');
});

test('a wrong key fails without retrying', async () => {
  const fake = fakeElevenLabs();
  const p = createElevenLabsProvider({ apiKey: 'sk_wrong_key_0000', fetchImpl: fake.fetchImpl, sleep: noSleep });
  await assert.rejects(p.listVoices(), (e: TtsError) => !e.retryable);
  assert.equal(await p.usage!(), null);
});

test('quota comes back as used, limit and reset date', async () => {
  const usage = await provider(fakeElevenLabs()).usage!();
  assert.deepEqual(usage, { used: 1234, limit: 100000, resetsAt: new Date(1800000000 * 1000).toISOString() });
});

test('withRetry stops at its limit and honours a requested wait', async () => {
  const waits: number[] = [];
  let attempts = 0;
  await assert.rejects(
    withRetry(async () => {
      attempts += 1;
      const e = new TtsError(429, 'busy', true);
      e.retryAfterMs = 3000;
      throw e;
    }, { retries: 2, sleep: async (ms) => void waits.push(ms) }),
  );
  assert.equal(attempts, 3);
  assert.deepEqual(waits, [3000, 3000]);
});

// ---------- Settings precedence ----------

test('settings saved in the app override environment variables', () => {
  const env = { ELEVENLABS_API_KEY: 'env_key_123456', ELEVENLABS_VOICE_ID: 'envvoice' } as NodeJS.ProcessEnv;
  const saved: Record<string, string> = { elevenlabsApiKey: 'app_key_abcdef' };
  const config = resolveConfig((k) => saved[k], env);
  assert.equal(config.elevenlabsApiKey, 'app_key_abcdef');
  assert.equal(config.elevenlabsVoiceId, 'envvoice');
  assert.equal(config.provider, 'elevenlabs');
  assert.equal(providerFromConfig(resolveConfig(() => undefined, {})), null);
  assert.equal(providerFromConfig(resolveConfig((k) => ({ provider: 'qwen' } as Record<string, string>)[k], {})), null);
});

// ---------- Text clean-up ----------

test('html becomes paragraphs; noise is dropped', () => {
  assert.equal(htmlToText('<p>One <b>two</b></p><p>Three</p><script>x()</script>'), 'One two\n\nThree');
  assert.equal(htmlToText('<p>A claim.<sup>[12]</sup> More<sup>2</sup> text x<sup>2</sup>y.</p>'), 'A claim. More text xy.');
  assert.equal(htmlToText('<table><tr><td>a</td><td>b</td></tr></table>'), 'a b');
  assert.equal(htmlToText('<h2>Title<span class="mw-editsection">[edit]</span></h2><p>Body</p>'), 'Title\n\nBody');
});

test('html whitespace follows html rules, not the source layout', () => {
  // Line breaks in the source mean nothing; <br> and blocks do.
  assert.equal(htmlToText('<p>A sentence that\nwas wrapped in\n   the source.</p>'), 'A sentence that was wrapped in the source.');
  assert.equal(htmlToText('line one<br>line two'), 'line one\nline two');
  assert.equal(htmlToText('November 2022<p>In the books I read.</p>after'), 'November 2022\n\nIn the books I read.\n\nafter');
  assert.equal(htmlToText('<pre>keep\nthese\nlines</pre>'), 'keep\nthese\nlines');
  assert.equal(htmlToText('<ul><li>one</li><li>two</li></ul>'), 'one\n\ntwo');
  assert.equal(htmlToText('<p>It is past belief.{280} And poor Mr. Darcy!</p>'), 'It is past belief. And poor Mr. Darcy!');
  assert.equal(htmlToText('<p>Prosody (<span aria-hidden="true">/x/</span>) is studied [<a>1</a>] widely [ edit ].</p>'), 'Prosody is studied widely.');
});

test('hard-wrapped plain text is rejoined; verse and lists are left alone', () => {
  const sentence = 'It is a truth universally acknowledged, that a single man in possession of a good fortune, must be in want of a wife. ';
  const wrap = (text: string, width: number) => {
    const out: string[] = [];
    let line = '';
    for (const word of text.trim().split(' ')) {
      if (line && line.length + 1 + word.length > width) { out.push(line); line = word; } else line = line ? `${line} ${word}` : word;
    }
    return [...out, line].join('\n');
  };
  const paragraphs = [sentence.repeat(8), sentence.repeat(6), sentence.repeat(10)];
  const wrapped = paragraphs.map((p) => wrap(p, 70)).join('\n\n');
  assert.ok(wrapped.split('\n').length > 30);
  assert.equal(unwrapHardWrapped(wrapped), paragraphs.map((p) => p.trim()).join('\n\n'));

  // A short deliberate line inside wrapped text keeps its break.
  const withHeading = `CHAPTER I.\n${wrapped}`;
  assert.match(unwrapHardWrapped(withHeading), /^CHAPTER I\.\nIt is a truth universally acknowledged, that a single man in possession of a good fortune, must/u);

  const poem = Array.from({ length: 30 }, (_, i) => (i % 2 ? 'And miles to go before I sleep,' : 'The woods are lovely, dark and deep,')).join('\n');
  assert.equal(unwrapHardWrapped(poem), poem);
  const list = Array.from({ length: 30 }, (_, i) => `- item number ${i} on the list`).join('\n');
  assert.equal(unwrapHardWrapped(list), list);
  assert.equal(unwrapHardWrapped('Short.\nTwo lines.'), 'Short.\nTwo lines.');
});

test('an over-long text is cut at a paragraph and flagged', () => {
  const text = Array.from({ length: 50 }, (_, i) => `Paragraph ${i} ${'word '.repeat(30)}`.trim()).join('\n\n');
  const capped = capText(text, 2000);
  assert.equal(capped.truncated, true);
  assert.ok(capped.text.length <= 2000 && capped.text.length > 1700);
  assert.match(capped.text, /word$/u);
  assert.ok(text.startsWith(capped.text));
  assert.deepEqual(capText('short', 2000), { text: 'short', truncated: false });
  assert.equal(capText(`${'a'.repeat(9)}\ud83d\ude00`, 10).text, 'a'.repeat(9));
});

test('text is normalised for reading aloud', () => {
  assert.equal(cleanText('a \t b\n\n\n\nc'), 'a b\n\nc');
  assert.equal(cleanText('soft­hyphen zero​width nb sp thin space'), 'softhyphen zerowidth nb sp thin space');
  assert.equal(cleanText('bell\u0007 and\r\nwindows'), 'bell and\nwindows');
  assert.equal(cleanText('é'), 'é');
});

test('bytes decode by declared charset, BOM, or meta tag', () => {
  assert.equal(decodeBody(Buffer.from([0x63, 0x61, 0x66, 0xe9]), 'text/html; charset=ISO-8859-1'), 'café');
  assert.equal(decodeBody(Buffer.from('<meta charset="windows-1252"><p>\x93hi\x94</p>', 'latin1')), '<meta charset="windows-1252"><p>“hi”</p>');
  assert.equal(decodeBody(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('hi', 'utf16le')])).replace(/^﻿/u, ''), 'hi');
  assert.equal(decodeBody(Buffer.from('plain ✓'), 'text/plain; charset=made-up'), 'plain ✓');
});

test('an article page yields its title and body, not its chrome', () => {
  const html = `<!doctype html><html><head><title>Site | The Real Title</title></head><body>
    <nav><a href="/">Home</a><a href="/about">About</a><a href="/x">Subscribe now</a></nav>
    <article><h1>The Real Title</h1>${'<p>This is a sentence of the article body that carries real content for reading. </p>'.repeat(12)}</article>
    <footer>Copyright notice and cookie banner text</footer></body></html>`;
  const { title, text } = extractHtml(html, 'example.com');
  assert.match(title, /Real Title/u);
  assert.match(text, /^The Real Title\n\nThis is a sentence of the article body/u);
  assert.doesNotMatch(text, /Subscribe now|cookie banner/u);
});

test('a short plain page falls back to its whole text', () => {
  const { title, text } = extractHtml('<html><head><title>Note</title></head><body><p>Just a short note.</p></body></html>', 'host');
  assert.equal(title, 'Note');
  assert.equal(text, 'Just a short note.');
  assert.throws(() => extractHtml('<html><body><script>1</script></body></html>', 'host'), ExtractError);
});

// ---------- Files ----------

test('PDF text is reflowed; page numbers and running headers are dropped', async () => {
  const pages = Array.from({ length: 5 }, (_, i) => [
    'My Book Title',
    `Page ${i + 1} starts a para-`,
    'graph that wraps across lines',
    'and ends here.',
    String(i + 1),
  ]);
  const { title, text } = await extractPdf(makePdf(pages), 'sample.pdf');
  assert.equal(title, 'sample');
  assert.doesNotMatch(text, /My Book Title/u);
  assert.match(text, /^Page 1 starts a paragraph that wraps across lines and ends here\./u);
  assert.equal(text.split('\n\n').length, 5);
  assert.doesNotMatch(text, /\n\d\n|\n\d$/u);
});

test('a PDF with no text, or garbage, is refused clearly', async () => {
  await assert.rejects(extractPdf(makePdf([[]]), 'blank.pdf'), /no text layer/u);
  await assert.rejects(extractPdf(Buffer.from('%PDF-1.4 not really'), 'bad.pdf'), /Could not read that PDF/u);
});

test('EPUB chapters are read in spine order', async () => {
  const epub = await makeEpub('Tiny &amp; Book', ['<h1>Chapter One</h1><p>It was a bright cold day.</p>', '<h1>Chapter Two</h1><p>The end.</p>']);
  const { title, text } = await extractEpub(epub, 'tiny.epub');
  assert.equal(title, 'Tiny & Book');
  assert.equal(text, 'Chapter One\n\nIt was a bright cold day.\n\nChapter Two\n\nThe end.');
});

test('a copy-protected or broken EPUB is refused clearly', async () => {
  const drm = await makeEpub('Locked', ['<p>x</p>'], {
    'META-INF/encryption.xml': '<encryption><EncryptedData><EncryptionMethod Algorithm="http://www.w3.org/2001/04/xmlenc#aes256-cbc"/></EncryptedData></encryption>',
  });
  await assert.rejects(extractEpub(drm, 'locked.epub'), /copy-protected/u);
  const fonts = await makeEpub('Fonts', ['<p>Readable text.</p>'], {
    'META-INF/encryption.xml': '<encryption><EncryptedData><EncryptionMethod Algorithm="http://www.idpf.org/2008/embedding"/></EncryptedData></encryption>',
  });
  assert.equal((await extractEpub(fonts, 'fonts.epub')).text, 'Readable text.');
  await assert.rejects(extractEpub(Buffer.from('not a zip'), 'x.epub'), /Could not read that EPUB/u);
});

test('text files decode; binary files are refused', () => {
  assert.equal(extractTextFile(Buffer.from('Hello there'), 'notes.txt').title, 'notes');
  assert.throws(() => extractTextFile(Buffer.from([1, 2, 0, 3, 0, 0]), 'blob.txt'), /not plain text/u);
});

// ---------- Limits ----------

test('the rate limiter blocks past its limit and recovers after the window', () => {
  let t = 1_000_000;
  const limiter = createRateLimiter(3, 60_000, () => t);
  assert.deepEqual([limiter.hit('a'), limiter.hit('a'), limiter.hit('a')], [0, 0, 0]);
  assert.equal(limiter.hit('a'), 60);
  assert.equal(limiter.blockedFor('a'), 60);
  assert.equal(limiter.hit('b'), 0);
  t += 30_000;
  assert.equal(limiter.blockedFor('a'), 30);
  t += 30_001;
  assert.equal(limiter.blockedFor('a'), 0);
  assert.equal(limiter.hit('a'), 0);
  limiter.clear('a');
  assert.equal(limiter.blockedFor('a'), 0);
});

test('the semaphore never runs more than its limit at once', async () => {
  const run = createSemaphore(2);
  let active = 0;
  let peak = 0;
  const order: number[] = [];
  await Promise.all(Array.from({ length: 7 }, (_, i) => run(async () => {
    active += 1;
    peak = Math.max(peak, active);
    await new Promise((r) => setTimeout(r, 5));
    order.push(i);
    active -= 1;
  })));
  assert.equal(peak, 2);
  assert.equal(order.length, 7);
  await assert.rejects(run(async () => { throw new Error('boom'); }), /boom/u);
  assert.equal(await run(async () => 'still works'), 'still works');
});

// ---------- Outbound requests ----------

test('private and internal addresses are recognised', () => {
  for (const a of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1', '198.18.0.1', '::1', '::', 'fd12::1', 'fe80::1', '::ffff:127.0.0.1', '::ffff:7f00:1', 'ff02::1']) {
    assert.equal(isPrivateAddress(a), true, a);
  }
  for (const a of ['8.8.8.8', '1.1.1.1', '172.32.0.1', '100.128.0.1', '2606:4700::1111', '::ffff:8.8.8.8']) {
    assert.equal(isPrivateAddress(a), false, a);
  }
});

test('requests to private addresses and internal names are refused', async () => {
  const blocked = (e: NetError) => e instanceof NetError && e.code === 'blocked';
  await assert.rejects(safeRequest(new URL('http://127.0.0.1:9/')), blocked);
  await assert.rejects(safeRequest(new URL('http://[::1]:9/')), blocked);
  await assert.rejects(safeRequest(new URL('http://169.254.169.254/latest/meta-data')), blocked);
  await assert.rejects(safeRequest(new URL('http://localhost:9/')), blocked);
  await assert.rejects(safeRequest(new URL('http://db.railway.internal:5432/')), blocked);
  await assert.rejects(safeRequest(new URL('ftp://example.com/')), (e: NetError) => e.code === 'bad_url');
  await assert.rejects(safeRequest(new URL('http://user:pw@example.com/')), (e: NetError) => e.code === 'bad_url');
});

test('the DNS answer itself is checked, at connection time', async () => {
  const error = await new Promise<NodeJS.ErrnoException | null>((resolve) => {
    guardedLookup('localhost', { all: true }, (err) => resolve(err));
  });
  assert.equal(error?.code, 'EBLOCKED');
});

test('safe GET follows redirects, decodes gzip, and enforces size and time limits', async () => {
  const { gzipSync } = await import('node:zlib');
  const web = await webServer((req, res) => {
    if (req.url === '/start') return void res.writeHead(302, { location: '/final' }).end();
    if (req.url === '/final') return void res.writeHead(200, { 'content-encoding': 'gzip', 'content-type': 'text/plain' }).end(gzipSync('hello compressed'));
    if (req.url === '/loop') return void res.writeHead(302, { location: '/loop' }).end();
    if (req.url === '/big') return void res.writeHead(200).end(Buffer.alloc(200_000, 97));
    if (req.url === '/bomb') return void res.writeHead(200, { 'content-encoding': 'gzip' }).end(gzipSync(Buffer.alloc(5_000_000, 0)));
    if (req.url === '/slow') return; // never answers
    res.writeHead(404).end('nope');
  });
  try {
    const ok = await safeGet(new URL(`${web.url}/start`), { allowPrivate: true });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.toString(), 'hello compressed');
    assert.equal(ok.url.pathname, '/final');
    await assert.rejects(safeGet(new URL(`${web.url}/loop`), { allowPrivate: true }), (e: NetError) => e.code === 'redirects');
    await assert.rejects(safeGet(new URL(`${web.url}/big`), { allowPrivate: true, maxBytes: 1000 }), (e: NetError) => e.code === 'too_large');
    await assert.rejects(safeGet(new URL(`${web.url}/bomb`), { allowPrivate: true, maxBytes: 100_000 }), (e: NetError) => e.code === 'too_large');
    await assert.rejects(safeGet(new URL(`${web.url}/slow`), { allowPrivate: true, timeoutMs: 150 }), (e: NetError) => e.code === 'timeout');
    assert.equal((await safeGet(new URL(`${web.url}/missing`), { allowPrivate: true })).status, 404);
  } finally {
    await web.close();
  }
});

// ---------- Audio cache ----------

test('the audio cache stores, serves, and evicts least-recently-used passages', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cache-'));
  try {
    const cache = createAudioCache(dir, 6200); // four passages of ~1630 bytes overflow it by one
    const key = (n: number) => String(n).repeat(64).slice(0, 64).replace(/[^a-f0-9]/gu, 'a');
    const result = (fill: number) => ({ audio: Buffer.alloc(1500, fill), mimeType: 'audio/mpeg', timing: 'exact' as const, words: [] });

    assert.equal(await cache.get(key(1)), undefined);
    const stored = await cache.put(key(1), result(1));
    assert.equal(stored.file, `${key(1)}.mp3`);
    assert.deepEqual(await cache.get(key(1)), stored);

    // Age the first two, then touch #1 by reading it: #2 is now the oldest.
    await cache.put(key(2), result(2));
    const old = new Date(Date.now() - 60_000);
    for (const k of [key(1), key(2)]) await utimes(join(dir, `${k}.json`), old, old);
    await cache.get(key(1));
    await new Promise((r) => setTimeout(r, 20));
    await cache.put(key(3), result(3));
    await cache.put(key(4), result(4)); // over budget: triggers a sweep
    await cache.sweep();
    assert.equal(await cache.get(key(2)), undefined);
    assert.ok(await cache.get(key(1)));
    assert.ok(await cache.get(key(4)));
    assert.ok(cache.stats().bytes <= 6200);

    // Audio missing behind a sidecar counts as a miss, so it is made again.
    await unlink(join(dir, `${key(4)}.mp3`));
    assert.equal(await cache.get(key(4)), undefined);
    assert.ok((await readdir(dir)).every((n) => !n.endsWith('.tmp')));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ---------- Timing from a self-hosted voice server ----------

test('piece boundaries from the voice server become per-word times', async () => {
  const { wordsFromSegments } = await import('../server/tts/qwen.ts');
  const text = 'First sentence here. Second one follows.\n\nThird.';
  const first = text.indexOf('Second');
  const second = text.indexOf('Third');
  const words = wordsFromSegments(text, JSON.stringify([[first, 2.0], [second, 5.0], [text.length, 6.0]]))!;
  assert.equal(words.length, 7);
  assert.deepEqual(words.map((w) => text.slice(w.charStart, w.charEnd)), ['First', 'sentence', 'here.', 'Second', 'one', 'follows.', 'Third.']);
  // Each piece's words stay inside that piece's stretch of the audio.
  assert.equal(words[0]!.start, 0);
  assert.ok(Math.abs(words[2]!.end - 2.0) < 1e-9);
  assert.equal(words[3]!.start, 2.0);
  assert.ok(Math.abs(words[5]!.end - 5.0) < 1e-9);
  assert.equal(words[6]!.start, 5.0);
  assert.ok(Math.abs(words[6]!.end - 6.0) < 1e-9);
  for (let i = 1; i < words.length; i += 1) assert.ok(words[i]!.start >= words[i - 1]!.end - 1e-9);
});

test('unusable piece boundaries are refused, so timing falls back to an estimate', async () => {
  const { wordsFromSegments } = await import('../server/tts/qwen.ts');
  const text = 'One two three four.';
  assert.equal(wordsFromSegments(text, undefined), null);
  assert.equal(wordsFromSegments(text, 'not json'), null);
  assert.equal(wordsFromSegments(text, '[]'), null);
  assert.equal(wordsFromSegments(text, '[[8, 1.0]]'), null); // stops before the last words
  assert.equal(wordsFromSegments(text, '[[8, 2.0], [19, 1.0]]'), null); // time runs backwards
  assert.equal(wordsFromSegments(text, '[[8, "x"], [19, 1.0]]'), null);
  assert.equal(wordsFromSegments(text, `[[${text.length}, 1.5]]`)!.length, 4);
});

test('a request with a body states its length', async () => {
  let seen: { length?: string; encoding?: string; body: string } | undefined;
  const web = await webServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      seen = { length: req.headers['content-length'], encoding: req.headers['transfer-encoding'], body: raw };
      res.writeHead(200).end('ok');
    });
  });
  try {
    const body = JSON.stringify({ text: 'café ✓' });
    await safeRequest(new URL(web.url), { method: 'POST', body, allowPrivate: true });
    assert.deepEqual(seen, { length: String(Buffer.byteLength(body)), encoding: undefined, body });
  } finally {
    await web.close();
  }
});
