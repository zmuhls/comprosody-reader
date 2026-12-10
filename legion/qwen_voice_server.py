#!/usr/bin/env python3
# /// script
# requires-python = ">=3.10"
# dependencies = []
# ///
"""Comprosody Lite voice server: your Qwen3-TTS voice clone, served from this computer.

One command starts everything. With a recording of your voice on this machine:

    uv run qwen_voice_server.py --ref-audio my_voice.wav --funnel

or, when the app holds the recording (its "voice kit"):

    uv run qwen_voice_server.py --app https://your-app.up.railway.app --key YOUR_KIT_KEY

What it does, in order:
  1. Sets up a private Python environment with PyTorch (the GPU build when an
     NVIDIA card is present) and Qwen3-TTS. First run only; it is reused after.
  2. Gets the reference recording: a local file (a long one is cut to about
     twelve seconds that start and end in a pause, and transcribed here), or
     the app's copy. It is kept, so later runs need no reference arguments.
  3. Loads the model and builds the voice-clone prompt once.
  4. Serves POST /tts on this machine and publishes it: at this machine's
     fixed Tailscale address with --funnel, otherwise through a Cloudflare
     quick tunnel whose address changes on every start.
  5. Tells the app the address when it has a voice kit; otherwise prints the
     address and token to paste into the app's voice settings once.

Leave the window open while you listen (Ctrl+C stops it), or add
--install-service on Linux to keep it running in the background and after a
restart.

Everything it keeps lives in ~/.comprosody-voice (delete that folder to start
over). The model itself goes to the usual Hugging Face cache.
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
import shlex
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
USER_AGENT = "comprosody-voice/1.1"
REF_AUDIO = HOME / "ref.wav"
REF_TEXT = HOME / "ref.txt"
TOKEN_FILE = HOME / "token"
CONNECTION_FILE = HOME / "connection.txt"
SERVICE = "comprosody-voice.service"


def say(message: str) -> None:
    print(f"[voice] {message}", flush=True)


# --------------------------------------------------------------------------
# Stage 1: build the environment, then re-run this file inside it.
# --------------------------------------------------------------------------

def existing_file(value: str) -> Path | None:
    """The file a command-line value names, or None when it is plain text instead."""
    try:
        path = Path(value).expanduser()
        return path if path.is_file() else None
    except (OSError, ValueError):  # a long transcript is not a usable file name
        return None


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


def service_unit(argv: list[str]) -> str:
    """The systemd user unit that runs this server with the given arguments."""
    args: list[str] = []
    path_next = False
    for arg in argv:
        if arg == "--install-service":
            continue
        # The service starts in another folder, so file arguments become absolute.
        if path_next and existing_file(arg):
            arg = str(existing_file(arg).resolve())
        path_next = arg in ("--ref-audio", "--ref-text", "--sample")
        args.append(arg)
    command = [str(venv_python()), str(HOME / "qwen_voice_server.py"), *args]
    # systemd reads % and $ as its own markers.
    exec_start = " ".join(shlex.quote(part).replace("%", "%%").replace("$", "$$") for part in command)
    environment = {
        "COMPROSODY_VOICE_STAGE": "serve",
        "COMPROSODY_VOICE_SERVICE": "1",
        "COMPROSODY_VOICE_HOME": str(HOME),
        "PYTHONUNBUFFERED": "1",
        "PYTHONUTF8": "1",
        "PATH": os.environ.get("PATH", "/usr/local/bin:/usr/bin:/bin"),
    }
    lines = [
        "[Unit]",
        "Description=Comprosody voice server (Qwen3-TTS voice clone)",
        "After=network-online.target",
        "Wants=network-online.target",
        "",
        "[Service]",
        *[f'Environment="{name}={value.replace("%", "%%")}"' for name, value in environment.items()],
        f"WorkingDirectory={HOME}",
        f"ExecStart={exec_start}",
        "Restart=on-failure",
        "RestartSec=15",
        "",
        "[Install]",
        "WantedBy=default.target",
        "",
    ]
    return "\n".join(lines)


def install_service(argv: list[str]) -> int:
    """Run the server as a background service that starts with the computer (Linux)."""
    systemctl = shutil.which("systemctl")
    if platform.system() != "Linux" or not systemctl:
        sys.exit("[voice] --install-service needs Linux with systemd. Run without it and leave the window open.")
    unit_path = Path.home() / ".config" / "systemd" / "user" / SERVICE
    unit_path.parent.mkdir(parents=True, exist_ok=True)
    unit_path.write_text(service_unit(argv), encoding="utf-8")
    CONNECTION_FILE.unlink(missing_ok=True)
    for command in (["daemon-reload"], ["enable", SERVICE], ["restart", SERVICE]):
        result = subprocess.run([systemctl, "--user", *command], capture_output=True, text=True)
        if result.returncode != 0:
            sys.exit(f"[voice] systemctl --user {' '.join(command)} failed: {(result.stderr or result.stdout).strip()}")
    # Without this the service would stop when you log out.
    import getpass

    linger = subprocess.run(["loginctl", "enable-linger", getpass.getuser()], capture_output=True, text=True) if shutil.which("loginctl") else None
    if linger is None or linger.returncode != 0:
        say("could not keep the service running after logout; run once: sudo loginctl enable-linger $USER")
    say("the voice server is starting in the background (the first start downloads the model)")
    deadline = time.time() + 30 * 60
    while time.time() < deadline and not CONNECTION_FILE.exists():
        state = subprocess.run([systemctl, "--user", "is-active", SERVICE], capture_output=True, text=True).stdout.strip()
        if state == "failed":
            log = subprocess.run(["journalctl", "--user", "-u", SERVICE, "-n", "25", "--no-pager", "-o", "cat"], capture_output=True, text=True).stdout
            sys.exit(f"[voice] the service stopped while starting. Its last lines:\n{log}")
        time.sleep(3)
    if CONNECTION_FILE.exists():
        print(CONNECTION_FILE.read_text(encoding="utf-8"), flush=True)
    else:
        say("still starting. Its address and token will be in " + str(CONNECTION_FILE))
    say("it now runs in the background and starts with this computer.")
    say(f"  follow it:  journalctl --user -u {SERVICE} -f")
    say(f"  stop it:    systemctl --user disable --now {SERVICE}")
    return 0


def stage_one(argv: list[str]) -> int:
    setup_environment()
    # uv may have fetched this file to a temporary path; keep a stable copy.
    stable = HOME / "qwen_voice_server.py"
    source = Path(__file__).resolve()
    if source != stable.resolve():
        stable.write_bytes(source.read_bytes())
    if "--install-service" in argv:
        return install_service(argv)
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
    audio_path, text_path = REF_AUDIO, REF_TEXT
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


def load_audio(path: Path):
    """A recording as mono samples and its sample rate. Formats soundfile cannot read go through ffmpeg."""
    import soundfile as sf

    try:
        audio, rate = sf.read(str(path), dtype="float32", always_2d=False)
    except Exception:
        ffmpeg = shutil.which("ffmpeg")
        if not ffmpeg:
            sys.exit(f"[voice] could not read {path.name}. Give a WAV, FLAC or MP3 file, or install ffmpeg.")
        converted = HOME / "ref_source.wav"
        done = subprocess.run([ffmpeg, "-y", "-loglevel", "error", "-i", str(path), "-ac", "1", "-ar", "24000", str(converted)])
        if done.returncode != 0:
            sys.exit(f"[voice] ffmpeg could not read {path.name}.")
        audio, rate = sf.read(str(converted), dtype="float32", always_2d=False)
        converted.unlink(missing_ok=True)
    if audio.ndim > 1:
        audio = audio.mean(axis=1)
    return audio, rate


FRAME_SECONDS = 0.02


def frame_levels(audio, rate: int) -> list[float]:
    """Loudness of each 20 ms of the recording."""
    import numpy as np

    frame = int(rate * FRAME_SECONDS)
    return [float(np.sqrt(np.mean(audio[i:i + frame] ** 2))) for i in range(0, len(audio) - frame, frame)]


def pick_clip(levels: list[float], target: float = 12.0, shortest: float = 8.0, longest: float = 15.0) -> tuple[float, float] | None:
    """Choose a stretch of a long recording to clone from, as (start, end) in seconds.

    The clip has to start and end in a pause. Measured on this model: a clip
    cut in the middle of a word makes the voice begin sentences with a stray
    sound, and about twelve seconds copies the speaker more closely than six.
    Returns None when the recording has no usable pair of pauses.
    """
    if not levels:
        return None
    loud = sorted(levels)[int(len(levels) * 0.95)]
    floor = loud * 0.05
    per_second = 1 / FRAME_SECONDS
    # Pauses of at least a fifth of a second, as (first quiet frame, frame after the last).
    pauses: list[tuple[int, int]] = []
    run_start = None
    for i, level in enumerate([*levels, loud]):
        if level <= floor and run_start is None:
            run_start = i
        elif level > floor and run_start is not None:
            if i - run_start >= 0.2 * per_second or run_start == 0:
                pauses.append((run_start, i))
            run_start = None
    if not pauses or pauses[0][0] != 0:
        pauses.insert(0, (0, 0))  # the recording may begin on a word; its start is still a boundary
    best: tuple[float, float, float] | None = None
    for a, (_, speech_from) in enumerate(pauses):
        for quiet_from, quiet_to in pauses[a + 1:]:
            seconds = (quiet_from - speech_from) / per_second
            if seconds < shortest:
                continue
            if seconds > longest:
                break
            inside = levels[speech_from:quiet_from]
            voiced = sum(1 for level in inside if level > floor) / max(len(inside), 1)
            # Close to the target length, mostly speech, ending in a clear pause.
            score = -abs(seconds - target) / target + voiced + min((quiet_to - quiet_from) / per_second, 0.6)
            if best is None or score > best[0]:
                best = (score, speech_from / per_second, quiet_from / per_second)
    if best is None:
        return None
    return max(0.0, best[1] - 0.08), best[2] + 0.06


def prepare_reference(path: Path) -> Path:
    """Trim silence from the end of the reference recording.

    The model continues from where the recording stops. Measured on this
    model: a recording that ends in silence often makes it ramble on instead
    of stopping, so the clip should end right where its last word ends. Only
    trailing silence is removed; speech is never cut.
    """
    import numpy as np
    import soundfile as sf

    audio, rate = load_audio(path)
    frame = int(rate * FRAME_SECONDS)
    levels = frame_levels(audio, rate)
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

    def __init__(self, model_choice: str, ref_audio: Path, ref_text: str, temperature: float, checker: Checker | None = None) -> None:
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
        self.checker = checker
        self.redone = 0
        # Recent results by text. A tunnel gives up on a request after 100
        # seconds; when the app asks again, the finished audio is waiting.
        self.recent: dict[str, dict] = {}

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
            # Every address answers with the server's status, so an app can
            # test the connection whichever path it tries. No secrets here.
            # A request that brings a token is told whether the token is right.
            sent_token = "Authorization" in self.headers
            if sent_token and not self._authorized():
                return self._json(401, {"ok": False, "error": "bad token"})
            self._json(200, {
                "ok": True,
                "status": "ok",
                "authenticated": sent_token,
                "model": voice.model_name,
                "device": voice.device_label,
                "backend": voice.device,
                "voice": voice.voice_id,
                "voices": [voice.voice_id],
            })

        def do_POST(self) -> None:
            if self.path.split("?")[0].rstrip("/") not in ("/tts", ""):
                return self._json(404, {"error": "not found"})
            if not self._authorized():
                return self._json(401, {"error": "bad token"})
            try:
                raw = self._body(200_000)
                if raw is None:
                    return self._json(413, {"error": "text too long"})
                # This server has one voice, so the request's "voice" is not needed.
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
        if status in (401, 403, 404):
            # No voice kit in this app, or a wrong key: waiting will not change that.
            say(f"the app has no voice kit for this key ({status}); enter the address in its settings instead")
            return False
        say(f"the app did not accept the address yet ({status}: {body.get('error', '')}); retrying")
        time.sleep(4 + attempt * 4)
    return False


def open_funnel(port: int) -> str:
    """Publish the local server at this machine's fixed Tailscale address (Funnel)."""
    tailscale = shutil.which("tailscale")
    if not tailscale:
        raise RuntimeError("Tailscale is not installed on this machine")
    status = subprocess.run([tailscale, "status", "--json"], capture_output=True, text=True, timeout=30)
    try:
        name = str((json.loads(status.stdout).get("Self") or {}).get("DNSName") or "").rstrip(".")
    except Exception:
        name = ""
    if not name:
        raise RuntimeError("this machine is not signed in to Tailscale")
    existing = subprocess.run([tailscale, "funnel", "status"], capture_output=True, text=True, timeout=30).stdout.strip()
    if existing and "No serve config" not in existing and f"127.0.0.1:{port}" not in existing:
        say("Tailscale was already publishing something from this machine; it is replaced by the voice server. Before:")
        for line in existing.splitlines():
            say(f"  {line}")
    # --bg keeps the address published after this command returns. If Funnel
    # is not allowed for this machine yet, Tailscale prints a link to allow it
    # and waits, so its output is shown as it arrives.
    process = subprocess.Popen(
        [tailscale, "funnel", "--bg", "--yes", str(port)],
        stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, encoding="utf-8", errors="replace",
    )
    watchdog = threading.Timer(10 * 60, process.kill)
    watchdog.daemon = True
    watchdog.start()
    lines: list[str] = []
    assert process.stdout is not None
    for line in process.stdout:
        if line.strip():
            lines.append(line.strip())
            say(f"tailscale: {line.strip()}")
    code = process.wait()
    watchdog.cancel()
    if code != 0:
        hint = ""
        if any("denied" in line.lower() or "sudo" in line.lower() for line in lines):
            hint = " Run once: sudo tailscale set --operator=$USER"
        raise RuntimeError(f"Tailscale Funnel did not start (exit {code}).{hint}")
    return f"https://{name}"


