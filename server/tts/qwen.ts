import { NetError, safeRequest } from '../net.ts';
import { estimateWordTiming, TtsError, withRetry, wordSpans, type SpokenWord, type SynthesisResult, type TtsProvider, type Voice } from './types.ts';

/**
 * Qwen voice-clone provider: a thin client for a self-hosted TTS server
 * (legion/qwen_voice_server.py in this repo, or anything with the same
 * contract):
 *
 *   POST {url}                     JSON { "text": string, "voice": string }
 *   Authorization: Bearer {token}  (only if a token is set)
 *   -> 200 with audio bytes (audio/mpeg or audio/wav)
 *   -> optional header X-Segments: [[endOffsetInText, seconds], ...]
 *
 * With X-Segments (the server generated the text piece by piece and knows
 * where each piece ends in the audio) words are timed within each piece, so
 * the highlight is never more than a sentence or two from exact. Without it,
 * timing is estimated across the whole clip. The address must be public:
 * requests to private or internal addresses are refused.
 */

/** Spread the words of each piece across that piece's share of the audio. */
export function wordsFromSegments(text: string, header: unknown): SpokenWord[] | null {
  let segments: unknown;
  try {
    segments = typeof header === 'string' ? JSON.parse(header) : null;
  } catch {
    return null;
  }
  if (!Array.isArray(segments) || segments.length === 0 || segments.length > 500) return null;
  const spans = wordSpans(text);
  const words: SpokenWord[] = [];
  let next = 0;
  let fromSeconds = 0;
  let fromOffset = 0;
  for (const segment of segments) {
    if (!Array.isArray(segment) || segment.length !== 2) return null;
    const [endOffset, endSeconds] = segment as [unknown, unknown];
    if (
      typeof endOffset !== 'number' || typeof endSeconds !== 'number' ||
      !Number.isFinite(endOffset) || !Number.isFinite(endSeconds) ||
      endOffset <= fromOffset || endSeconds < fromSeconds
    ) return null;
    const first = next;
    while (next < spans.length && (spans[next] as { charStart: number }).charStart < endOffset) next += 1;
    const piece = spans.slice(first, next);
    if (piece.length > 0) {
      const start = (piece[0] as { charStart: number }).charStart;
      const end = (piece[piece.length - 1] as { charEnd: number }).charEnd;
      // Fractions within the piece, scaled to the piece's place in the clip.
      for (const w of estimateWordTiming(text.slice(start, end))) {
        words.push({
          charStart: start + w.charStart,
          charEnd: start + w.charEnd,
          start: fromSeconds + w.start * (endSeconds - fromSeconds),
          end: fromSeconds + w.end * (endSeconds - fromSeconds),
        });
      }
    }
    fromSeconds = endSeconds;
    fromOffset = endOffset;
  }
  return next === spans.length && words.length === spans.length ? words : null;
}

export function createQwenProvider(options: {
  url: string;
  token?: string;
  voiceId?: string;
  /** Name of the model the server runs; part of the cache key. */
  model?: string;
  timeoutMs?: number;
  retries?: number;
  sleep?: (ms: number) => Promise<void>;
  /** Tests only. */
  allowPrivate?: boolean;
}): TtsProvider {
  const voice = options.voiceId || 'default';

  async function request(text: string, voiceId: string, signal?: AbortSignal): Promise<SynthesisResult> {
    let res;
    try {
      res = await safeRequest(new URL(options.url), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}),
        },
        body: JSON.stringify({ text, voice: voiceId }),
        // A home GPU may take a while on a long passage, or be busy with the one before.
        timeoutMs: options.timeoutMs ?? 300_000,
        maxBytes: 80 * 1024 * 1024,
        signal,
        allowPrivate: options.allowPrivate,
      });
    } catch (error) {
      if (error instanceof NetError && (error.code === 'blocked' || error.code === 'bad_url')) {
        throw new TtsError(400, 'The voice server address must be a public https address.');
      }
      if (error instanceof NetError && error.code === 'timeout') {
        throw new TtsError(504, 'Your voice server took too long to respond.', true);
      }
      throw new TtsError(502, 'Your voice server is not answering. Start it, then try again.', true);
    }
    // A stopped tunnel answers with a gateway error rather than refusing the connection.
    // The tunnel waited its limit (100 seconds) for the computer to finish.
    // The computer keeps the finished audio, so asking again usually succeeds at once.
    if (res.status === 524 || res.status === 504) {
      throw new TtsError(504, 'Your voice server is taking a long time on this passage. Trying again.', true);
    }
    if (res.status === 502 || res.status === 503 || res.status === 530 || res.status === 1033) {
      throw new TtsError(502, 'Your voice server is not answering. Start it, then try again.', true);
    }
    if (res.status === 401 || res.status === 403) {
      throw new TtsError(502, 'Your voice server rejected the access token. Restart it so it can reconnect.');
    }
    if (res.status >= 500 || res.status === 429) throw new TtsError(502, `Your voice server had a problem (${res.status}).`, true);
    if (res.status < 200 || res.status >= 300) throw new TtsError(502, `Your voice server refused the request (${res.status}).`);
    const mimeType = String(res.headers['content-type'] ?? 'audio/wav').split(';')[0]!.trim().toLowerCase();
    if (!mimeType.startsWith('audio/')) throw new TtsError(502, 'Your voice server did not return audio.');
    if (res.body.byteLength === 0) throw new TtsError(502, 'Your voice server returned empty audio.', true);
    const timed = wordsFromSegments(text, res.headers['x-segments']);
    if (timed) return { audio: res.body, mimeType, timing: 'exact', words: timed };
    return { audio: res.body, mimeType, timing: 'estimated', words: estimateWordTiming(text) };
  }

  return {
    id: 'qwen',
    // The address changes each time a tunnel restarts; the model and voice do
    // not, so saved audio stays valid across restarts.
    modelId: `qwen:${options.model || 'server'}`,
    defaultVoiceId: () => voice,
    async listVoices(): Promise<Voice[]> {
      return [{ id: voice, name: 'My voice (Qwen)', category: 'cloned' }];
    },
    synthesize(text: string, voiceId: string, signal?: AbortSignal): Promise<SynthesisResult> {
      return withRetry(() => request(text, voiceId, signal), { retries: options.retries ?? 1, baseMs: 1500, sleep: options.sleep, signal });
    },
  };
}
