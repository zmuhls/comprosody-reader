import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chunkText } from '../server/chunk.ts';
import { cleanText, htmlToText } from '../server/extract.ts';
import { alignmentToWords, createElevenLabsProvider, parseAlignment } from '../server/tts/elevenlabs.ts';
import { estimateWordTiming } from '../server/tts/types.ts';

test('chunks cover every word exactly once, within the size limit', () => {
  const para = 'One sentence here. Another follows, with a comma! A third? ';
  const text = `${para.repeat(60)}\n\n${'word '.repeat(900)}`;
  const chunks = chunkText(text, 500);
  assert.ok(chunks.length > 3);
  const joined = chunks.map((c) => text.slice(c.start, c.end)).join(' ');
  assert.deepEqual(joined.split(/\s+/u), text.trim().split(/\s+/u));
  for (const c of chunks) assert.ok(c.end - c.start <= 500);
  for (let i = 1; i < chunks.length; i += 1) assert.ok(chunks[i]!.start >= chunks[i - 1]!.end);
});

test('chunks prefer sentence boundaries', () => {
  const text = 'Alpha beta gamma. '.repeat(40);
  for (const c of chunkText(text, 200)) assert.match(text.slice(c.start, c.end), /\.$/u);
});

test('character alignment collapses onto words', () => {
  const text = 'Hi there, you.';
  const chars = [...text];
  const alignment = parseAlignment({
    characters: chars,
    character_start_times_seconds: chars.map((_, i) => i * 0.1),
    character_end_times_seconds: chars.map((_, i) => i * 0.1 + 0.1),
  }, text);
  const words = alignmentToWords(text, alignment);
  assert.deepEqual(words.map((w) => text.slice(w.charStart, w.charEnd)), ['Hi', 'there,', 'you.']);
  assert.ok(Math.abs(words[1]!.start - 0.3) < 1e-9);
  assert.ok(Math.abs(words[1]!.end - 0.9) < 1e-9);
});

test('alignment that does not match the text is rejected', () => {
  assert.throws(() => parseAlignment({ characters: ['x'], character_start_times_seconds: [0], character_end_times_seconds: [1] }, 'y'));
});

test('ElevenLabs provider calls the timed endpoint and returns word timing', async () => {
  const text = 'Read me.';
  let calledUrl = '';
  const provider = createElevenLabsProvider({
    apiKey: 'k',
    fetchImpl: async (url) => {
      calledUrl = String(url);
      const chars = [...text];
      return new Response(JSON.stringify({
        audio_base64: Buffer.from('ID3fakeaudio').toString('base64'),
        alignment: { characters: chars, character_start_times_seconds: chars.map((_, i) => i / 10), character_end_times_seconds: chars.map((_, i) => (i + 1) / 10) },
      }), { status: 200 });
    },
  });
  const result = await provider.synthesize(text, 'voice_1');
  assert.match(calledUrl, /\/v1\/text-to-speech\/voice_1\/with-timestamps/u);
  assert.equal(result.timing, 'exact');
  assert.equal(result.words.length, 2);
});

test('estimated timing spans 0..1 in order', () => {
  const w = estimateWordTiming('A short line. Then more words, here.');
  assert.equal(w[0]!.start, 0);
  assert.equal(w.at(-1)!.end, 1);
  for (let i = 1; i < w.length; i += 1) assert.ok(w[i]!.start >= w[i - 1]!.start);
});

test('html becomes paragraphs; whitespace is normalised', () => {
  assert.equal(htmlToText('<p>One <b>two</b></p><p>Three</p><script>x()</script>'), 'One two\n\nThree');
  assert.equal(cleanText('a \t b\n\n\n\nc'), 'a b\n\nc');
});

test('settings saved in the app override environment variables', async () => {
  const { resolveConfig, providerFromConfig } = await import('../server/tts/index.ts');
  const env = { ELEVENLABS_API_KEY: 'env_key_123456', ELEVENLABS_VOICE_ID: 'envvoice' } as NodeJS.ProcessEnv;
  const saved: Record<string, string> = { elevenlabsApiKey: 'app_key_abcdef' };
  const config = resolveConfig((k) => saved[k], env);
  assert.equal(config.elevenlabsApiKey, 'app_key_abcdef');
  assert.equal(config.elevenlabsVoiceId, 'envvoice');
  assert.equal(config.provider, 'elevenlabs');
  assert.equal(providerFromConfig(resolveConfig(() => undefined, {} as NodeJS.ProcessEnv)), null);
  assert.equal(providerFromConfig(resolveConfig((k) => ({ provider: 'qwen' } as Record<string, string>)[k], {} as NodeJS.ProcessEnv)), null);
});
