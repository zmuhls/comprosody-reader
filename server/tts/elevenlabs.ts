// Adapted from comprosody-reader server/routes/speech.ts: the same endpoint
// and model, reshaped into a provider for this app.
import {
  estimateWordTiming,
  TtsError,
  withRetry,
  wordSpans,
  type ProviderUsage,
  type SpokenWord,
  type SynthesisResult,
  type TtsProvider,
  type Voice,
} from './types.ts';

const BASE_URL = 'https://api.elevenlabs.io';
const OUTPUT_FORMAT = 'mp3_44100_128';
const MAX_AUDIO_BYTES = 25 * 1024 * 1024;
const MAX_VOICE_PAGES = 10;

type Fetch = typeof globalThis.fetch;

export interface Alignment {
  characters: string[];
  starts: number[];
  ends: number[];
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Shape and ordering checks only. Returns null when the alignment is unusable. */
export function parseAlignment(value: unknown): Alignment | null {
  if (
    !isRecord(value) ||
    !Array.isArray(value.characters) ||
    !Array.isArray(value.character_start_times_seconds) ||
    !Array.isArray(value.character_end_times_seconds)
  ) return null;
  const characters = value.characters as unknown[];
  const starts = value.character_start_times_seconds as unknown[];
  const ends = value.character_end_times_seconds as unknown[];
  if (characters.length === 0 || starts.length !== characters.length || ends.length !== characters.length) return null;
  for (let i = 0; i < characters.length; i += 1) {
    const s = starts[i];
    const e = ends[i];
    if (
      typeof characters[i] !== 'string' ||
      typeof s !== 'number' || !Number.isFinite(s) || s < 0 ||
      typeof e !== 'number' || !Number.isFinite(e) || e < s ||
      (i > 0 && s < (starts[i - 1] as number))
    ) return null;
  }
  return { characters: characters as string[], starts: starts as number[], ends: ends as number[] };
}

/**
 * Collapse per-character alignment onto the words of `text`.
 *
 * Matching ignores whitespace on both sides, so timing survives a provider
 * that trims or collapses spaces and line breaks. Any other difference
 * returns null and the caller falls back to estimated timing.
 */
export function alignWords(text: string, alignment: Alignment): SpokenWord[] | null {
  const units: string[] = [];
  const starts: number[] = [];
  const ends: number[] = [];
  alignment.characters.forEach((entry, i) => {
    for (let k = 0; k < entry.length; k += 1) {
      const unit = entry[k] as string;
      if (/\s/u.test(unit)) continue;
      units.push(unit);
      starts.push(alignment.starts[i] as number);
      ends.push(alignment.ends[i] as number);
    }
  });

  const words: SpokenWord[] = [];
  let cursor = 0;
  for (const span of wordSpans(text)) {
    const first = cursor;
    for (let k = span.charStart; k < span.charEnd; k += 1) {
      if (units[cursor] !== text[k]) return null;
      cursor += 1;
    }
    words.push({ ...span, start: starts[first] as number, end: ends[cursor - 1] as number });
  }
  return cursor === units.length ? words : null;
}

/**
 * Turn an ElevenLabs error response into a message a reader can act on.
 * The API reports the cause in `detail.status`, `detail.code` and
 * `detail.type` (an invalid key, for one, arrives as HTTP 400 with the code
 * `invalid_api_key`), so the HTTP status alone is only a fallback.
 */
export function errorFromResponse(status: number, body: unknown): TtsError {
  const detail = isRecord(body) ? body.detail : undefined;
  const field = (name: string) => (isRecord(detail) && typeof detail[name] === 'string' ? (detail[name] as string).toLowerCase() : '');
  const codes = `${field('status')} ${field('code')} ${field('type')}`;
  const has = (...needles: string[]) => needles.some((n) => codes.includes(n));
  const said = (isRecord(detail) && typeof detail.message === 'string' ? detail.message : typeof detail === 'string' ? detail : '')
    .replace(/\s+/gu, ' ')
    .trim()
    .slice(0, 180);

  if (has('quota')) return new TtsError(402, 'Your ElevenLabs credits for this period are used up.');
  if (has('missing_permission', 'permission_denied')) {
    return new TtsError(502, 'Your ElevenLabs key lacks text-to-speech permission. Create a key with that access.');
  }
  if (has('unusual_activity')) {
    return new TtsError(502, 'ElevenLabs blocked this request for unusual activity. A paid plan lifts that block.');
  }
  if (has('invalid_api_key', 'unauthorized', 'needs_authorization', 'authentication')) {
    return new TtsError(502, 'ElevenLabs rejected the API key. Update it in Settings.');
  }
  if (has('voice_not_found', 'voice_does_not_exist')) {
    return new TtsError(400, 'That voice is no longer on your ElevenLabs account. Pick another voice.');
  }
  if (has('too_many_concurrent', 'system_busy', 'rate_limit')) return new TtsError(429, 'ElevenLabs is busy. Trying again shortly.', true);

  if (status === 401 || status === 403) return new TtsError(502, 'ElevenLabs rejected the API key. Update it in Settings.');
  if (status === 404) return new TtsError(400, 'That voice is no longer on your ElevenLabs account. Pick another voice.');
  if (status === 429) return new TtsError(429, 'ElevenLabs is busy. Trying again shortly.', true);
  if (status >= 500) return new TtsError(502, `ElevenLabs had a problem (${status}). Trying again shortly.`, true);
  return new TtsError(502, said ? `ElevenLabs refused this passage: ${said}` : `ElevenLabs could not read this passage (${status}).`);
}

export function createElevenLabsProvider(options: {
  apiKey: string;
  model?: string;
  voiceId?: string;
  fetchImpl?: Fetch;
  timeoutMs?: number;
  retries?: number;
  sleep?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
}): TtsProvider {
  const fetchImpl = options.fetchImpl ?? ((i: Parameters<Fetch>[0], init?: Parameters<Fetch>[1]) => globalThis.fetch(i, init));
  const model = options.model || 'eleven_multilingual_v2';
  const timeoutMs = options.timeoutMs ?? 60_000;
  const retries = options.retries ?? 2;
  const log = options.log ?? (() => {});

  /** One HTTP call. Network failures and timeouts are retryable. */
  async function call(url: URL, init: RequestInit, signal?: AbortSignal): Promise<Response> {
    const timeout = AbortSignal.timeout(timeoutMs);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let res: Response;
    try {
      res = await fetchImpl(url, { ...init, signal: combined });
    } catch {
      if (signal?.aborted) throw new TtsError(499, 'Cancelled');
      if (timeout.aborted) throw new TtsError(504, 'ElevenLabs took too long to respond.', true);
      throw new TtsError(502, 'Could not reach ElevenLabs.', true);
    }
    if (res.ok) return res;
    const body: unknown = await res.json().catch(() => undefined);
    const error = errorFromResponse(res.status, body);
    const retryAfter = Number(res.headers.get('retry-after'));
    if (error.retryable && Number.isFinite(retryAfter) && retryAfter > 0) error.retryAfterMs = retryAfter * 1000;
    throw error;
  }

  const authHeaders = { 'xi-api-key': options.apiKey };

  return {
    id: 'elevenlabs',
    modelId: `elevenlabs:${model}`,
    defaultVoiceId: () => options.voiceId,

    async listVoices(): Promise<Voice[]> {
      const voices: Voice[] = [];
      let pageToken: string | undefined;
      for (let page = 0; page < MAX_VOICE_PAGES; page += 1) {
        const url = new URL('/v2/voices', BASE_URL);
        url.searchParams.set('page_size', '100');
        if (pageToken) url.searchParams.set('next_page_token', pageToken);
        const res = await withRetry(() => call(url, { headers: authHeaders }), { retries: 1, sleep: options.sleep });
        const body: unknown = await res.json().catch(() => undefined);
        if (!isRecord(body) || !Array.isArray(body.voices)) throw new TtsError(502, 'ElevenLabs returned an invalid voice list.');
        for (const v of body.voices) {
          if (isRecord(v) && typeof v.voice_id === 'string' && typeof v.name === 'string') {
            voices.push({ id: v.voice_id, name: v.name, category: typeof v.category === 'string' ? v.category : null });
          }
        }
        if (body.has_more !== true || typeof body.next_page_token !== 'string') break;
        pageToken = body.next_page_token;
      }
      // Your own clones first, then the rest by name.
      const rank = (v: Voice) => (v.category === 'cloned' || v.category === 'professional' ? 0 : 1);
      return voices.sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
    },

    async synthesize(text: string, voiceId: string, signal?: AbortSignal): Promise<SynthesisResult> {
      if (!/^[A-Za-z0-9_-]{1,128}$/u.test(voiceId)) throw new TtsError(400, 'Invalid voice ID');
      const url = new URL(`/v1/text-to-speech/${encodeURIComponent(voiceId)}/with-timestamps`, BASE_URL);
      url.searchParams.set('output_format', OUTPUT_FORMAT);
      const init: RequestInit = {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders },
        body: JSON.stringify({ text, model_id: model }),
      };

      const body = await withRetry(
        async () => {
          const res = await call(url, init, signal);
          const parsed: unknown = await res.json().catch(() => undefined);
          if (!isRecord(parsed) || typeof parsed.audio_base64 !== 'string' || parsed.audio_base64.length === 0) {
            throw new TtsError(502, 'ElevenLabs returned no audio. Trying again shortly.', true);
          }
          return parsed;
        },
        { retries, sleep: options.sleep, signal },
      );

      const audio = Buffer.from(body.audio_base64 as string, 'base64');
      if (audio.byteLength === 0 || audio.byteLength > MAX_AUDIO_BYTES) {
        throw new TtsError(502, 'ElevenLabs returned unusable audio.');
      }
      // Audio is what matters. If the timing data is missing or does not line
      // up with the text, keep the audio and estimate the timing instead.
      const alignment = parseAlignment(body.alignment);
      const words = alignment ? alignWords(text, alignment) : null;
      if (words) return { audio, mimeType: 'audio/mpeg', timing: 'exact', words };
      log(`[tts] elevenlabs alignment unusable for a ${text.length}-char passage; using estimated timing`);
      return { audio, mimeType: 'audio/mpeg', timing: 'estimated', words: estimateWordTiming(text) };
    },

    async usage(): Promise<ProviderUsage | null> {
      try {
        const res = await call(new URL('/v1/user/subscription', BASE_URL), { headers: authHeaders });
        const body: unknown = await res.json().catch(() => undefined);
        if (!isRecord(body) || typeof body.character_count !== 'number' || typeof body.character_limit !== 'number') return null;
        const reset = body.next_character_count_reset_unix;
        return {
          used: body.character_count,
          limit: body.character_limit,
          resetsAt: typeof reset === 'number' && reset > 0 ? new Date(reset * 1000).toISOString() : null,
        };
      } catch {
        return null; // keys without user-read access simply show no quota
      }
    },
  };
}
