import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import express, { type NextFunction, type Request, type Response } from 'express';
import { createAuth } from './auth.ts';
import { chunkText } from './chunk.ts';
import { openLibrary } from './db.ts';
import { cleanText, ExtractError, extractEpub, extractFromUrl, extractPdf, MAX_DOC_CHARS } from './extract.ts';
import { providerFromConfig, resolveConfig, type VoiceConfig } from './tts/index.ts';
import { TtsError, type SynthesisResult, type TtsProvider } from './tts/types.ts';

const PORT = Number(process.env.PORT || 3000);
const DATA_DIR = resolve(process.env.DATA_DIR || './data');
const AUDIO_DIR = join(DATA_DIR, 'audio');
const production = process.env.NODE_ENV === 'production';

if (production && !process.env.APP_PASSWORD) {
  console.error('APP_PASSWORD is required in production: every request spends TTS credit.');
  process.exit(1);
}

mkdirSync(AUDIO_DIR, { recursive: true });
const library = openLibrary(DATA_DIR);
const auth = createAuth(process.env.APP_PASSWORD);
// The voice provider is rebuilt whenever Settings change, so a key pasted in
// the app takes effect without a redeploy.
let cachedProvider: { config: string; provider: TtsProvider | null } | undefined;
function voiceConfig(): VoiceConfig {
  return resolveConfig((key) => library.settings.get(key));
}
function currentTts(): TtsProvider | null {
  const config = voiceConfig();
  const fingerprint = JSON.stringify(config);
  if (cachedProvider?.config !== fingerprint) {
    cachedProvider = { config: fingerprint, provider: providerFromConfig(config) };
  }
  return cachedProvider.provider;
}

const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  next();
});

app.get('/api/health', (_req, res) => {
  res.json({ ok: true, provider: currentTts()?.id ?? null });
});

app.post('/api/login', express.json(), (req, res) => auth.login(req, res));
app.post('/api/logout', (req, res) => auth.logout(req, res));
app.get('/api/session', (req, res) => auth.status(req, res));

const api = express.Router();
api.use((req, res, next) => auth.require(req, res, next));

// ---------- Library ----------

api.get('/docs', (_req, res) => {
  res.json({ docs: library.list() });
});

api.get('/docs/:id', (req, res) => {
  const doc = library.get(req.params.id);
  if (!doc) return void res.status(404).json({ error: 'Not found' });
  res.json({ doc, chunks: chunkText(doc.text) });
});

function saveDoc(res: Response, title: string, source: string, text: string): void {
  const clean = cleanText(text);
  if (!clean) return void res.status(422).json({ error: 'There is no text to read' });
  const id = library.create(title.trim() || clean.slice(0, 60), source, clean);
  res.status(201).json({ id });
}

api.post('/docs/text', express.json({ limit: '2mb' }), (req, res) => {
  const { title, text } = req.body ?? {};
  if (typeof text !== 'string' || !text.trim()) return void res.status(400).json({ error: 'Paste some text first' });
  if (text.length > MAX_DOC_CHARS * 1.2) return void res.status(413).json({ error: 'That text is too long' });
  saveDoc(res, typeof title === 'string' ? title : '', 'pasted', text);
});

api.post('/docs/url', express.json(), async (req, res, next) => {
  try {
    const url = typeof req.body?.url === 'string' ? req.body.url : '';
    const { title, text } = await extractFromUrl(url);
    saveDoc(res, title, url, text);
  } catch (error) {
    next(error);
  }
});

api.post(
  '/docs/file',
  express.raw({ type: () => true, limit: '40mb' }),
  async (req, res, next) => {
    try {
      const filename = String(req.query.name || 'upload').slice(0, 200);
      const body = req.body as Buffer;
      if (!Buffer.isBuffer(body) || body.length === 0) throw new ExtractError(400, 'Choose a file first');
      const lower = filename.toLowerCase();
      let extracted;
      if (lower.endsWith('.pdf') || body.subarray(0, 5).toString() === '%PDF-') extracted = await extractPdf(body, filename);
      else if (lower.endsWith('.epub')) extracted = await extractEpub(body, filename);
      else if (lower.endsWith('.txt') || lower.endsWith('.md')) extracted = { title: filename.replace(/\.\w+$/u, ''), text: body.toString('utf8') };
      else throw new ExtractError(415, 'Upload a PDF, EPUB, or text file');
      saveDoc(res, extracted.title, `file:${filename}`, extracted.text);
    } catch (error) {
      next(error);
    }
  },
);

