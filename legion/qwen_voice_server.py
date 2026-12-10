#!/usr/bin/env python3
# /// script
# requires-python = ">=3.10"
# dependencies = []
# ///
"""Comprosody Lite voice server: your Qwen3-TTS voice clone, served from this computer.

One command starts everything:

    uv run qwen_voice_server.py --app https://your-app.up.railway.app --key YOUR_KIT_KEY

What it does, in order:
  1. Sets up a private Python environment with PyTorch (the GPU build when an
     NVIDIA card is present) and Qwen3-TTS. First run only; it is reused after.
  2. Fetches your reference recording and its transcript from the app.
  3. Loads the model and builds the voice-clone prompt once.
  4. Serves POST /tts on this machine and opens a Cloudflare quick tunnel to it.
  5. Tells the app the tunnel's address, so the app starts reading in your voice.

Leave the window open while you listen. Ctrl+C stops it.

Everything it downloads lives in ~/.comprosody-voice (delete that folder to
start over). The model itself goes to the usual Hugging Face cache.
"""
from __future__ import annotations

import argparse
import difflib
import io
import json
import os
import platform
import re
import secrets
import shutil
import stat
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

HOME = Path(os.environ.get("COMPROSODY_VOICE_HOME") or Path.home() / ".comprosody-voice")
VENV = HOME / "venv"
ENV_MARKER = HOME / "env-ready-v1"
PACKAGES = ["torch", "torchaudio", "qwen-tts==0.1.1", "soundfile", "numpy"]
USER_AGENT = "comprosody-voice/1.0"


def say(message: str) -> None:
    print(f"[voice] {message}", flush=True)


# --------------------------------------------------------------------------
# Stage 1: build the environment, then re-run this file inside it.
# --------------------------------------------------------------------------

def venv_python() -> Path:
    return VENV / ("Scripts/python.exe" if os.name == "nt" else "bin/python")


def find_uv() -> str | None:
    candidates = [os.environ.get("UV"), shutil.which("uv")]
    exe = "uv.exe" if os.name == "nt" else "uv"
    candidates += [str(Path.home() / ".local" / "bin" / exe), str(Path.home() / ".cargo" / "bin" / exe)]
    for candidate in candidates:
        if candidate and Path(candidate).exists():
            return candidate
    return None


def setup_environment() -> None:
    if ENV_MARKER.exists() and venv_python().exists():
        return
    uv = find_uv()
    if not uv:
        sys.exit("[voice] uv was not found. Install it from https://docs.astral.sh/uv/ and run the command again.")
    HOME.mkdir(parents=True, exist_ok=True)
    say("first run: setting up Python, PyTorch and Qwen3-TTS (several GB, a few minutes)")
    subprocess.run([uv, "venv", "--python", "3.12", "--allow-existing", str(VENV)], check=True)
    install = [uv, "pip", "install", "--python", str(venv_python())]
    # uv picks the PyTorch build that matches this machine's NVIDIA driver.
    result = subprocess.run([*install, "--torch-backend", "auto", *PACKAGES])
    if result.returncode != 0:
        say("automatic PyTorch selection failed; falling back to the default build")
        subprocess.run([*install, *PACKAGES], check=True)
    ENV_MARKER.write_text(time.strftime("%Y-%m-%d %H:%M:%S"))


def stage_one(argv: list[str]) -> int:
    setup_environment()
    # uv may have fetched this file to a temporary path; keep a stable copy.
    stable = HOME / "qwen_voice_server.py"
    source = Path(__file__).resolve()
    if source != stable.resolve():
        stable.write_bytes(source.read_bytes())
    env = {**os.environ, "COMPROSODY_VOICE_STAGE": "serve", "PYTHONUNBUFFERED": "1", "PYTHONUTF8": "1", "PYTHONIOENCODING": "utf-8:replace"}
    try:
        return subprocess.call([str(venv_python()), str(stable), *argv], env=env)
    except KeyboardInterrupt:
        return 0


# --------------------------------------------------------------------------
# Stage 2: the voice server.
# --------------------------------------------------------------------------

