/**
 * One spoken word, in chunk-local character offsets.
 *
 * When `timing` is "exact", start/end are seconds from the provider's
 * alignment. When "estimated", start/end are fractions (0..1) of the clip's
 * duration and the browser scales them once the audio's length is known.
 */
export interface SpokenWord {
  charStart: number;
  charEnd: number;
  start: number;
  end: number;
}

export interface SynthesisResult {
  audio: Buffer;
  mimeType: string;
  timing: 'exact' | 'estimated';
  words: SpokenWord[];
}

export interface Voice {
  id: string;
  name: string;
  category: string | null;
}

/** The provider's own quota for the current billing period, in characters. */
export interface ProviderUsage {
  used: number;
  limit: number;
  resetsAt: string | null;
}

export interface TtsProvider {
  readonly id: string;
  /** Identifies everything that changes the audio, for the cache key. */
  readonly modelId: string;
  defaultVoiceId(): string | undefined;
  listVoices(): Promise<Voice[]>;
  synthesize(text: string, voiceId: string, signal?: AbortSignal): Promise<SynthesisResult>;
  usage?(): Promise<ProviderUsage | null>;
}

export class TtsError extends Error {
  readonly status: number;
  /** True when the same request may succeed if sent again. */
  readonly retryable: boolean;
  /** A wait the provider asked for, when it named one. */
  retryAfterMs?: number;

  constructor(status: number, message: string, retryable = false) {
    super(message);
    this.name = 'TtsError';
    this.status = status;
    this.retryable = retryable;
  }
}

const sleepFor = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Re-run a provider call that failed in a way worth retrying, with backoff. */
export async function withRetry<T>(
  task: (attempt: number) => Promise<T>,
  options: { retries: number; baseMs?: number; sleep?: (ms: number) => Promise<void>; signal?: AbortSignal },
): Promise<T> {
  const { retries, baseMs = 700, sleep = sleepFor } = options;
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await task(attempt);
    } catch (error) {
      const retryable = error instanceof TtsError && error.retryable;
      if (!retryable || attempt >= retries || options.signal?.aborted) throw error;
      const backoff = baseMs * 2 ** attempt + Math.random() * 250;
      await sleep(Math.min(error.retryAfterMs ?? backoff, 8000));
    }
  }
}

/** Word spans (\S+ runs) of a string, the same rule the browser uses. */
export function wordSpans(text: string): Array<{ charStart: number; charEnd: number }> {
  const spans: Array<{ charStart: number; charEnd: number }> = [];
  for (const match of text.matchAll(/\S+/gu)) {
    spans.push({ charStart: match.index, charEnd: match.index + match[0].length });
  }
  return spans;
}

/**
 * Timing for audio that arrives without usable alignment: each word gets a
 * share of the clip proportional to its length plus a fixed pause weight.
 */
export function estimateWordTiming(text: string): SpokenWord[] {
  const spans = wordSpans(text);
  const weights = spans.map((s) => {
    const word = text.slice(s.charStart, s.charEnd);
    return word.length + 2 + (/[.!?;:]$/u.test(word) ? 4 : /,$/u.test(word) ? 2 : 0);
  });
  const total = weights.reduce((a, b) => a + b, 0) || 1;
  let cursor = 0;
  return spans.map((s, i) => {
    const start = cursor / total;
    cursor += weights[i] as number;
    return { ...s, start, end: cursor / total };
  });
}
