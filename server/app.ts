import { createHash, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import compression from 'compression';
import express, { type NextFunction, type Request, type Response } from 'express';
import { createAuth } from './auth.ts';
import { createAudioCache, type CachedSpeech } from './cache.ts';
import { chunkText, type Chunk } from './chunk.ts';
import { MAX_DOCS, openLibrary } from './db.ts';
import { capText, cleanText, ExtractError, extractEpub, extractFromUrl, extractPdf, extractTextFile, unwrapHardWrapped } from './extract.ts';
import { createRateLimiter, createSemaphore } from './limits.ts';
import { safeRequest } from './net.ts';
import { providerFromConfig, resolveConfig, type VoiceConfig } from './tts/index.ts';
import { TtsError, type TtsProvider, type Voice } from './tts/types.ts';

export interface AppOptions {
  dataDir: string;
  /** Optional sign-in password. Without one the app is open to anyone with its address. */
  password?: string;
  env?: NodeJS.ProcessEnv;
  production?: boolean;
  publicDir?: string;
  log?: (line: string) => void;
  now?: () => number;
  /** Tests: stand-ins for the voice provider's HTTP calls and its retry waits. */
  fetchImpl?: typeof globalThis.fetch;
  sleep?: (ms: number) => Promise<void>;
  /** Tests only: lets imports and the Qwen provider reach loopback addresses. */
  allowPrivateNetwork?: boolean;
  /** Folder holding ref.wav and ref.txt for the voice kit. Defaults to ./voice. */
  voiceKitDir?: string;
}

const CSP = [
  "default-src 'self'",
  "img-src 'self' data:",
  "media-src 'self' blob:",
  "style-src 'self'",
  "script-src 'self'",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

const SECRET_RE = /^[\x21-\x7e]{8,256}$/u; // printable, no spaces
// A home GPU answers sooner on short passages, so a self-hosted voice gets smaller ones.
const PASSAGE_CHARS = { elevenlabs: 1800, qwen: 700 } as const;

/** The voice server's status address, next to its speech address. */
function healthUrl(speechUrl: URL): URL {
  const health = new URL(speechUrl);
  health.pathname = health.pathname.replace(/\/tts\/?$/u, '') + '/health';
  health.search = '';
  return health;
}

function intFrom(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback;
}

export function createApp(options: AppOptions) {
  const env = options.env ?? process.env;
  const log = options.log ?? ((line: string) => console.log(line));
  const now = options.now ?? Date.now;
  const dataDir = resolve(options.dataDir);
  const audioDir = join(dataDir, 'audio');
  mkdirSync(audioDir, { recursive: true });

  const library = openLibrary(dataDir);
  const auth = createAuth(options.password, now);
  const cache = createAudioCache(audioDir, intFrom(env, 'AUDIO_CACHE_MAX_MB', 2048) * 1024 * 1024, log);
  void cache.sweep();

  /** Characters of new synthesis allowed per UTC day. 0 means no limit. */
  const dailyCharLimit = intFrom(env, 'DAILY_CHAR_LIMIT', 0);
  // A cloud provider takes a couple of requests at once. A home voice server
  // makes one passage at a time, and its tunnel drops any request left
  // waiting past 100 seconds, so those are sent strictly one by one.
  const synthesisSlots = {
    elevenlabs: createSemaphore(Math.max(1, intFrom(env, 'TTS_CONCURRENCY', 2))),
    qwen: createSemaphore(1),
  };
  // Per-address ceilings. They sit far above one person's use and exist to
  // stop a runaway client or a stranger from burning credit or disk.
  const importLimiter = createRateLimiter(60, 60 * 60_000, now);
  const synthesisLimiter = createRateLimiter(300, 60 * 60_000, now);
  const settingsLimiter = createRateLimiter(30, 10 * 60_000, now);
  const today = () => new Date(now()).toISOString().slice(0, 10);
  const clientOf = (req: Request) => req.ip || 'unknown';

  // ---------- Voice provider (rebuilt whenever Settings change) ----------

  let cachedProvider: { fingerprint: string; provider: TtsProvider | null } | undefined;
  let cachedVoices: { fingerprint: string; at: number; voices: Voice[] } | undefined;
  const providerDeps = {
    fetchImpl: options.fetchImpl,
    sleep: options.sleep,
    log,
    allowPrivateNetwork: options.allowPrivateNetwork,
  };
  function voiceConfig(): VoiceConfig {
    return resolveConfig((key) => library.settings.get(key), env);
  }
  function currentTts(): { provider: TtsProvider | null; fingerprint: string } {
    const fingerprint = JSON.stringify(voiceConfig());
    if (cachedProvider?.fingerprint !== fingerprint) {
      cachedProvider = { fingerprint, provider: providerFromConfig(JSON.parse(fingerprint) as VoiceConfig, providerDeps) };
    }
    return { provider: cachedProvider.provider, fingerprint };
  }
  function missingProviderError(): TtsError {
    return voiceConfig().provider === 'qwen'
      ? new TtsError(503, 'Your voice server is not connected yet. Start it, then try again.')
      : new TtsError(503, 'Add your ElevenLabs key in Settings first');
  }

  // ---------- Chunk lists, remembered per document ----------

  const chunkMemo = new Map<string, Chunk[]>();
  /** The document's passages at the size that suits the current voice provider. */
  function chunksFor(doc: { id: string; text: string }): Chunk[] {
    const size = PASSAGE_CHARS[voiceConfig().provider];
    const key = `${doc.id}:${size}`;
    let chunks = chunkMemo.get(key);
    if (!chunks) {
      chunks = chunkText(doc.text, size);
      if (chunkMemo.size >= 32) chunkMemo.delete(chunkMemo.keys().next().value as string);
      chunkMemo.set(key, chunks);
    }
    return chunks;
  }

  // ---------- App ----------

  const app = express();
  app.set('trust proxy', 1);
  app.disable('x-powered-by');
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Content-Security-Policy', CSP);
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    if (options.production) res.setHeader('Strict-Transport-Security', 'max-age=15552000');
    next();
  });
  // Audio is already compressed; everything else (a whole book as JSON) gains a lot.
  app.use(compression({ filter: (req, res) => !req.path.startsWith('/api/audio/') && compression.filter(req, res) }));

  app.use('/api', (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    // Other sites must not be able to drive this API from a visitor's browser.
    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) && req.get('sec-fetch-site') === 'cross-site') {
      return void res.status(403).json({ error: 'Cross-site requests are not allowed' });
    }
    res.on('finish', () => {
      if (res.statusCode >= 500) log(`[http] ${req.method} ${req.baseUrl}${req.path} -> ${res.statusCode}`);
    });
    next();
  });

  app.get('/api/health', (_req, res) => {
    let db = false;
    try {
      db = library.ping();
    } catch {
      db = false;
    }
    res.status(db ? 200 : 503).json({ ok: db, provider: currentTts().provider?.id ?? null, auth: auth.enabled });
  });

  app.post('/api/login', express.json({ limit: '10kb' }), (req, res) => auth.login(req, res));
  app.post('/api/logout', (req, res) => auth.logout(req, res));
  app.get('/api/session', (req, res) => auth.status(req, res));

  // ---------- Voice kit ----------
  // Lets the owner's own machine (legion/qwen_voice_server.py) fetch the
  // reference recording and announce its address. It is gated by its own key,
  // VOICE_KIT_KEY, not by the sign-in password, and is absent without one.

  const kitKey = env.VOICE_KIT_KEY?.trim();
  const kitDir = resolve(options.voiceKitDir ?? env.VOICE_KIT_DIR ?? 'voice');
  const kitFiles = { 'ref.wav': 'audio/wav', 'ref.txt': 'text/plain; charset=utf-8' } as const;
  const kitReady = Boolean(kitKey) && Object.keys(kitFiles).every((name) => existsSync(join(kitDir, name)));
  const kitLimiter = createRateLimiter(40, 10 * 60_000, now);

  function kitAuthorized(req: Request, res: Response): boolean {
    if (!kitReady || !kitKey) {
      res.status(404).json({ error: 'Not found' });
      return false;
    }
    const wait = kitLimiter.hit(clientOf(req));
    if (wait) {
      res.setHeader('Retry-After', String(wait));
      res.status(429).json({ error: 'Too many requests' });
      return false;
    }
    const given = Buffer.from(req.get('authorization') ?? '');
    const expected = Buffer.from(`Bearer ${kitKey}`);
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
      res.status(401).json({ error: 'Wrong voice kit key' });
      return false;
    }
    return true;
  }

  app.get('/api/voice-kit/:file', (req, res) => {
    if (!kitAuthorized(req, res)) return;
    const name = req.params.file as keyof typeof kitFiles;
    if (!Object.hasOwn(kitFiles, name)) return void res.status(404).json({ error: 'Not found' });
    res.type(kitFiles[name]).sendFile(join(kitDir, name));
  });

  app.post('/api/voice-kit/register', express.json({ limit: '10kb' }), async (req, res) => {
    if (!kitAuthorized(req, res)) return;
    const body = (req.body ?? {}) as Record<string, unknown>;
    const text = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
    const token = text(body.token, 256);
    let url: URL;
    try {
      url = new URL(text(body.url, 500));
    } catch {
      throw new TtsError(400, 'That is not a valid address');
    }
    if (url.protocol !== 'https:' && !options.allowPrivateNetwork) throw new TtsError(400, 'The address must start with https://');
    if (!SECRET_RE.test(token)) throw new TtsError(400, 'The access token is missing or malformed');

    // Only switch the app over once the address really answers from here.
    let reachable = false;
    try {
      const probe = await safeRequest(healthUrl(url), { timeoutMs: 8000, maxBytes: 4096, allowPrivate: options.allowPrivateNetwork });
      reachable = probe.status === 200;
    } catch {
      reachable = false;
    }
    if (!reachable) throw new TtsError(502, 'The app could not reach that address yet', true);

    const clean = (v: unknown, max: number) => text(v, max).replace(/[^\w .()\-:/]/gu, '');
    library.settings.setMany([
      ['provider', 'qwen'],
      ['qwenUrl', url.toString()],
      ['qwenToken', token],
      ['qwenVoiceId', clean(body.voice, 64) || 'my-voice'],
      ['qwenModel', clean(body.model, 80) || null],
      ['qwenDevice', clean(body.device, 80) || null],
      ['qwenConnectedAt', new Date(now()).toISOString()],
    ]);
    log(`[voice-kit] voice server connected: ${clean(body.model, 80) || 'unknown model'} on ${clean(body.device, 80) || 'unknown device'}`);
    res.json({ ok: true });
  });

  const api = express.Router();
  api.use((req, res, next) => auth.require(req, res, next));

  // ---------- Library ----------

  api.get('/docs', (_req, res) => {
    res.json({ docs: library.list() });
  });

  api.get('/docs/:id', (req, res) => {
    const doc = library.get(req.params.id);
    if (!doc) return void res.status(404).json({ error: 'That document no longer exists' });
    res.json({ doc, chunks: chunksFor(doc) });
  });

  function limitImports(req: Request): void {
    const wait = importLimiter.hit(clientOf(req));
    if (wait) throw new ExtractError(429, `Too many imports. Try again in ${Math.ceil(wait / 60)} min.`);
    if (library.count() >= MAX_DOCS) throw new ExtractError(409, 'Your library is full. Delete something first.');
  }

  function saveDoc(res: Response, title: string, source: string, text: string): void {
    const { text: clean, truncated } = capText(cleanText(text));
    if (!clean) throw new ExtractError(422, 'There is no text to read');
    if (!/[\p{L}\p{N}]/u.test(clean)) throw new ExtractError(422, 'There are no readable words in that text');
    const id = library.create(cleanText(title).replace(/\n+/gu, ' ') || clean.slice(0, 60).replace(/\n+/gu, ' '), source, clean);
    // `truncated` tells the reader that only the first part of a very long text was kept.
    res.status(201).json({ id, truncated });
  }

  api.post('/docs/text', express.json({ limit: '12mb' }), (req, res) => {
    limitImports(req);
    const { title, text } = req.body ?? {};
    if (typeof text !== 'string' || !text.trim()) throw new ExtractError(400, 'Paste some text first');
    saveDoc(res, typeof title === 'string' ? title : '', 'pasted', unwrapHardWrapped(cleanText(text)));
  });

  api.post('/docs/url', express.json({ limit: '10kb' }), async (req, res) => {
    limitImports(req);
    const url = typeof req.body?.url === 'string' ? req.body.url.trim() : '';
    if (!url) throw new ExtractError(400, 'Paste a link first');
    const { title, text } = await extractFromUrl(/^https?:\/\//iu.test(url) ? url : `https://${url}`, {
      allowPrivate: options.allowPrivateNetwork,
    });
    saveDoc(res, title, url, text);
  });

  api.post('/docs/file', express.raw({ type: () => true, limit: '40mb' }), async (req, res) => {
    limitImports(req);
    const filename = String(req.query.name || 'upload').replace(/[\u0000-\u001f]/gu, '').slice(0, 200);
    const body = req.body as Buffer;
    if (!Buffer.isBuffer(body) || body.length === 0) throw new ExtractError(400, 'Choose a file first');
    const lower = filename.toLowerCase();
    const magic = body.subarray(0, 5).toString('latin1');
    let extracted;
    if (magic === '%PDF-' || lower.endsWith('.pdf')) extracted = await extractPdf(body, filename);
    else if (lower.endsWith('.epub')) extracted = await extractEpub(body, filename);
    else if (/\.(txt|md|markdown|text)$/u.test(lower)) extracted = extractTextFile(body, filename);
    else throw new ExtractError(415, 'Upload a PDF, EPUB, or text file');
    saveDoc(res, extracted.title, `file:${filename}`, extracted.text);
  });

  api.patch('/docs/:id', express.json({ limit: '10kb' }), (req, res) => {
    const { position, title } = req.body ?? {};
    let ok = false;
    if (Number.isInteger(position) && position >= 0) ok = library.setPosition(req.params.id, position);
    if (typeof title === 'string' && cleanText(title)) ok = library.rename(req.params.id, cleanText(title).replace(/\n+/gu, ' ')) || ok;
    res.status(ok ? 204 : 404).end();
  });

  api.delete('/docs/:id', (req, res) => {
    for (const key of chunkMemo.keys()) if (key.startsWith(`${req.params.id}:`)) chunkMemo.delete(key);
    res.status(library.remove(req.params.id) ? 204 : 404).end();
  });

  // ---------- Settings ----------

  const hint = (secret: string | undefined) => (secret ? `…${secret.slice(-4)}` : null);

  api.get('/settings', (_req, res) => {
    const config = voiceConfig();
    const savedKey = library.settings.get('elevenlabsApiKey');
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
        model: config.qwenModel ?? null,
        device: library.settings.get('qwenDevice') ?? null,
        connectedAt: library.settings.get('qwenConnectedAt') ?? null,
      },
    });
  });

  /** Is the chosen voice ready to speak right now? */
  api.get('/voice-status', async (req, res) => {
    const config = voiceConfig();
    // The Settings dialog asks about a provider before it is saved as the choice.
    const asked = req.query.provider === 'qwen' || req.query.provider === 'elevenlabs' ? req.query.provider : config.provider;
    if (asked !== 'qwen') {
      return void res.json({ provider: 'elevenlabs', configured: Boolean(config.elevenlabsApiKey), online: Boolean(config.elevenlabsApiKey) });
    }
    if (!config.qwenUrl) return void res.json({ provider: 'qwen', configured: false, online: false });
    let online = false;
    try {
      const probe = await safeRequest(healthUrl(new URL(config.qwenUrl)), { timeoutMs: 5000, maxBytes: 4096, allowPrivate: options.allowPrivateNetwork });
      online = probe.status === 200;
    } catch {
      online = false;
    }
    res.json({
      provider: 'qwen',
      configured: true,
      online,
      model: config.qwenModel ?? null,
      device: library.settings.get('qwenDevice') ?? null,
      connectedAt: library.settings.get('qwenConnectedAt') ?? null,
    });
  });

  api.put('/settings', express.json({ limit: '10kb' }), async (req, res) => {
    const wait = settingsLimiter.hit(clientOf(req));
    if (wait) throw new TtsError(429, `Too many settings changes. Try again in ${Math.ceil(wait / 60)} min.`);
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
      const probe = providerFromConfig({ provider: 'elevenlabs', elevenlabsApiKey: key }, providerDeps) as TtsProvider;
      try {
        await probe.listVoices();
      } catch (error) {
        if (error instanceof TtsError && error.retryable) {
          throw new TtsError(502, 'Could not reach ElevenLabs to check that key. Try again in a moment.', true);
        }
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
        if (parsed.protocol !== 'https:' && !options.allowPrivateNetwork) {
          throw new TtsError(400, 'The Qwen server address must start with https://');
        }
        if (qwenUrl.length > 500) throw new TtsError(400, 'The Qwen server address is too long');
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

    library.settings.setMany(updates);
    res.status(204).end();
  });

  api.get('/usage', async (_req, res) => {
    const { provider } = currentTts();
    const quota = provider?.usage ? await provider.usage().catch(() => null) : null;
    res.json({
      today: library.usage.get(today()),
      dailyLimit: dailyCharLimit || null,
      provider: quota,
      cache: cache.stats(),
    });
  });

  // ---------- Speech ----------

  api.get('/voices', async (_req, res) => {
    const { provider, fingerprint } = currentTts();
    if (!provider) return void res.json({ provider: null, defaultVoiceId: null, voices: [] });
    // The list changes rarely; do not ask the provider on every page load.
    if (!cachedVoices || cachedVoices.fingerprint !== fingerprint || now() - cachedVoices.at > 60_000) {
      cachedVoices = { fingerprint, at: now(), voices: await provider.listVoices() };
    }
    const voices = cachedVoices.voices;
    const preferred = provider.defaultVoiceId();
    res.json({
      provider: provider.id,
      defaultVoiceId: voices.some((v) => v.id === preferred) ? preferred : voices[0]?.id ?? preferred ?? null,
      voices,
    });
  });

  const inflight = new Map<string, Promise<CachedSpeech>>();

  async function speechFor(provider: TtsProvider, text: string, voiceId: string, client: string): Promise<CachedSpeech> {
    const key = createHash('sha256').update(`${provider.modelId}\0${voiceId}\0${text}`).digest('hex');
    const cached = await cache.get(key);
    if (cached) return cached;
    const pending = inflight.get(key);
    if (pending) return pending;

    // Only a passage that needs new synthesis counts against the limits.
    const wait = synthesisLimiter.hit(client);
    if (wait) throw new TtsError(429, `Too many new passages in the past hour. Try again in ${Math.ceil(wait / 60)} min.`);
    if (dailyCharLimit && library.usage.get(today()) + text.length > dailyCharLimit) {
      throw new TtsError(429, "Today's voice limit is reached. Passages already heard still play.");
    }

    const slots = provider.id === 'qwen' ? synthesisSlots.qwen : synthesisSlots.elevenlabs;
    const job = slots(() => provider.synthesize(text, voiceId))
      .then((result) => {
        library.usage.add(today(), text.length);
        return cache.put(key, result);
      })
      .catch((error: unknown) => {
        const status = error instanceof TtsError ? error.status : 500;
        log(`[tts] ${provider.id} failed status=${status} chars=${text.length}: ${(error as Error)?.message ?? error}`);
        throw error;
      })
      .finally(() => inflight.delete(key));
    inflight.set(key, job);
    return job;
  }

  api.post('/docs/:id/speech', express.json({ limit: '10kb' }), async (req, res) => {
    const doc = library.get(req.params.id);
    if (!doc) return void res.status(404).json({ error: 'That document no longer exists' });
    const index = Number(req.body?.chunk);
    const chunk = Number.isInteger(index) ? chunksFor(doc)[index] : undefined;
    if (!chunk) return void res.status(400).json({ error: 'No such passage' });
    // Passage sizes depend on the voice provider. A page opened before the
    // provider changed holds the old list; tell it to load the new one.
    if (typeof req.body?.start === 'number' && req.body.start !== chunk.start) {
      return void res.status(409).json({ error: 'The voice changed. Reloading the text.' });
    }
    const { provider } = currentTts();
    if (!provider) throw missingProviderError();
    const requested = typeof req.body?.voiceId === 'string' ? req.body.voiceId.trim().slice(0, 128) : '';
    const voiceId = requested || provider.defaultVoiceId();
    if (!voiceId) throw new TtsError(400, 'Pick a voice first');
    const speech = await speechFor(provider, doc.text.slice(chunk.start, chunk.end), voiceId, clientOf(req));
    res.json({ chunk, audioUrl: `/api/audio/${speech.file}`, timing: speech.timing, words: speech.words });
  });

  api.get('/audio/:file', (req, res) => {
    const file = req.params.file;
    if (!/^[a-f0-9]{64}\.[a-z0-9]{1,8}$/u.test(file)) return void res.status(404).end();
    // The name is a hash of the content's inputs, so a file never changes.
    res.setHeader('Cache-Control', 'private, max-age=31536000, immutable');
    res.sendFile(cache.pathFor(file), (err) => {
      if (err && !res.headersSent) res.status(404).end();
    });
  });

  app.use('/api', api);
  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'Not found' });
  });

  app.use(
    express.static(resolve(options.publicDir ?? 'public'), {
      extensions: ['html'],
      // Always revalidate, so a deploy is picked up on the next load.
      setHeaders: (res) => res.setHeader('Cache-Control', 'no-cache'),
    }),
  );

  app.use((error: unknown, req: Request, res: Response, _next: NextFunction) => {
    if (res.headersSent) return void res.destroy();
    if (error instanceof TtsError) {
      if (error.retryAfterMs) res.setHeader('Retry-After', String(Math.ceil(error.retryAfterMs / 1000)));
      return void res.status(error.status).json({ error: error.message, retryable: error.retryable });
    }
    if (error instanceof ExtractError) return void res.status(error.status).json({ error: error.message });
    const failure = error as { status?: number; statusCode?: number } | null;
    const status = Number(failure?.status ?? failure?.statusCode);
    if (status === 413) return void res.status(413).json({ error: 'That is too large (the limit is 40 MB)' });
    if (status >= 400 && status < 500) return void res.status(status).json({ error: 'That request could not be read' });
    log(`[error] ${req.method} ${req.path}: ${(error as Error)?.stack ?? error}`);
    res.status(500).json({ error: 'Something went wrong on the server', retryable: true });
  });

  return {
    app,
    library,
    cache,
    authEnabled: auth.enabled,
    voiceKitReady: kitReady,
    providerId: () => currentTts().provider?.id ?? null,
    close: () => library.close(),
  };
}
