# Comprosody Lite

A pared-down read-aloud app in the spirit of Speechify, built from parts of
Comprosody. Paste text, import a web article, or upload a PDF or EPUB, and it
reads aloud in your cloned voice, highlighting each word as it's spoken. The
library is saved on the server, so your place carries across devices.

The ElevenLabs timed-speech client comes from
[comprosody-reader](https://github.com/zmuhls/comprosody-reader)
(`server/routes/speech.ts`), reshaped into a provider here.

## Features

- **Read along:** the current word and its sentence are highlighted in time
  with the audio, read text greys out, and clicking any word starts there.
- **Speeds from 0.75× to 3×**, adjusted in the browser with pitch kept, so
  changing speed never costs another synthesis.
- **Imports:** pasted text, web links (the article is pulled out and read
  headline first; PDF and text links work too), and PDF, EPUB, TXT, or MD
  files, by upload or by dropping a file on the page.
- **Whole books:** up to about 330,000 words. Only the paragraphs near the
  screen carry per-word elements, so a novel opens in under a second.
- **Library:** documents and your reading position live in SQLite on the
  server, with search and rename. Your place is saved as you listen and when
  you close the tab.
- **Audio cache:** each passage is synthesized once per voice and stored on
  disk, so replays are free. The next passage loads while the current one
  plays, so there is no gap between them.
- **Controls:** Space plays and pauses, ←/→ move by passage, and headphone or
  lock-screen buttons work through the Media Session API.

## Run locally

Needs Node 22.6 or newer. Node runs the TypeScript sources directly, so there
is no build step.

```sh
npm install
cp .env.example .env   # optional: a key can also be pasted in the app
npm run dev            # http://localhost:3000
npm test && npm run typecheck
```

## Voice settings in the app

The ⚙ button opens Voice settings, where you paste an ElevenLabs API key or
point the app at your Qwen voice server. A key is checked against ElevenLabs
before it is saved, then stored in the server's database on the volume and
never sent back to the browser (only its last four characters show). A value
saved in the app overrides the matching environment variable, and it takes
effect at once, with no redeploy. The voice picked in the player becomes the
default on every device. The dialog also shows your ElevenLabs credit for the
period and how much new audio was made today.

## Environment

Everything is optional.

| Variable | Purpose |
|---|---|
| `APP_PASSWORD` | Sign-in password. Unset, the app is open to anyone who has its address (see below). |
| `ELEVENLABS_API_KEY` | ElevenLabs key, if you prefer a variable to the Settings dialog. |
| `ELEVENLABS_VOICE_ID` | Default voice. Without it, your first cloned voice is used. |
| `ELEVENLABS_MODEL` | Default `eleven_multilingual_v2`. |
| `TTS_PROVIDER` | `elevenlabs` (default) or `qwen`. |
| `QWEN_TTS_URL`, `QWEN_TTS_TOKEN`, `QWEN_VOICE_ID` | The self-hosted Qwen voice clone (see below). |
| `DAILY_CHAR_LIMIT` | Characters of new audio allowed per UTC day. `0` (default) means no limit. Replays never count. |
| `AUDIO_CACHE_MAX_MB` | Disk budget for saved audio, default `2048`. The least recently played passages are removed first. |
| `TTS_CONCURRENCY` | Passages synthesized at once, default `2`. Keep it at or below your ElevenLabs plan's limit. |
| `DATA_DIR` | Location of the library and audio cache. `/data` in the container. |

## Access

With `APP_PASSWORD` set, the app asks for it once per device, and eight wrong
guesses from one address lock sign-in for ten minutes.

Without it, the address is the only thing keeping others out. Anyone who has
it can read and delete the library, change the voice settings, and spend
voice credit. The saved API key itself is never shown. The guard rails that
still apply: per-address ceilings on imports (60 an hour), new passages (300
an hour) and settings changes, the optional `DAILY_CHAR_LIMIT`, and
ElevenLabs' own quota.

## How it holds up

- **Provider trouble:** a failed synthesis is retried with backoff on the
  server, then by the browser. A spent quota, a rejected key, or a missing
  voice is not retried and is reported in plain words.
- **Word timing:** ElevenLabs' character timing is matched to the text
  ignoring whitespace. If it still does not line up, the audio is kept and the
  timing is estimated, so reading never stops for a timing mismatch.
- **Connection drops:** playback pauses with a "Try again" link, and a single
  failed download is retried without the reader noticing.
- **Imports:** links are fetched with size and time limits and may only reach
  public addresses, checked at connection time. Hard-wrapped text is rejoined,
  PDF page numbers and running headers are dropped, footnote marks are
  removed, and copy-protected EPUBs are refused with a reason.
- **Restarts:** the library, settings and saved audio survive on the volume.
  The server shuts down cleanly and logs a one-line self-check at startup.

## Deploy on Railway

The repo includes a `Dockerfile`.

1. Create a service from this repo.
2. Add a **volume mounted at `/data`**. Without it, the library and audio
   cache are lost on every deploy.
3. In the service settings, set the health check path to `/api/health`, so a
   deploy that fails to start never replaces a working one.
4. Generate a public domain, open it, and paste your ElevenLabs key.

## Switching to the Qwen voice clone

In Settings choose "My Qwen voice server" (or set `TTS_PROVIDER=qwen`) and
give the address of a server that runs the clone, such as Qwen3-TTS on a Mac
Studio exposed through a Cloudflare Tunnel or Tailscale Funnel. The address
must be a public `https://` one. The contract is small:

```
POST $QWEN_TTS_URL
Authorization: Bearer $QWEN_TTS_TOKEN        (when set)
{ "text": "...", "voice": "$QWEN_VOICE_ID" }
-> 200, audio/wav or audio/mpeg bytes
```

Qwen returns no word timestamps, so highlighting with this provider is
estimated from word lengths. It stays close within a passage but is looser
than ElevenLabs' exact alignment. Passages are at most about 1,800 characters,
so the drift resets often. Cached audio is keyed by provider, so switching
never replays the wrong voice.

## Limits

- Scanned PDFs (pages with no text layer) are rejected, since there is no OCR.
- Texts over 2,000,000 characters are cut at a paragraph break, with a notice.
- Uploads are capped at 40 MB.
- One shared library: there are no separate accounts.