def http_json(url: str, *, method: str = "GET", body: dict | None = None, key: str | None = None, timeout: float = 30) -> tuple[int, dict]:
    data = json.dumps(body).encode() if body is not None else None
    headers = {"User-Agent": USER_AGENT, "Accept": "application/json"}
    if data is not None:
        headers["Content-Type"] = "application/json"
    if key:
        headers["Authorization"] = f"Bearer {key}"
    request = urllib.request.Request(url, data=data, method=method, headers=headers)
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            raw = response.read()
            return response.status, (json.loads(raw) if raw else {})
    except urllib.error.HTTPError as error:
        raw = error.read()
        try:
            return error.code, json.loads(raw)
        except Exception:
            return error.code, {"error": raw[:200].decode("utf-8", "replace")}


def fetch_reference(app: str, key: str) -> tuple[Path, str]:
    """Download the reference recording and transcript from the app (cached)."""
    audio_path = HOME / "ref.wav"
    text_path = HOME / "ref.txt"
    for name, path in (("ref.wav", audio_path), ("ref.txt", text_path)):
        request = urllib.request.Request(
            f"{app}/api/voice-kit/{name}", headers={"Authorization": f"Bearer {key}", "User-Agent": USER_AGENT}
        )
        try:
            with urllib.request.urlopen(request, timeout=60) as response:
                path.write_bytes(response.read())
        except urllib.error.HTTPError as error:
            if path.exists():
                say(f"could not refresh {name} ({error.code}); using the saved copy")
                continue
            hint = "the key is wrong" if error.code in (401, 403) else "the app has no voice recording set up"
            sys.exit(f"[voice] could not fetch {name} from the app ({error.code}): {hint}.")
        except Exception as error:  # offline, DNS, timeout
            if path.exists():
                say(f"could not reach the app for {name}; using the saved copy")
                continue
            sys.exit(f"[voice] could not reach {app}: {error}")
    return audio_path, text_path.read_text(encoding="utf-8").strip()


SENTENCE_END = re.compile(r"""[.!?…]["'”’)\]]*\s+|\n+""")


def split_text(text: str, limit: int = 280) -> list[tuple[int, int]]:
    """Cut text into (start, end) pieces of whole sentences, at most `limit` characters.

    Short pieces keep the voice steady and bound each generation. Offsets are
    kept so the app can line the audio up with the text piece by piece.
    """
    sentences: list[tuple[int, int]] = []
    cursor = 0
    for match in SENTENCE_END.finditer(text):
        if match.end() > cursor:
            sentences.append((cursor, match.end()))
            cursor = match.end()
    if cursor < len(text):
        sentences.append((cursor, len(text)))

    pieces: list[tuple[int, int]] = []
    for start, end in sentences:
        # A single sentence longer than the limit is cut at spaces.
        while end - start > limit:
            cut = text.rfind(" ", start, start + limit)
            cut = cut + 1 if cut > start + limit // 2 else start + limit
            pieces.append((start, cut))
            start = cut
        if pieces and end - pieces[-1][0] <= limit and "\n" not in text[pieces[-1][0]:start]:
            pieces[-1] = (pieces[-1][0], end)
        elif end > start:
            pieces.append((start, end))
    return [(s, e) for s, e in pieces if text[s:e].strip()]


def prepare_reference(path: Path) -> Path:
    """Trim silence from the end of the reference recording.

    The model continues from where the recording stops. Measured on this
    model: a recording that ends in silence often makes it ramble on instead
    of stopping, so the clip should end right where its last word ends. Only
    trailing silence is removed; speech is never cut.
    """
    import numpy as np
    import soundfile as sf

    audio, rate = sf.read(str(path), dtype="float32", always_2d=False)
    if audio.ndim > 1:
        audio = audio.mean(axis=1)
    frame = int(rate * 0.02)
    levels = [float(np.sqrt(np.mean(audio[i:i + frame] ** 2))) for i in range(0, len(audio) - frame, frame)]
    if not levels:
        return path
    floor = max(levels) * 0.03  # about 30 dB below the loudest moment
    last_voiced = max((i for i, level in enumerate(levels) if level > floor), default=len(levels) - 1)
    end = min(len(audio), (last_voiced + 1) * frame + int(rate * 0.06))
    if len(audio) - end < int(rate * 0.12):
        return path  # already ends at its last word
    trimmed = audio[:end].copy()
    fade = int(rate * 0.02)
    trimmed[-fade:] *= np.linspace(1, 0, fade, dtype=np.float32)
    prepared = HOME / "ref_prepared.wav"
    sf.write(str(prepared), trimmed, rate, subtype="PCM_16")
    say(f"trimmed {(len(audio) - end) / rate:.2f}s of trailing silence from the reference recording")
    return prepared


