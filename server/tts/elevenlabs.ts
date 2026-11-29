// Adapted from comprosody-reader server/routes/speech.ts: the same endpoint,
// model, and alignment validation, reshaped into a provider for this app.
import { TtsError, wordSpans, type SpokenWord, type SynthesisResult, type TtsProvider, type Voice } from './types.ts';

const BASE_URL = 'https://api.elevenlabs.io';
const OUTPUT_FORMAT = 'mp3_44100_128';
const MAX_AUDIO_BYTES = 25 * 1024 * 1024;

type Fetch = typeof globalThis.fetch;

interface Alignment {
  characters: string[];
  starts: number[];
  ends: number[];
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function invalid(): never {
  throw new TtsError(502, 'ElevenLabs returned an invalid timed speech response');
}

export function parseAlignment(value: unknown, expectedText: string): Alignment {
  if (
    !isRecord(value) ||
    !Array.isArray(value.characters) ||
    !Array.isArray(value.character_start_times_seconds) ||
    !Array.isArray(value.character_end_times_seconds)
  ) invalid();
  const characters = value.characters as unknown[];
  const starts = value.character_start_times_seconds as unknown[];
  const ends = value.character_end_times_seconds as unknown[];
  if (
    characters.length === 0 ||
    starts.length !== characters.length ||
    ends.length !== characters.length ||
    characters.some((c) => typeof c !== 'string') ||
    characters.join('') !== expectedText
  ) invalid();
  for (let i = 0; i < characters.length; i += 1) {
    const s = starts[i];
    const e = ends[i];
    if (
      typeof s !== 'number' || !Number.isFinite(s) || s < 0 ||
      typeof e !== 'number' || !Number.isFinite(e) || e < s ||
      (i > 0 && s < (starts[i - 1] as number))
    ) invalid();
  }
  return { characters: characters as string[], starts: starts as number[], ends: ends as number[] };
}

/**
 * Collapse per-character alignment onto words. ElevenLabs returns one entry
 * per UTF-16 code unit of the input, so offsets line up with String indices.
 */
export function alignmentToWords(text: string, alignment: Alignment): SpokenWord[] {
  // Map code-unit offset -> alignment index (characters may be multi-unit).
  const indexAt: number[] = new Array(text.length);
  let offset = 0;
  alignment.characters.forEach((ch, i) => {
    for (let k = 0; k < ch.length; k += 1) indexAt[offset + k] = i;
    offset += ch.length;
  });
  return wordSpans(text).map((span) => {
    const first = indexAt[span.charStart] as number;
    const last = indexAt[span.charEnd - 1] as number;
    return {
      ...span,
      start: alignment.starts[first] as number,
      end: alignment.ends[last] as number,
    };
  });
}

export function createElevenLabsProvider(options: {
  apiKey: string;
  model?: string;
  voiceId?: string;
  fetchImpl?: Fetch;
  timeoutMs?: number;
}): TtsProvider {
  const fetchImpl = options.fetchImpl ?? ((i: Parameters<Fetch>[0], init?: Parameters<Fetch>[1]) => globalThis.fetch(i, init));
  const model = options.model || 'eleven_multilingual_v2';
  const timeoutMs = options.timeoutMs ?? 60_000;

  async function call(url: URL, init: RequestInit, signal?: AbortSignal): Promise<Response> {
    const timeout = AbortSignal.timeout(timeoutMs);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    try {
      return await fetchImpl(url, { ...init, signal: combined });
    } catch {
      if (timeout.aborted) throw new TtsError(504, 'ElevenLabs timed out');
      throw new TtsError(502, 'Could not reach ElevenLabs');
    }
  }

  return {
    id: 'elevenlabs',
    modelId: `elevenlabs:${model}`,
    defaultVoiceId: () => options.voiceId,

    async listVoices(): Promise<Voice[]> {
      const url = new URL('/v2/voices', BASE_URL);
      url.searchParams.set('page_size', '100');
      const res = await call(url, { headers: { 'xi-api-key': options.apiKey } });
      if (!res.ok) throw new TtsError(502, `ElevenLabs voice list failed (${res.status})`);
      const body: unknown = await res.json().catch(() => undefined);
      if (!isRecord(body) || !Array.isArray(body.voices)) throw new TtsError(502, 'ElevenLabs returned an invalid voice list');
      return body.voices.flatMap((v): Voice[] =>
        isRecord(v) && typeof v.voice_id === 'string' && typeof v.name === 'string'
          ? [{ id: v.voice_id, name: v.name, category: typeof v.category === 'string' ? v.category : null }]
          : [],
      );
    },

    async synthesize(text: string, voiceId: string, signal?: AbortSignal): Promise<SynthesisResult> {
      if (!/^[A-Za-z0-9_-]{1,128}$/u.test(voiceId)) throw new TtsError(400, 'Invalid voice ID');
      const url = new URL(`/v1/text-to-speech/${encodeURIComponent(voiceId)}/with-timestamps`, BASE_URL);
      url.searchParams.set('output_format', OUTPUT_FORMAT);
      const res = await call(
        url,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'xi-api-key': options.apiKey },
          body: JSON.stringify({ text, model_id: model }),
        },
        signal,
      );
      if (!res.ok) {
        const status = res.status === 401 ? 502 : res.status === 429 ? 429 : 502;
        throw new TtsError(status, `ElevenLabs text-to-speech failed (${res.status})`);
      }
      const body: unknown = await res.json().catch(() => undefined);
      if (!isRecord(body) || typeof body.audio_base64 !== 'string') invalid();
      const audio = Buffer.from(body.audio_base64 as string, 'base64');
      if (audio.byteLength === 0 || audio.byteLength > MAX_AUDIO_BYTES) invalid();
      const alignment = parseAlignment(body.alignment, text);
      return { audio, mimeType: 'audio/mpeg', timing: 'exact', words: alignmentToWords(text, alignment) };
    },
  };
}
