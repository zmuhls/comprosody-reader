import { estimateWordTiming, TtsError, type SynthesisResult, type TtsProvider, type Voice } from './types.ts';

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
 * lengths and scaled to the clip in the browser.
 */
export function createQwenProvider(options: {
  url: string;
  token?: string;
  voiceId?: string;
  timeoutMs?: number;
}): TtsProvider {
  const voice = options.voiceId || 'default';
  return {
    id: 'qwen',
    modelId: `qwen:${options.url}`,
    defaultVoiceId: () => voice,
    async listVoices(): Promise<Voice[]> {
      return [{ id: voice, name: `Qwen clone (${voice})`, category: 'cloned' }];
    },
    async synthesize(text: string, voiceId: string, signal?: AbortSignal): Promise<SynthesisResult> {
      const timeout = AbortSignal.timeout(options.timeoutMs ?? 180_000);
      let res: Response;
      try {
        res = await fetch(options.url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}),
          },
          body: JSON.stringify({ text, voice: voiceId }),
          signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        });
      } catch {
        throw new TtsError(timeout.aborted ? 504 : 502, 'Could not reach the Qwen TTS server');
      }
      if (!res.ok) throw new TtsError(502, `Qwen TTS failed (${res.status})`);
      const mimeType = (res.headers.get('content-type') || 'audio/wav').split(';')[0]!.trim();
      if (!mimeType.startsWith('audio/')) throw new TtsError(502, 'Qwen TTS did not return audio');
      const audio = Buffer.from(await res.arrayBuffer());
      if (audio.byteLength === 0) throw new TtsError(502, 'Qwen TTS returned empty audio');
      return { audio, mimeType, timing: 'estimated', words: estimateWordTiming(text) };
    },
  };
}