def words_of(text: str) -> list[str]:
    return re.findall(r"[a-z0-9']+", text.lower().replace("’", "'"))


def judge(expected: str, heard: str) -> tuple[bool, str, float]:
    """Compare what was asked for with what a listener hears. Returns (ok, why not, score)."""
    want, got = words_of(expected), words_of(heard)
    if not want:
        return True, "", 1.0
    matcher = difflib.SequenceMatcher(a=want, b=got, autojunk=False)
    score = matcher.ratio()
    ops = matcher.get_opcodes()
    first, last = ops[0], ops[-1]
    if first[0] == "insert":
        return False, "extra words at the start", score
    if last[0] == "insert":
        return False, "extra words at the end", score
    if last[0] == "delete" and last[2] - last[1] >= 2:
        return False, "cut off before the end", score
    if score < 0.7:
        return False, "words do not match", score
    return True, "", score


class Checker:
    """A small speech recognizer that listens to each generated piece."""

    def __init__(self, torch, device: str) -> None:
        from transformers import WhisperForConditionalGeneration, WhisperProcessor

        name = "openai/whisper-base.en"
        self.torch = torch
        self.device = "cuda" if device == "cuda" else "cpu"
        self.processor = WhisperProcessor.from_pretrained(name)
        self.model = WhisperForConditionalGeneration.from_pretrained(name).to(self.device).eval()

    def hear(self, audio, rate: int) -> str:
        import torchaudio

        wav = self.torch.from_numpy(audio).float()
        if rate != 16000:
            wav = torchaudio.functional.resample(wav, rate, 16000)
        features = self.processor(wav.numpy(), sampling_rate=16000, return_tensors="pt").input_features.to(self.device)
        with self.torch.no_grad():
            ids = self.model.generate(features, max_new_tokens=220)
        return self.processor.batch_decode(ids, skip_special_tokens=True)[0].strip()


