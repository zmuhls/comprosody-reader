# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project

Comprosody — oral dictation to refined prose. Records speech, transcribes via local faster-whisper or optional ElevenLabs Scribe with word-level timestamps, computes prosody metrics (pace, energy, fluency, lexical density), then refines the transcript through Claude with genre-aware, prosody-informed system prompts.

## Commands

```bash
npm run dev          # Vite dev server (frontend, port 5173)
npm run server       # Express backend with tsx --watch (port 3001)
npm run build        # tsc -b && vite build
npm run lint         # eslint
npm test             # vitest run (all tests)
npm run test:server  # server/provider tests only
npm run test:watch   # vitest in watch mode
npm run diagnostic   # prosody pipeline diagnostic script
```

Run a single test file: `npx vitest run src/lib/comprosody.test.ts`

Both `dev` and `server` must run simultaneously. The Vite dev server proxies `/api/*` to `127.0.0.1:3001`.

Local transcription does not require a cloud key and needs `pip install faster-whisper`. `ANTHROPIC_API_KEY` is required only for refinement routes. ElevenLabs transcription requires `ELEVENLABS_API_KEY`; select it with `TRANSCRIPTION_PROVIDER=elevenlabs` or per request with `POST /api/transcribe?provider=elevenlabs`.

## Architecture

### Two-process model
- **Frontend** (React 19 + Vite + Tailwind 4): SPA with a directory tree, Tiptap/Markdown editor, collapsed recording/refinement dock, and local voice profile
- **Backend** (Express + tsx): proxies Claude API calls (no API keys in browser), dispatches transcription to local faster-whisper or ElevenLabs Scribe

### Data flow
```
Record → [MediaRecorder + AudioAnalyser]
  → Stop → audio blob POST /api/transcribe
  → selected provider returns {transcript, words: [{word, start, end}]}
  → User clicks Refine → buildSystemPrompt(genre, prosody, voiceConfig)
  → POST /api/refine (SSE streaming) → configured Anthropic model
  → Streamed refined text displayed in editor
```

### State management
Two React contexts (useReducer, no external state library):
- **AppContext** (`src/context/AppContext.tsx`): entries, directories, activeEntryId, refinementSettings. Persisted to localStorage.
- **RecordingContext** (`src/context/RecordingContext.tsx`): isRecording, session (transcripts, wordTimestamps, pauses, volumeSamples, audioBlob), prosody, voiceConfig. Ephemeral (not persisted).

### Key modules
- `src/lib/comprosody.ts` — prosody computation (WPM, energy RMS, fluency, lexical density) + interpretation labels
- `src/lib/prompts.ts` — builds genre/scale/prosody/voiceConfig-aware system prompts for Claude
- `src/lib/claude.ts` — client-side fetch wrappers for `/api/refine` (SSE), `/api/refine/complete`, `/api/variants`
- `server/lib/claude.ts` — server-side Anthropic SDK: Opus 4.6, adaptive thinking, prompt caching (`cache_control: ephemeral`)
- `server/lib/transcribe.ts` — selects the configured transcription provider while preserving the common response contract
- `server/lib/transcription/` — local faster-whisper and ElevenLabs Scribe provider implementations

### Recording flow
`MainPanel.tsx` orchestrates a single `getUserMedia` stream shared by MediaRecorder (audio capture) and AudioAnalyser (waveform + energy). Each session is pinned to its originating note, provider, and learned hints. Browser Web Speech is deliberately not invoked because it may use remote processing. On stop, the blob goes to the pinned provider; raw speech is stored separately while the new segment is appended to the latest working document.

### Refinement
Three modes in `useRefinement.ts`: full-document streaming refinement, selection refinement (extracts 1 sentence context before/after), and parallel variant generation (3 temperatures: 0.2, 0.5, 0.9).

## Conventions

- Commit messages: short, lowercase, no sign-off
- TypeScript strict mode, ES2023 target
- Tests use vitest with jsdom environment, co-located as `*.test.ts` next to source
- Storage keys prefixed with `comprosody:` (in `src/constants.ts`)
- `Uint8Array<ArrayBuffer>` (not bare `Uint8Array`) for Web Audio API data to satisfy TS 5.9 strict typing
