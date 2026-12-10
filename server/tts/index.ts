import { createElevenLabsProvider } from './elevenlabs.ts';
import { createQwenProvider } from './qwen.ts';
import type { TtsProvider } from './types.ts';

/**
 * Voice settings. Each value comes from the in-app Settings dialog when
 * saved there, otherwise from the matching environment variable.
 */
export interface VoiceConfig {
  provider: 'elevenlabs' | 'qwen';
  elevenlabsApiKey?: string;
  elevenlabsVoiceId?: string;
  elevenlabsModel?: string;
  qwenUrl?: string;
  qwenToken?: string;
  qwenVoiceId?: string;
  qwenModel?: string;
}

/**
 * How each provider's work is cut up. A cloud voice takes long passages and a
 * couple of requests at once. A voice server on a home GPU answers sooner on
 * short passages and makes one at a time; a tunnel in front of it also drops
 * any request left waiting too long, so those are sent strictly one by one.
 */
export const PROVIDER_TRAITS: Record<VoiceConfig['provider'], { passageChars: number; atOnce: number }> = {
  elevenlabs: { passageChars: 1800, atOnce: 2 },
  qwen: { passageChars: 700, atOnce: 1 },
};

export const SETTING_ENV: Record<keyof VoiceConfig, string> = {
  provider: 'TTS_PROVIDER',
  elevenlabsApiKey: 'ELEVENLABS_API_KEY',
  elevenlabsVoiceId: 'ELEVENLABS_VOICE_ID',
  elevenlabsModel: 'ELEVENLABS_MODEL',
  qwenUrl: 'QWEN_TTS_URL',
  qwenToken: 'QWEN_TTS_TOKEN',
  qwenVoiceId: 'QWEN_VOICE_ID',
  qwenModel: 'QWEN_MODEL',
};

export function resolveConfig(
  saved: (key: string) => string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): VoiceConfig {
  const pick = (key: keyof VoiceConfig) => saved(key) || env[SETTING_ENV[key]] || undefined;
  return {
    provider: pick('provider')?.toLowerCase() === 'qwen' ? 'qwen' : 'elevenlabs',
    elevenlabsApiKey: pick('elevenlabsApiKey'),
    elevenlabsVoiceId: pick('elevenlabsVoiceId'),
    elevenlabsModel: pick('elevenlabsModel'),
    qwenUrl: pick('qwenUrl'),
    qwenToken: pick('qwenToken'),
    qwenVoiceId: pick('qwenVoiceId'),
    qwenModel: pick('qwenModel'),
  };
}

export interface ProviderDeps {
  fetchImpl?: typeof globalThis.fetch;
  sleep?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
  /** Tests only: lets the Qwen provider reach loopback. */
  allowPrivateNetwork?: boolean;
}

/** Returns null when the chosen provider is not configured yet. */
export function providerFromConfig(config: VoiceConfig, deps: ProviderDeps = {}): TtsProvider | null {
  if (config.provider === 'qwen') {
    if (!config.qwenUrl) return null;
    return createQwenProvider({
      url: config.qwenUrl,
      token: config.qwenToken,
      voiceId: config.qwenVoiceId,
      model: config.qwenModel,
      sleep: deps.sleep,
      allowPrivate: deps.allowPrivateNetwork,
    });
  }
  if (!config.elevenlabsApiKey) return null;
  return createElevenLabsProvider({
    apiKey: config.elevenlabsApiKey,
    model: config.elevenlabsModel,
    voiceId: config.elevenlabsVoiceId,
    fetchImpl: deps.fetchImpl,
    sleep: deps.sleep,
    log: deps.log,
  });
}