def access_token(given: str | None) -> str:
    """The token the app must send. Kept between runs, so the app's saved setting stays valid."""
    if not given and TOKEN_FILE.exists():
        saved = TOKEN_FILE.read_text(encoding="utf-8").strip()
        if saved:
            return saved
    token = given or secrets.token_urlsafe(24)
    TOKEN_FILE.write_text(token, encoding="utf-8")
    TOKEN_FILE.chmod(0o600)
    return token


def announce(url: str, token: str, lasting: bool, app: str = "") -> None:
    """Say how the app reaches this server, and keep a copy for a server running in the background.

    `app` is set when the app has already been told the address itself.
    """
    if app:
        lines = [f"Connected. Open {app} and press play: it now reads in your voice."]
    elif url:
        lines = [
            "In the app's voice settings choose the Qwen voice server and enter:",
            f"  Server address: {url}/tts",
            f"  Access token:   {token}",
            "This address and token stay the same from now on." if lasting else "This address changes each time the server starts.",
        ]
    else:
        lines = ["Serving on this machine only (no public address).", f"  Access token: {token}"]
    CONNECTION_FILE.write_text("\n".join(lines) + "\n", encoding="utf-8")
    CONNECTION_FILE.chmod(0o600)
    if os.environ.get("COMPROSODY_VOICE_SERVICE") and not app:
        # A background service writes to the system log; keep the token out of it.
        say(f"ready{f' at {url}/tts' if url else ''} (address and token are in {CONNECTION_FILE})")
        return
    for line in lines:
        say(line)


