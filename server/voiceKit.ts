import { timingSafeEqual } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import express, { type Request, type Response, type Router } from 'express';
import { createRateLimiter } from './limits.ts';
import { safeRequest } from './net.ts';
import { TtsError } from './tts/types.ts';

/**
 * Voice kit: the app's side of a voice server that runs on the owner's own
 * computer (legion/qwen_voice_server.py).
 *
 * It is one self-contained piece. The host app mounts `router` at
 * /api/voice-kit, ahead of any sign-in check, and passes `connect`, which
 * decides what a newly announced voice server means for the app (which
 * settings to store, who may use the voice). Nothing here reads or writes the
 * app's data.
 *
 *   GET  /ref.wav, /ref.txt   the reference recording and its transcript
 *   POST /register            { url, token, voice?, model?, device? }
 *
 * Both need `Authorization: Bearer VOICE_KIT_KEY`. Without that variable, or
 * without the two reference files, every route answers 404.
 */

export interface VoiceServerConnection {
  /** Where the voice server takes speech requests. Checked to answer before `connect` runs. */
  url: string;
  token: string;
  voice: string;
  model: string | null;
  device: string | null;
  connectedAt: string;
}

export interface VoiceKitOptions {
  /** VOICE_KIT_KEY. The kit is off without it. */
  key?: string;
  /** Folder holding ref.wav and ref.txt. */
  dir: string;
  /** Called once a voice server has announced itself and answered a status check. */
  connect: (connection: VoiceServerConnection) => void;
  /** The caller's address, for the request ceiling. */
  clientOf: (req: Request) => string;
  now?: () => number;
  log?: (line: string) => void;
  /** Tests only: accept http and loopback addresses. */
  allowPrivateNetwork?: boolean;
}

const KIT_FILES = { 'ref.wav': 'audio/wav', 'ref.txt': 'text/plain; charset=utf-8' } as const;
const SECRET_RE = /^[\x21-\x7e]{8,256}$/u; // printable, no spaces

/** The voice server's status address, next to its speech address. */
export function healthUrl(speechUrl: URL): URL {
  const health = new URL(speechUrl);
  health.pathname = health.pathname.replace(/\/tts\/?$/u, '').replace(/\/+$/u, '') + '/health';
  health.search = '';
  return health;
}

/** Does the voice server at this speech address answer right now? */
export async function voiceServerOnline(speechUrl: string, options: { timeoutMs?: number; allowPrivate?: boolean } = {}): Promise<boolean> {
  try {
    const probe = await safeRequest(healthUrl(new URL(speechUrl)), {
      timeoutMs: options.timeoutMs ?? 5000,
      maxBytes: 4096,
      allowPrivate: options.allowPrivate,
    });
    return probe.status === 200;
  } catch {
    return false;
  }
}

export function createVoiceKit(options: VoiceKitOptions): { ready: boolean; router: Router } {
  const now = options.now ?? Date.now;
  const key = options.key?.trim();
  const dir = resolve(options.dir);
  const ready = Boolean(key) && Object.keys(KIT_FILES).every((name) => existsSync(join(dir, name)));
  const limiter = createRateLimiter(40, 10 * 60_000, now);

  function authorized(req: Request, res: Response): boolean {
    if (!ready || !key) {
      res.status(404).json({ error: 'Not found' });
      return false;
    }
    const wait = limiter.hit(options.clientOf(req));
    if (wait) {
      res.setHeader('Retry-After', String(wait));
      res.status(429).json({ error: 'Too many requests' });
      return false;
    }
    const given = Buffer.from(req.get('authorization') ?? '');
    const expected = Buffer.from(`Bearer ${key}`);
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
      res.status(401).json({ error: 'Wrong voice kit key' });
      return false;
    }
    return true;
  }

  const router = express.Router();

  router.post('/register', express.json({ limit: '10kb' }), async (req, res) => {
    if (!authorized(req, res)) return;
    const body = (req.body ?? {}) as Record<string, unknown>;
    const text = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
    const clean = (v: unknown, max: number) => text(v, max).replace(/[^\w .()\-:/]/gu, '');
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
    const online = await voiceServerOnline(url.toString(), { timeoutMs: 8000, allowPrivate: options.allowPrivateNetwork });
    if (!online) throw new TtsError(502, 'The app could not reach that address yet', true);

    const connection: VoiceServerConnection = {
      url: url.toString(),
      token,
      voice: clean(body.voice, 64) || 'my-voice',
      model: clean(body.model, 80) || null,
      device: clean(body.device, 80) || null,
      connectedAt: new Date(now()).toISOString(),
    };
    options.connect(connection);
    options.log?.(`[voice-kit] voice server connected: ${connection.model ?? 'unknown model'} on ${connection.device ?? 'unknown device'}`);
    res.json({ ok: true });
  });

  router.get('/:file', (req, res) => {
    if (!authorized(req, res)) return;
    const name = req.params.file as keyof typeof KIT_FILES;
    if (!Object.hasOwn(KIT_FILES, name)) return void res.status(404).json({ error: 'Not found' });
    res.type(KIT_FILES[name]).sendFile(join(dir, name));
  });

  return { ready, router };
}
