# Comprosody Lite

A pared-down read-aloud app in the spirit of Speechify, built from parts of Comprosody. Paste text, import a
web article, or upload a PDF or EPUB, and it reads aloud in your cloned voice,
highlighting each word as it's spoken. The library is saved on the server, so
your place carries across devices.

The ElevenLabs timed-speech client and its alignment checks come from
[comprosody-reader](https://github.com/zmuhls/comprosody-reader)
(`server/routes/speech.ts`), reshaped into a provider here.

## Features

- **Read along:** each word highlights in time with the audio, already-read text
  greys out, and clicking any word starts reading from there.
- **Speeds from 0.75× to 3×**, adjusted in the browser with pitch kept, so
  changing speed never costs another synthesis.
- **Imports:** pasted text, web links (article text pulled out with
  Readability; PDF links work too), and PDF, EPUB, TXT, or MD uploads.
- **Library:** documents and your reading position are kept in SQLite on the server.
- **Audio cache:** each passage is synthesized once per voice and stored on
  disk, so replays and re-reads are free.
- **Controls:** Space plays and pauses, ←/→ move by passage, and headphone or
  lock-screen buttons work through the Media Session API.

## Run locally

```sh
npm install
cp .env.example .env   # set ELEVENLABS_API_KEY and ELEVENLABS_VOICE_ID
npm run dev            # http://localhost:3000
npm test && npm run typecheck
```

## Voice settings in the app

The ⚙ button opens Voice settings, where you paste an ElevenLabs API key or
point the app at your Qwen voice server. A key is checked against ElevenLabs
before it is saved, then stored in the server's database on the Railway volume
and never sent back to the browser (only its last four characters show). A
value saved in the app overrides the matching environment variable below, and
it takes effect at once, with no redeploy. The voice picked in the player
becomes the default on every device.

## Environment

| Variable | Purpose |
|---|---|
| `APP_PASSWORD` | Required in production. A single-user sign-in, since every request spends voice credit. |
| `ELEVENLABS_API_KEY` | ElevenLabs key. |
| `ELEVENLABS_VOICE_ID` | Your cloned voice's ID (the default voice). Other voices on the account can also be picked in the app. |
| `ELEVENLABS_MODEL` | Default `eleven_multilingual_v2`. |
| `TTS_PROVIDER` | `elevenlabs` (default) or `qwen`. |
| `QWEN_TTS_URL`, `QWEN_TTS_TOKEN`, `QWEN_VOICE_ID` | The self-hosted Qwen voice clone (see below). |
| `DATA_DIR` | Location of the library and audio cache. `/data` in the container. |

## Deploy on Railway

The repo includes a `Dockerfile` and `railway.json` (health check at `/api/health`).

1. Create a service from this repo.
2. Add a **volume mounted at `/data`**. Without it, the library and audio cache
   are lost on every deploy.
3. Set `APP_PASSWORD`, `ELEVENLABS_API_KEY`, and `ELEVENLABS_VOICE_ID`.
4. Generate a public domain.

## Switching to the Qwen voice clone

Set `TTS_PROVIDER=qwen` and point `QWEN_TTS_URL` at a server that runs the
clone, such as Qwen3-TTS on a Mac Studio exposed through a Cloudflare Tunnel or
Tailscale Funnel. The contract is small:

```
POST $QWEN_TTS_URL
Authorization: Bearer $QWEN_TTS_TOKEN        (when set)
{ "text": "...", "voice": "$QWEN_VOICE_ID" }
-> 200, audio/wav or audio/mpeg bytes
```

Qwen returns no word timestamps, so highlighting with this provider is
estimated from word lengths. It stays close within a passage but is looser than
ElevenLabs' exact alignment. Passages are at most about 1,800 characters, so
the drift resets often. Cached audio is keyed by provider, so switching never
replays the wrong voice.

## Limits

- Scanned PDFs (pages with no text layer) are rejected, since there is no OCR.
- Documents are capped at 400,000 characters.
- Single user only, with one password and no accounts.