def local_reference(args: argparse.Namespace, hear) -> tuple[Path, str]:
    """Take the reference from a file on this machine and keep it for later runs.

    `hear` turns samples into text; it writes the transcript when none is given.
    """
    import soundfile as sf

    source = existing_file(args.ref_audio)
    if not source:
        sys.exit(f"[voice] there is no file at {args.ref_audio}.")
    audio, rate = load_audio(source)
    seconds = len(audio) / rate
    start, end = args.ref_start, args.ref_end
    if start is None and end is None and seconds > 16:
        chosen = pick_clip(frame_levels(audio, rate))
        if chosen:
            start, end = chosen
            say(f"the recording is {seconds:.0f}s long; cloning from {start:.2f}s to {end:.2f}s, which starts and ends in a pause")
        else:
            start, end = 0.0, 15.0
            say(f"the recording is {seconds:.0f}s long and has no clear pauses; cloning from its first 15s")
    cut = start is not None or end is not None
    if cut:
        first = int(max(0.0, start or 0.0) * rate)
        last = min(len(audio), int(end * rate)) if end is not None else len(audio)
        audio = audio[first:last]
    if len(audio) / rate < 3:
        sys.exit("[voice] the reference needs at least three seconds of speech.")
    given = (args.ref_text or "").strip()
    if given and existing_file(given):
        given = existing_file(given).read_text(encoding="utf-8").strip()
    if given and cut and not (args.ref_start is not None or args.ref_end is not None):
        sys.exit("[voice] --ref-text must match the clip. With a long recording give --ref-start and --ref-end too, or leave --ref-text out.")
    if not given:
        if hear is None:
            sys.exit("[voice] give --ref-text (the words spoken in the recording); it cannot be written automatically here.")
        given = hear(audio, rate)
        say(f"transcript, as heard: “{given}”")
        say("if a word is wrong, run again with --ref-text and the right words")
    sf.write(str(REF_AUDIO), audio, rate, subtype="PCM_16")
    REF_TEXT.write_text(given + "\n", encoding="utf-8")
    return REF_AUDIO, given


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
    kit = bool(app and args.key)

    import torch

    # The listener checks each generated sentence, and writes the transcript
    # of a local recording that comes without one.
    checker: Checker | None = None
    if not args.no_verify or (args.ref_audio and not args.ref_text):
        try:
            checker = Checker(torch, "cuda" if torch.cuda.is_available() else "cpu")
        except Exception as error:
            say(f"could not load the listener ({error!r}); continuing without it")

    if args.ref_audio:
        ref_audio, ref_text = local_reference(args, checker.hear if checker else None)
    elif kit:
        ref_audio, ref_text = fetch_reference(app, args.key)
    elif REF_AUDIO.exists() and REF_TEXT.exists():
        ref_audio, ref_text = REF_AUDIO, REF_TEXT.read_text(encoding="utf-8").strip()
        say("using the reference recording kept from an earlier run")
    else:
        sys.exit("[voice] give --ref-audio (a recording of your voice on this machine), or --app and --key to fetch it from the app.")
    say(f"reference: {ref_audio.name}, transcript “{ref_text[:60]}…”")

    voice = Voice(args.model, ref_audio, ref_text, args.temperature, checker=None if args.no_verify else checker)
    batch = args.batch or (3 if voice.device == "cuda" else 1)

    say("warming up")
    warm = voice.speak("This is my voice, ready to read aloud.", 1)
    say(f"warm-up: {warm['seconds']:.1f}s of audio in {warm['took']:.1f}s ({warm['seconds'] / max(warm['took'], 0.01):.1f}x real time)")
    if args.sample:
        body, mime = encode_audio(warm["audio"], warm["rate"])
        Path(args.sample).write_bytes(body)
        say(f"wrote a sample to {args.sample} ({mime})")

    token = access_token(args.token)
    server = ThreadingHTTPServer(("127.0.0.1", args.port), make_handler(voice, token, batch))
    threading.Thread(target=server.serve_forever, daemon=True).start()
    say(f"listening on http://127.0.0.1:{args.port}")

    def connect(url: str, lasting: bool) -> None:
        """Hand the public address to the app, or say how to enter it there."""
        told = kit and not args.no_register and register(app, args.key, url, token, voice)
        announce(url, token, lasting, app if told else "")

    def wait_forever() -> int:
        say("leave this running while you listen. Ctrl+C stops the server.")
        try:
            while True:
                time.sleep(3600)
        except KeyboardInterrupt:
            say("stopping")
            return 0

    if args.no_tunnel:
        announce("", token, lasting=True)
        return wait_forever()
    if args.public_url:
        connect(args.public_url.rstrip("/"), lasting=True)
        return wait_forever()
    if args.funnel:
        try:
            url = open_funnel(args.port)
        except Exception as error:
            say(f"{error}. Using a temporary Cloudflare address instead.")
        else:
            if not wait_until_public(url, seconds=60):
                say("the Tailscale address does not answer from here yet; it can take a minute the first time")
            connect(url, lasting=True)
            say("to stop publishing it later: tailscale funnel --https=443 off")
            return wait_forever()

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
            connect(url, lasting=False)
            say("leave this running while you listen. Ctrl+C stops the server.")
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
    parser.add_argument("--ref-audio", help="a recording of your voice on this machine, instead of the app's")
    parser.add_argument("--ref-text", help="the words spoken in it, as text or a file path (default: written by listening to it)")
    parser.add_argument("--ref-start", type=float, help="use the recording from this second")
    parser.add_argument("--ref-end", type=float, help="use the recording up to this second")
    parser.add_argument("--token", help="access token to use (default: one made on the first run and kept)")
    parser.add_argument("--sample", help="also write the warm-up sentence to this file")
    parser.add_argument("--no-verify", action="store_true", help="skip listening to each sentence and redoing glitches")
    parser.add_argument("--funnel", action="store_true", help="publish at this machine's fixed Tailscale address (Tailscale Funnel)")
    parser.add_argument("--public-url", help="this server's own public https address; skips the tunnel")
    parser.add_argument("--no-tunnel", action="store_true", help="serve on this machine only")
    parser.add_argument("--no-register", action="store_true", help="do not tell the app the address")
    parser.add_argument("--install-service", action="store_true", help="Linux: run in the background and start with the computer")
    return parser.parse_args(argv)


def main() -> int:
    argv = sys.argv[1:]
    args = parse_args(argv)  # fail on bad arguments before any setup
    if os.environ.get("COMPROSODY_VOICE_STAGE") == "serve":
        return stage_two(args)
    return stage_one(argv)


if __name__ == "__main__":
    raise SystemExit(main())
