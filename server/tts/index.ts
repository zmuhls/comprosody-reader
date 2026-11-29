import { createElevenLabsProvider } from './elevenlabs.ts';
import { createQwenProvider } from './qwen.ts';
import type { TtsProvider } from './types.ts';

/** TTS_PROVIDER=elevenlabs (default) or qwen. Returns null when unconfigured. */
export function providerFromEnv(env = process.env): TtsProvider | null {
  const choice = (env.TTS_PROVIDER || 'elevenlabs').toLowerCase();
  if (choice === 'qwen') {
    if (!env.QWEN_TTS_URL) return null;
    return createQwenProvider({ url: env.QWEN_TTS_URL, token: env.QWEN_TTS_TOKEN, voiceId: env.QWEN_VOICE_ID });
  }
  if (!env.ELEVENLABS_API_KEY) return null;
  return createElevenLabsProvider({
    apiKey: env.ELEVENLABS_API_KEY,
    model: env.ELEVENLABS_MODEL,
    voiceId: env.ELEVENLABS_VOICE_ID,
  });
}
