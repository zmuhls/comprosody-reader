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
switch to your own Qwen voice server and see whether it is connected. A key is checked against ElevenLabs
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
| `QWEN_TTS_URL`, `QWEN_TTS_TOKEN`, `QWEN_VOICE_ID` | A Qwen voice server set by hand. Normally it is entered in Settings, or the voice server registers itself through the voice kit (see below). |
| `VOICE_KIT_KEY` | Secret that lets your own computer fetch the voice recording and connect its voice server. Unset, the kit is off. |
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

## Your own Qwen voice

The app can read in a Qwen3-TTS clone of your voice that runs on your own
computer (a machine with an NVIDIA GPU is the comfortable choice).
`legion/qwen_voice_server.py` is the whole voice side in one file. It needs
only `uv` and works with any build of this app that has a Qwen voice setting.

With a recording of your voice on that computer:

```sh
uv run https://raw.githubusercontent.com/zmuhls/comprosody-reader/comprosody-lite/legion/qwen_voice_server.py \
  --ref-audio ~/my_voice.wav --funnel
```

It then:

1. sets up its own Python environment with the right PyTorch build (first run only);
2. takes the reference from the recording. A long recording is cut to about
   twelve seconds that start and end in a pause, and the words are written by
   listening to it. Names and unusual words are often misheard, so check the
   printed transcript, or give the exact stretch and words yourself with
   `--ref-start`, `--ref-end` and `--ref-text`. The clip is kept, so later
   runs need no reference arguments;
3. loads Qwen3-TTS (1.7B on a GPU with 7 GB or more, otherwise 0.6B) and builds the voice once;
4. publishes itself. `--funnel` uses Tailscale Funnel, so the address is this
   machine's fixed `https://<machine>.<tailnet>.ts.net/tts`. Without it, a
   Cloudflare quick tunnel gives a new address on every start;
5. prints the server address and access token. Enter them once in the app's
   voice settings. The token is made on the first run and kept, so with
   `--funnel` nothing has to be entered again.

Leave the window open while you listen, or add `--install-service` (Linux) to
run it in the background and start it with the computer. When the computer is
off, the app says the voice server is not answering and passages already heard
still play from saved audio.

How it keeps the voice clean:

- **Sentence by sentence.** Each passage is generated in short pieces, and the
  server reports where each piece ends in the audio, so word highlighting is
  never more than a sentence or two from exact.
- **It listens to itself.** A small speech recognizer transcribes every piece.
  A piece with stray words at its start or end, missing words, or far too much
  audio for its text is generated again; a last attempt uses the voice
  identity alone, which cannot echo the reference recording.
- **Runaway limit.** Every generation is capped in length for its text.
- **A clip with clean edges.** A reference cut in the middle of a word makes
  the voice begin sentences with a stray sound, and silence added at its end
  makes it ramble, so the clip starts and ends in a pause and trailing silence
  is trimmed.

### Letting the app hold the recording (voice kit)

The app can hand the recording to the voice server and learn its address by
itself, so nothing is copied or typed by hand:

```sh
uv run .../legion/qwen_voice_server.py --app https://your-app.up.railway.app --key YOUR_VOICE_KIT_KEY
```

1. Put `ref.wav` (6 to 15 seconds of clean speech that ends right at its last
   word, with no silence added) and `ref.txt` (its exact words) in `voice/`.
   They are ignored by git. Deploy with `railway up --no-gitignore` so they
   travel with the app (`.railwayignore` lists what to leave behind).
2. Set `VOICE_KIT_KEY` to a long random value. The kit endpoints
   (`/api/voice-kit/...`) answer only to that key and do not exist without it.

### The pieces

Each part stands alone, so it can be dropped into another build of the app:

| Piece | File | What it needs from the app |
| --- | --- | --- |
| Voice server | `legion/qwen_voice_server.py` | Nothing. It speaks the contract below. |
| Speech client | `server/tts/qwen.ts` | Address, token and voice name. |
| Passage size and pacing | `PROVIDER_TRAITS` in `server/tts/index.ts` | Used where passages are cut and queued. |
| Voice kit | `server/voiceKit.ts` | Mounted at `/api/voice-kit` ahead of any sign-in check, with a `connect` callback that decides what a newly announced voice server means (which settings to store, who may use the voice). |

The speech contract is small, so any server can stand in:

```
POST <address>
Authorization: Bearer <token>              (when set)
{ "text": "...", "voice": "..." }
-> 200, audio/mpeg or audio/wav bytes
-> optional header  X-Segments: [[endOffsetInText, seconds], ...]
```

Any GET on the voice server answers with its status (`model`, `device`), and
with 401 when a wrong token is sent, so an app can test the connection.
Without `X-Segments`, highlighting is estimated across the whole passage.
Passages are about 700 characters for this provider (1,800 for ElevenLabs), so
a home GPU starts speaking sooner.

## Limits

- Scanned PDFs (pages with no text layer) are rejected, since there is no OCR.
- Texts over 2,000,000 characters are cut at a paragraph break, with a notice.
- Uploads are capped at 40 MB.
- One shared library: there are no separate accounts.