class Voice:
    """The loaded model plus the voice-clone prompt built from the reference recording."""

    def __init__(self, model_choice: str, ref_audio: Path, ref_text: str, temperature: float, verify: bool = True) -> None:
        import torch

        # Some model repos have no chat-template folder; transformers treats
        # that 404 as fatal unless it is caught here.
        try:
            import transformers.utils.hub as hub

            original = hub.list_repo_templates

            def safe_list_repo_templates(*args, **kwargs):
                try:
                    return original(*args, **kwargs)
                except Exception:
                    return []

            hub.list_repo_templates = safe_list_repo_templates
        except Exception:
            pass
        from qwen_tts import Qwen3TTSModel

        self.torch = torch
        self.temperature = temperature
        self.lock = threading.Lock()

        if torch.cuda.is_available():
            self.device = "cuda"
            vram_gb = torch.cuda.get_device_properties(0).total_memory / 1e9
            self.device_label = f"{torch.cuda.get_device_name(0)} ({vram_gb:.0f} GB)"
            load = dict(device_map="cuda:0", dtype=torch.bfloat16, attn_implementation="sdpa")
            default_size = "1.7B" if vram_gb >= 7 else "0.6B"
        elif getattr(torch.backends, "mps", None) is not None and torch.backends.mps.is_available():
            self.device, self.device_label = "mps", "Apple GPU"
            load = dict(device_map={"": "mps"}, dtype=torch.bfloat16, attn_implementation="sdpa")
            default_size = "1.7B"
        else:
            self.device, self.device_label = "cpu", f"CPU ({os.cpu_count()} cores)"
            load = dict(device_map="cpu", dtype=torch.float32, attn_implementation="eager")
            default_size = "0.6B"
            say("no GPU found: running on the CPU, which is much slower than real time")

        if model_choice == "auto":
            model_choice = default_size
        self.model_id = model_choice if "/" in model_choice or os.path.exists(model_choice) else f"Qwen/Qwen3-TTS-12Hz-{model_choice}-Base"
        self.model_name = Path(self.model_id).name
        say(f"loading {self.model_id} on {self.device_label} (the first run downloads the model)")
        started = time.time()
        self.tts = Qwen3TTSModel.from_pretrained(self.model_id, **load)
        import hashlib

        # Names this voice for the app. Audio it has saved stays valid until the recording changes.
        self.voice_id = "my-voice-" + hashlib.sha256(ref_audio.read_bytes() + ref_text.encode()).hexdigest()[:8]
        ref_audio = prepare_reference(ref_audio)
        self.prompt = self.tts.create_voice_clone_prompt(ref_audio=str(ref_audio), ref_text=ref_text, x_vector_only_mode=False)
        # Voice identity only, without the recording's words: the fallback for
        # a sentence that keeps picking up words from the recording.
        self.plain_prompt = self.tts.create_voice_clone_prompt(ref_audio=str(ref_audio), x_vector_only_mode=True)
        say(f"model ready in {time.time() - started:.0f}s")
        self.checker: Checker | None = None
        self.redone = 0
        # Recent results by text. A tunnel gives up on a request after 100
        # seconds; when the app asks again, the finished audio is waiting.
        self.recent: dict[str, dict] = {}
        if verify:
            try:
                self.checker = Checker(torch, self.device)
            except Exception as error:
                say(f"could not load the checker ({error!r}); continuing without it")

    def _generate(self, texts: list[str], prompt=None) -> tuple[list, int]:
        longest = max(len(t) for t in texts)
        kwargs = dict(
            voice_clone_prompt=prompt or self.prompt,
            # 12 audio tokens per second and roughly 15-20 characters per
            # second of speech: this leaves room for a slow reading, then
            # stops a generation that has run away.
            max_new_tokens=min(2048, int(longest * 1.3) + 70),
            do_sample=True,
            top_k=50,
            top_p=1.0,
            temperature=self.temperature,
            repetition_penalty=1.05,
            subtalker_dosample=True,
            subtalker_top_k=50,
            subtalker_top_p=1.0,
            subtalker_temperature=self.temperature,
        )
        if len(texts) == 1:
            wavs, rate = self.tts.generate_voice_clone(text=texts[0], language="English", **kwargs)
        else:
            wavs, rate = self.tts.generate_voice_clone(text=texts, language=["English"] * len(texts), **kwargs)
        return list(wavs), rate

    def _checked(self, piece: str, wav, rate: int):
        """Listen to one generated piece; redo it if it has stray or missing words."""
        import numpy as np

        best = None
        for attempt in range(4):
            if attempt:
                # The last try uses the voice identity alone, which cannot echo the recording.
                prompt = self.plain_prompt if attempt == 3 else None
                wav = self._generate([piece], prompt)[0][0]
            audio = np.asarray(wav, dtype=np.float32).reshape(-1)
            try:
                if len(audio) / rate > len(piece) / 8 + 2.5:
                    ok, why, score = False, "far too long for its text", 0.0
                else:
                    ok, why, score = judge(piece, self.checker.hear(audio, rate))
            except Exception as error:
                say(f"checker error ({error!r}); accepting the piece unchecked")
                return wav
            if best is None or score > best[0]:
                best = (score, wav)
            if ok:
                return wav
            self.redone += 1
            say(f"redoing a sentence ({why}): “{piece[:48]}…”")
        return best[1]

    def speak(self, text: str, batch: int) -> dict:
        """Synthesize `text`. Returns audio samples, the sample rate, and piece boundaries."""
        import numpy as np

        pieces = split_text(text)
        if not pieces:
            raise ValueError("there is nothing to read in that text")
        started = time.time()
        with self.lock:  # one generation at a time on the GPU
            if text in self.recent:
                return {**self.recent[text], "took": time.time() - started, "reused": True}
            wavs: list = []
            rate = 24000
            for i in range(0, len(pieces), batch):
                group = [text[s:e].strip() for s, e in pieces[i:i + batch]]
                try:
                    out, rate = self._generate(group)
                except Exception as error:
                    if len(group) == 1:
                        raise
                    say(f"batched generation failed ({error!r}); continuing one piece at a time")
                    out = []
                    for one in group:
                        single, rate = self._generate([one])
                        out.extend(single)
                if self.checker:
                    out = [self._checked(piece, wav, rate) for piece, wav in zip(group, out)]
                wavs.extend(out)
            if self.device == "cuda":
                self.torch.cuda.empty_cache()

        chunks: list = []
        segments: list[list[float]] = []
        seconds = 0.0
        for (start, end), wav in zip(pieces, wavs):
            wav = np.asarray(wav, dtype=np.float32).reshape(-1)
            # A paragraph break gets a longer pause than a sentence break.
            gap = 0.38 if "\n" in text[start:end][-3:] else 0.14
            pause = np.zeros(int(rate * gap), dtype=np.float32)
            chunks += [wav, pause]
            seconds += (len(wav) + len(pause)) / rate
            segments.append([end, round(seconds, 3)])
        audio = np.concatenate(chunks)
        result = {"audio": audio, "rate": rate, "segments": segments, "seconds": seconds, "took": time.time() - started}
        self.recent[text] = result
        while len(self.recent) > 12:
            self.recent.pop(next(iter(self.recent)))
        return result


