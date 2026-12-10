import { NetError, safeRequest } from '../net.ts';
import { estimateWordTiming, TtsError, withRetry, type SynthesisResult, type TtsProvider, type Voice } from './types.ts';

/**
 * Qwen voice-clone provider: a thin client for a self-hosted TTS server
 * (for example Qwen3-TTS running on a Mac Studio or a GPU box behind a
 * tunnel). Contract the server must meet:
 *
 *   POST {QWEN_TTS_URL}            JSON { "text": string, "voice": string }
 *   Authorization: Bearer {QWEN_TTS_TOKEN}   (only if a token is set)
 *   -> 200 with audio bytes (audio/wav or audio/mpeg)
 *
 * The server returns no alignment, so word timing is estimated from word
 * lengths and scaled to the clip in the browser. The address must be public:
 * requests to private or internal addresses are refused.
 */
export function createQwenProvider(options: {
  url: string;
  token?: string;
  voiceId?: string;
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
        timeoutMs: options.timeoutMs ?? 180_000,
        maxBytes: 80 * 1024 * 1024,
        signal,
        allowPrivate: options.allowPrivate,
      });
    } catch (error) {
      if (error instanceof NetError && (error.code === 'blocked' || error.code === 'bad_url')) {
        throw new TtsError(400, 'The Qwen server address must be a public https address.');
      }
      if (error instanceof NetError && error.code === 'timeout') {
        throw new TtsError(504, 'The Qwen voice server took too long to respond.', true);
      }
      throw new TtsError(502, 'Could not reach the Qwen voice server. Is it running?', true);
    }
    if (res.status === 401 || res.status === 403) throw new TtsError(502, 'The Qwen voice server rejected the access token.');
    if (res.status >= 500 || res.status === 429) throw new TtsError(502, `The Qwen voice server had a problem (${res.status}).`, true);
    if (res.status < 200 || res.status >= 300) throw new TtsError(502, `The Qwen voice server refused the request (${res.status}).`);
    const mimeType = String(res.headers['content-type'] ?? 'audio/wav').split(';')[0]!.trim().toLowerCase();
    if (!mimeType.startsWith('audio/')) throw new TtsError(502, 'The Qwen voice server did not return audio.');
    if (res.body.byteLength === 0) throw new TtsError(502, 'The Qwen voice server returned empty audio.', true);
    return { audio: res.body, mimeType, timing: 'estimated', words: estimateWordTiming(text) };
  }

  return {
    id: 'qwen',
    modelId: `qwen:${options.url}`,
    defaultVoiceId: () => voice,
    async listVoices(): Promise<Voice[]> {
      return [{ id: voice, name: `Qwen clone (${voice})`, category: 'cloned' }];
    },
    synthesize(text: string, voiceId: string, signal?: AbortSignal): Promise<SynthesisResult> {
      return withRetry(() => request(text, voiceId, signal), { retries: options.retries ?? 1, baseMs: 1500, sleep: options.sleep, signal });
    },
  };
}