api.patch('/docs/:id', express.json(), (req, res) => {
  const { position, title } = req.body ?? {};
  let ok = false;
  if (Number.isInteger(position) && position >= 0) ok = library.setPosition(req.params.id, position);
  if (typeof title === 'string' && title.trim()) ok = library.rename(req.params.id, title.trim()) || ok;
  res.status(ok ? 204 : 404).end();
});

api.delete('/docs/:id', (req, res) => {
  res.status(library.remove(req.params.id) ? 204 : 404).end();
});

// ---------- Speech ----------

// ---------- Settings ----------

function hint(secret: string | undefined): string | null {
  return secret ? `…${secret.slice(-4)}` : null;
}

api.get('/settings', (_req, res) => {
  const config = voiceConfig();
  const savedKey = library.settings.get('elevenlabsApiKey');
  res.setHeader('Cache-Control', 'no-store');
  res.json({
    provider: config.provider,
    elevenlabs: {
      keySet: Boolean(config.elevenlabsApiKey),
      keyHint: hint(config.elevenlabsApiKey),
      keySource: savedKey ? 'app' : config.elevenlabsApiKey ? 'server' : null,
      voiceId: config.elevenlabsVoiceId ?? null,
    },
    qwen: {
      url: config.qwenUrl ?? '',
      tokenSet: Boolean(config.qwenToken),
      voiceId: config.qwenVoiceId ?? '',
    },
  });
});

const SECRET_RE = /^[\x21-\x7e]{8,256}$/u; // printable, no spaces

api.put('/settings', express.json(), async (req, res, next) => {
  try {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const str = (v: unknown) => (typeof v === 'string' ? v.trim() : undefined);
    const updates: Array<[string, string | null]> = [];

    const provider = str(body.provider);
    if (provider !== undefined) {
      if (provider !== 'elevenlabs' && provider !== 'qwen') throw new TtsError(400, 'Unknown voice provider');
      updates.push(['provider', provider]);
    }

    const key = str(body.elevenlabsApiKey);
    if (body.clearElevenlabsKey === true) updates.push(['elevenlabsApiKey', null]);
    else if (key) {
      if (!SECRET_RE.test(key)) throw new TtsError(400, 'That does not look like an ElevenLabs API key');
      // Check the key against ElevenLabs before saving it.
      const probe = providerFromConfig({ provider: 'elevenlabs', elevenlabsApiKey: key });
      try {
        await probe!.listVoices();
      } catch {
        throw new TtsError(400, 'ElevenLabs rejected that key. Check it, and that it can read voices.');
      }
      updates.push(['elevenlabsApiKey', key]);
    }

    const voiceId = str(body.elevenlabsVoiceId);
    if (voiceId !== undefined) {
      if (voiceId && !/^[A-Za-z0-9_-]{1,128}$/u.test(voiceId)) throw new TtsError(400, 'Invalid voice ID');
      updates.push(['elevenlabsVoiceId', voiceId || null]);
    }

    const qwenUrl = str(body.qwenUrl);
    if (qwenUrl !== undefined) {
      if (qwenUrl) {
        let parsed: URL;
        try {
          parsed = new URL(qwenUrl);
        } catch {
          throw new TtsError(400, 'The Qwen server address is not a valid link');
        }
        if (parsed.protocol !== 'https:') throw new TtsError(400, 'The Qwen server address must start with https://');
      }
      updates.push(['qwenUrl', qwenUrl || null]);
    }
    const qwenToken = str(body.qwenToken);
    if (body.clearQwenToken === true) updates.push(['qwenToken', null]);
    else if (qwenToken) {
      if (!SECRET_RE.test(qwenToken)) throw new TtsError(400, 'That Qwen token has unexpected characters');
      updates.push(['qwenToken', qwenToken]);
    }
    const qwenVoiceId = str(body.qwenVoiceId);
    if (qwenVoiceId !== undefined) updates.push(['qwenVoiceId', qwenVoiceId.slice(0, 128) || null]);

    for (const [k, v] of updates) library.settings.set(k, v);
    res.status(204).end();
  } catch (error) {
    next(error);
  }
});