def encode_audio(audio, rate: int) -> tuple[bytes, str]:
    """MP3 when this soundfile build can write it (ten times smaller), else WAV."""
    import soundfile as sf

    buffer = io.BytesIO()
    try:
        sf.write(buffer, audio, rate, format="MP3")
        if buffer.tell() > 0:
            return buffer.getvalue(), "audio/mpeg"
    except Exception:
        pass
    buffer = io.BytesIO()
    sf.write(buffer, audio, rate, format="WAV", subtype="PCM_16")
    return buffer.getvalue(), "audio/wav"


def make_handler(voice: Voice, token: str, batch: int):
    class Handler(BaseHTTPRequestHandler):
        server_version = "ComprosodyVoice/1.0"

        def log_message(self, *_args) -> None:  # quiet: we print our own lines
            pass

        def _json(self, status: int, body: dict) -> None:
            raw = json.dumps(body).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def _body(self, limit: int) -> bytes | None:
            """The request body, whether sent with a length or in chunks. None if over the limit."""
            if "chunked" in self.headers.get("Transfer-Encoding", "").lower():
                data = b""
                while True:
                    size = int(self.rfile.readline().split(b";")[0].strip() or b"0", 16)
                    if size == 0:
                        while self.rfile.readline().strip():  # trailers, then the final blank line
                            pass
                        return data
                    if len(data) + size > limit:
                        return None
                    data += self.rfile.read(size)
                    self.rfile.readline()  # the line break after each chunk
            length = int(self.headers.get("Content-Length", "0"))
            if length > limit:
                return None
            return self.rfile.read(length) if length > 0 else b""

        def _authorized(self) -> bool:
            given = self.headers.get("Authorization", "")
            return secrets.compare_digest(given, f"Bearer {token}")

        def do_GET(self) -> None:
            if self.path.split("?")[0] == "/health":
                # No secrets here: the app uses this to show whether the server is up.
                return self._json(200, {"ok": True, "model": voice.model_name, "device": voice.device})
            self._json(404, {"error": "not found"})

        def do_POST(self) -> None:
            if self.path.split("?")[0] != "/tts":
                return self._json(404, {"error": "not found"})
            if not self._authorized():
                return self._json(401, {"error": "bad token"})
            try:
                raw = self._body(200_000)
                if raw is None:
                    return self._json(413, {"error": "text too long"})
                text = str(json.loads(raw).get("text", "")).strip()
            except Exception:
                return self._json(400, {"error": "bad request"})
            if not text:
                return self._json(400, {"error": "no text"})
            try:
                result = voice.speak(text[:6000], batch)
                body, mime = encode_audio(result["audio"], result["rate"])
            except Exception as error:
                say(f"generation failed: {error!r}")
                return self._json(500, {"error": "generation failed"})
            if result.get("reused"):
                say(f"{len(text):>5} chars -> answered again from memory")
            else:
                pace = result["took"] / max(result["seconds"], 0.01)
                say(f"{len(text):>5} chars -> {result['seconds']:5.1f}s of audio in {result['took']:5.1f}s ({1 / pace:.1f}x real time)")
            self.send_response(200)
            self.send_header("Content-Type", mime)
            self.send_header("Content-Length", str(len(body)))
            # [[end offset in the text, seconds], ...]: lets the app time words piece by piece.
            self.send_header("X-Segments", json.dumps(result["segments"]))
            self.send_header("X-Audio-Seconds", f"{result['seconds']:.3f}")
            self.end_headers()
            self.wfile.write(body)

    return Handler


# ---------------------------- tunnel ----------------------------

