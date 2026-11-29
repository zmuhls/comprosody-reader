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

export interface TtsProvider {
  readonly id: string;
  /** Identifies everything that changes the audio, for the cache key. */
  readonly modelId: string;
  defaultVoiceId(): string | undefined;
  listVoices(): Promise<Voice[]>;
  synthesize(text: string, voiceId: string, signal?: AbortSignal): Promise<SynthesisResult>;
}

export class TtsError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = 'TtsError';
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
 * Timing for providers that return audio without alignment: each word gets a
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