api.get('/voices', async (_req, res, next) => {
  try {
    const tts = currentTts();
    if (!tts) return void res.json({ provider: null, defaultVoiceId: null, voices: [] });
    const voices = await tts.listVoices();
    res.json({ provider: tts.id, defaultVoiceId: tts.defaultVoiceId() ?? voices[0]?.id ?? null, voices });
  } catch (error) {
    next(error);
  }
});

interface CachedSpeech {
  file: string;
  mimeType: string;
  timing: SynthesisResult['timing'];
  words: SynthesisResult['words'];
}

const inflight = new Map<string, Promise<CachedSpeech>>();

async function speechFor(text: string, voiceId: string): Promise<CachedSpeech> {
  const tts = currentTts();
  if (!tts) throw new TtsError(503, 'Add your ElevenLabs key in Settings first');
  const key = createHash('sha256').update(`${tts.modelId}\0${voiceId}\0${text}`).digest('hex');
  const meta = join(AUDIO_DIR, `${key}.json`);
  const cached = await readFile(meta, 'utf8').then((s) => JSON.parse(s) as CachedSpeech).catch(() => undefined);
  if (cached) return cached;
  const pending = inflight.get(key);
  if (pending) return pending;
  const job = (async () => {
    const result = await tts.synthesize(text, voiceId);
    const ext = result.mimeType === 'audio/mpeg' ? 'mp3' : result.mimeType.split('/')[1]?.replace(/\W/gu, '') || 'bin';
    const file = `${key}.${ext}`;
    await writeFile(join(AUDIO_DIR, file), result.audio);
    const entry: CachedSpeech = { file, mimeType: result.mimeType, timing: result.timing, words: result.words };
    await writeFile(`${meta}.tmp`, JSON.stringify(entry));
    await rename(`${meta}.tmp`, meta);
    return entry;
  })().finally(() => inflight.delete(key));
  inflight.set(key, job);
  return job;
}

api.post('/docs/:id/speech', express.json(), async (req, res, next) => {
  try {
    const doc = library.get(req.params.id);
    if (!doc) return void res.status(404).json({ error: 'Not found' });
    const chunks = chunkText(doc.text);
    const chunk = chunks[Number(req.body?.chunk)];
    if (!chunk) return void res.status(400).json({ error: 'No such passage' });
    const voiceId = typeof req.body?.voiceId === 'string' && req.body.voiceId ? req.body.voiceId : currentTts()?.defaultVoiceId();
    if (!voiceId) return void res.status(400).json({ error: 'Pick a voice first' });
    const speech = await speechFor(doc.text.slice(chunk.start, chunk.end), voiceId);
    res.json({
      chunk,
      audioUrl: `/api/audio/${speech.file}`,
      timing: speech.timing,
      words: speech.words,
    });
  } catch (error) {
    next(error);
  }
});

api.get('/audio/:file', (req, res) => {
  const file = req.params.file;
  if (!/^[a-f0-9]{64}\.[a-z0-9]{1,8}$/u.test(file)) return void res.status(404).end();
  res.setHeader('Cache-Control', 'private, max-age=31536000, immutable');
  res.sendFile(join(AUDIO_DIR, file), (err) => {
    if (err && !res.headersSent) res.status(404).end();
  });
});

app.use('/api', api);
app.use('/api', (_req, res) => {
  res.status(404).json({ error: 'Not found' });
});

app.use(express.static(resolve('public'), { extensions: ['html'] }));

app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
  if (error instanceof ExtractError || error instanceof TtsError) {
    return void res.status(error.status).json({ error: error.message });
  }
  const status = (error as { status?: number })?.status;
  if (status === 413) return void res.status(413).json({ error: 'That file is too large' });
  console.error('[unhandled]', error);
  res.status(500).json({ error: 'Something went wrong' });
});

app.listen(PORT, () => {
  console.log(`comprosody-lite on :${PORT} (provider: ${currentTts()?.id ?? 'none'}, auth: ${auth.enabled ? 'on' : 'off'})`);
});