def cloudflared_path() -> Path:
    found = shutil.which("cloudflared")
    if found:
        return Path(found)
    system, machine = platform.system().lower(), platform.machine().lower()
    arch = "arm64" if machine in ("arm64", "aarch64") else "amd64"
    base = "https://github.com/cloudflare/cloudflared/releases/latest/download/"
    if system == "windows":
        name, target = "cloudflared-windows-amd64.exe", HOME / "cloudflared.exe"
    elif system == "darwin":
        name, target = f"cloudflared-darwin-{arch}.tgz", HOME / "cloudflared"
    else:
        name, target = f"cloudflared-linux-{arch}", HOME / "cloudflared"
    if target.exists():
        return target
    say("downloading the Cloudflare tunnel helper")
    request = urllib.request.Request(base + name, headers={"User-Agent": USER_AGENT})
    with urllib.request.urlopen(request, timeout=120) as response:
        data = response.read()
    if name.endswith(".tgz"):
        import tarfile

        with tarfile.open(fileobj=io.BytesIO(data)) as archive:
            member = next(m for m in archive.getmembers() if m.name.endswith("cloudflared"))
            target.write_bytes(archive.extractfile(member).read())
    else:
        target.write_bytes(data)
    target.chmod(target.stat().st_mode | stat.S_IEXEC)
    return target


TUNNEL_URL = re.compile(r"https://[a-z0-9-]+\.trycloudflare\.com")


def open_tunnel(port: int) -> tuple[subprocess.Popen, str]:
    """Start a quick tunnel to the local server and return its public address."""
    process = subprocess.Popen(
        [str(cloudflared_path()), "tunnel", "--no-autoupdate", "--url", f"http://127.0.0.1:{port}"],
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        encoding="utf-8",
        errors="replace",
    )
    found: list[str] = []

    def read_output() -> None:
        assert process.stdout is not None
        for line in process.stdout:
            match = TUNNEL_URL.search(line)
            if match and not found:
                found.append(match.group(0))

    threading.Thread(target=read_output, daemon=True).start()
    deadline = time.time() + 60
    while time.time() < deadline and not found:
        if process.poll() is not None:
            raise RuntimeError("the tunnel helper exited before giving an address")
        time.sleep(0.2)
    if not found:
        process.terminate()
        raise RuntimeError("the tunnel did not come up within a minute")
    return process, found[0]


def wait_until_public(url: str, seconds: int = 90) -> bool:
    """A new tunnel name takes a moment to resolve everywhere."""
    deadline = time.time() + seconds
    while time.time() < deadline:
        try:
            status, body = http_json(f"{url}/health", timeout=8)
            if status == 200 and body.get("ok"):
                return True
        except Exception:
            pass
        time.sleep(2)
    return False


def register(app: str, key: str, url: str, token: str, voice: Voice) -> bool:
    for attempt in range(5):
        try:
            status, body = http_json(
                f"{app}/api/voice-kit/register",
                method="POST",
                key=key,
                body={"url": f"{url}/tts", "token": token, "model": voice.model_name, "device": voice.device_label, "voice": voice.voice_id},
            )
        except Exception as error:
            status, body = 0, {"error": str(error)}
        if status == 200:
            return True
        say(f"the app did not accept the address yet ({status}: {body.get('error', '')}); retrying")
        time.sleep(4 + attempt * 4)
    return False


def stage_two(args: argparse.Namespace) -> int:
    HOME.mkdir(parents=True, exist_ok=True)
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(errors="replace")
        except Exception:
            pass
    # The model is public. A stale or unrelated Hugging Face token on this
    # machine would make the download fail with "unauthorized", so send none.
    os.environ["HF_HUB_DISABLE_IMPLICIT_TOKEN"] = "1"
    for name in ("HF_TOKEN", "HUGGING_FACE_HUB_TOKEN"):
        os.environ.pop(name, None)
    app = (args.app or "").rstrip("/")
    if args.ref_audio:
        ref_audio = Path(args.ref_audio).expanduser()
        ref_text = (Path(args.ref_text).expanduser().read_text(encoding="utf-8") if args.ref_text and Path(args.ref_text).expanduser().exists() else args.ref_text or "").strip()
        if not ref_audio.exists() or not ref_text:
            sys.exit("[voice] --ref-audio needs an existing file and --ref-text its transcript (text or a file).")
    else:
        if not app or not args.key:
            sys.exit("[voice] give --app and --key (or --ref-audio and --ref-text to use local files).")
        ref_audio, ref_text = fetch_reference(app, args.key)
    say(f"reference: {ref_audio.name}, transcript “{ref_text[:60]}…”")

    voice = Voice(args.model, ref_audio, ref_text, args.temperature, verify=not args.no_verify)
    batch = args.batch or (3 if voice.device == "cuda" else 1)

    say("warming up")
    warm = voice.speak("This is my voice, ready to read aloud.", 1)
    say(f"warm-up: {warm['seconds']:.1f}s of audio in {warm['took']:.1f}s ({warm['seconds'] / max(warm['took'], 0.01):.1f}x real time)")
    if args.sample:
        body, mime = encode_audio(warm["audio"], warm["rate"])
        Path(args.sample).write_bytes(body)
        say(f"wrote a sample to {args.sample} ({mime})")

    token = args.token or secrets.token_urlsafe(24)
    server = ThreadingHTTPServer(("127.0.0.1", args.port), make_handler(voice, token, batch))
    threading.Thread(target=server.serve_forever, daemon=True).start()
    say(f"listening on http://127.0.0.1:{args.port}")

    if args.public_url or args.no_tunnel:
        if args.public_url:
            url = args.public_url.rstrip("/")
            if app and args.key and not args.no_register and register(app, args.key, url, token, voice):
                say(f"connected. Open {app} and press play: it now reads in your voice.")
            else:
                say(f"Server address: {url}/tts   Access token: {token}")
        else:
            say(f"no tunnel requested. Token: {token}")
        say("leave this window open while you listen. Ctrl+C stops the server.")
        try:
            while True:
                time.sleep(3600)
        except KeyboardInterrupt:
            say("stopping")
            return 0

    tunnel = None
    try:
        while True:
            try:
                tunnel, url = open_tunnel(args.port)
            except Exception as error:
                say(f"tunnel problem: {error}; trying again in 15s")
                time.sleep(15)
                continue
            say(f"tunnel address: {url}")
            if not wait_until_public(url):
                say("the tunnel address is not answering; restarting it")
                tunnel.terminate()
                continue
            if app and args.key and not args.no_register:
                if register(app, args.key, url, token, voice):
                    say(f"connected. Open {app} and press play: it now reads in your voice.")
                else:
                    say("could not register with the app. In its Settings choose “My Qwen voice server” and enter:")
                    say(f"  Server address: {url}/tts")
                    say(f"  Access token:   {token}")
            else:
                say(f"Server address: {url}/tts   Access token: {token}")
            say("leave this window open while you listen. Ctrl+C stops the server.")
            while tunnel.poll() is None:
                time.sleep(2)
            say("the tunnel dropped; opening a new one")
    except KeyboardInterrupt:
        say("stopping")
    finally:
        if tunnel and tunnel.poll() is None:
            tunnel.terminate()
        server.shutdown()
    return 0


def parse_args(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Serve your Qwen3-TTS voice clone to Comprosody Lite.")
    parser.add_argument("--app", help="address of your Comprosody Lite app")
    parser.add_argument("--key", help="voice kit key from the app's owner")
    parser.add_argument("--model", default="auto", help="auto, 0.6B, 1.7B, a Hugging Face id, or a local folder")
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument("--temperature", type=float, default=0.7)
    parser.add_argument("--batch", type=int, default=0, help="pieces generated together (default: 3 on a GPU, 1 otherwise)")
    parser.add_argument("--ref-audio", help="use a local reference recording instead of the app's")
    parser.add_argument("--ref-text", help="its transcript, as text or a file path")
    parser.add_argument("--token", help="fixed access token (default: a new random one each run)")
    parser.add_argument("--sample", help="also write the warm-up sentence to this file")
    parser.add_argument("--no-verify", action="store_true", help="skip listening to each sentence and redoing glitches")
    parser.add_argument("--public-url", help="this server's own public https address; skips the Cloudflare tunnel")
    parser.add_argument("--no-tunnel", action="store_true", help="serve on this machine only")
    parser.add_argument("--no-register", action="store_true", help="do not tell the app the address")
    return parser.parse_args(argv)


def main() -> int:
    argv = sys.argv[1:]
    args = parse_args(argv)  # fail on bad arguments before any setup
    if os.environ.get("COMPROSODY_VOICE_STAGE") == "serve":
        return stage_two(args)
    return stage_one(argv)


if __name__ == "__main__":
    raise SystemExit(main())
