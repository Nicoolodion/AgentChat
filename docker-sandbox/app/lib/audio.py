"""
Audio (speech-to-text) engine for the Chatinterface Agent sandbox.

Backed by `faster-whisper` (CTranslate2 int8, CPU) — the optimized Whisper
implementation the agent's audio_analyze / video_analyze tools use to
transcribe audio or video files. Runs as a long-lived detached HTTP server
(started in the background by entrypoint.sh) on 127.0.0.1:WHISPER_PORT; the
sandbox API server proxies /audio calls to it over localhost HTTP.

faster-whisper runs ~4x faster than openai-whisper with comparable accuracy and
ships its own CTranslate2 runtime (no torch needed). The `int8` compute type on
CPU is the fastest path on the host (i5-9500T, 6C/6T, no GPU): small ~5-8x
realtime, medium ~1-2x realtime.

Model weights (Systran/faster-whisper-<size>) are auto-downloaded from
HuggingFace on first load and cached under $HF_HOME. The build pre-downloads
the `small` (default) + `medium` (highest quality available offline) models
into /app/models/whisper_cache so the default paths never need network at
runtime; other sizes download on demand (egress goes through the sandbox netns).

The /audio and /whisper/status HTTP routes in sandbox_server.py call:
  - get_status()        → read status file + probe the local whisper server
  - handle_transcribe() → forward the file path + options to the whisper
                          subprocess, which extracts audio (ffmpeg) and runs
                          transcription with segment timestamps
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import threading
import time
import traceback
import urllib.request
import urllib.error
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Optional

# ── Configuration ────────────────────────────────────────────────────────────

# Writable volume for the readiness status file + server log + the persistent
# HF model cache. Shared with the OCR engine (/models); the whisper cache lives
# at /models/.hf_cache so it survives restarts. MUST be a mounted volume (the
# image rootfs is read-only).
MODELS_DIR = Path(os.environ.get("WHISPER_MODELS_DIR", "/models"))

# Pre-downloaded model cache shipped in the image (Systran/faster-whisper-*),
# staged into the persistent HF cache on first boot (see _ensure_hf_cache).
MODEL_SRC_DIR = Path(os.environ.get("WHISPER_MODEL_SRC_DIR", "/app/models/whisper_cache"))

STATUS_FILE = MODELS_DIR / ".whisper-status.json"
SERVER_LOG = MODELS_DIR / "whisper-server.log"

# Distinct from the OCR engine (8181). The sandbox shares one netns (gluetun),
# but both engines bind 127.0.0.1 inside the container, so they coexist.
WHISPER_PORT = int(os.environ.get("WHISPER_PORT", "8182"))
WHISPER_HOST = "127.0.0.1"
WHISPER_DEVICE = os.environ.get("WHISPER_DEVICE", "cpu").strip() or "cpu"
WHISPER_COMPUTE = os.environ.get("WHISPER_COMPUTE_TYPE", "int8").strip() or "int8"
WHISPER_THREADS = int(os.environ.get("WHISPER_THREADS", os.environ.get("LLAMA_THREADS", "6")))
WHISPER_NUM_WORKERS = int(os.environ.get("WHISPER_NUM_WORKERS", "1"))

# The model loaded eagerly at bootstrap so the first transcription request is
# not penalized by a one-time download / weight load. Other requested sizes
# load lazily on first use (cached under /models/.hf_cache).
WHISPER_DEFAULT_MODEL = os.environ.get("WHISPER_DEFAULT_MODEL", "small").strip() or "small"

# Quality / speed knobs (applied per request; the agent can override via the
# tool parameters). beam_size=1 is greedy-decode-fast; raise to 5 for better
# accuracy on noisy / overlapping speech at ~3-5x cost. VAD trim silences so
# the decoder never wastes time on non-speech gaps (faster + cleaner output).
DEFAULT_BEAM_SIZE = int(os.environ.get("WHISPER_BEAM_SIZE", "1"))
DEFAULT_VAD_FILTER = os.environ.get("WHISPER_VAD_FILTER", "1") == "1"

SERVER_READY_TIMEOUT = int(os.environ.get("WHISPER_READY_TIMEOUT", "180"))

# ffmpeg is the single hard runtime dependency for audio extraction; the Docker
# build installs it. Without it transcription of container formats (mp4, mkv,
# mp3, …) cannot work — we can only accept pre-decoded 16kHz mono wav.
FFMPEG_BIN = os.environ.get("FFMPEG_BIN", "ffmpeg")
FFPROBE_BIN = os.environ.get("FFPROBE_BIN", "ffprobe")

# One transcription may run at a time: CTranslate2 predict is not thread-safe
# across concurrent calls. The HTTP server stays threaded so /health + /status
# remain responsive during a long /audio run.
WHISPER_CALL_TIMEOUT = int(os.environ.get("WHISPER_CALL_TIMEOUT", "600"))

# Sizes the agent may request (faster-whisper maps these to the Systran HF
# repos). large-v3 is heaviest (3GB int8) — only usable on a beefy host; the
# host here (i5-9500T / 6G container) defaults to `small`, with `medium` as
# the recommended quality step-up.
VALID_MODELS = ("tiny", "base", "small", "medium", "large-v3", "large-v2")
VALID_LANGS = ("auto", "en", "de", "fr", "es", "it", "pt", "nl", "ru", "ja",
               "zh", "ko", "ar", "hi", "tr", "pl", "sv", "no", "da", "fi",
               "cs", "el", "he", "hu", "ro", "uk", "vi", "th", "id", "ca")

# Cap extracted-audio / single-segment payloads so a 2-hour file cannot OOM the
# worker or stall the gunicorn request past its 300s timeout. Long media is
# transcribed in full but the returned segment list is truncated (the full text
# is still returned; only the per-segment timeline is bounded).
MAX_SEGMENTS_RETURNED = int(os.environ.get("WHISPER_MAX_SEGMENTS", "2000"))

# ── Colored logging (mirrors ocr.py so the banners render in `docker logs`) ──

_USE_COLOR = sys.stdout.isatty() or os.environ.get("WHISPER_FORCE_COLOR", "1") == "1"

_CODE = {
    "reset": "\033[0m", "bold": "\033[1m", "dim": "\033[2m",
    "red": "\033[31m", "green": "\033[32m", "yellow": "\033[33m",
    "blue": "\033[34m", "magenta": "\033[35m", "cyan": "\033[36m",
    "gray": "\033[90m", "bg_blue": "\033[44m",
}


def _c(name: str, text: str) -> str:
    if not _USE_COLOR:
        return text
    code = _CODE.get(name, "")
    return f"{code}{text}{_CODE['reset']}" if code else text


def _ts() -> str:
    return time.strftime("%H:%M:%S")


def log(msg: str, *, level: str = "info") -> None:
    color = {"info": "cyan", "ok": "green", "warn": "yellow",
             "error": "red", "step": "blue"}.get(level, "cyan")
    tag = level.upper().ljust(5)
    print(f"{_c('dim', _ts())} {_c(color, f'[{tag}]')} {_c('magenta', 'whisper:')} {msg}")


def banner(title: str, subtitle: str = "") -> None:
    print()
    print(_c("bg_blue", " " * 60))
    print(_c("bold", f"  {title}"))
    if subtitle:
        print(_c("dim", f"  {subtitle}"))
    print(_c("bg_blue", " " * 60))
    print(_c("cyan", "═" * 58))


def banner_done(title: str, detail: str = "", *, err: bool = False) -> None:
    print(_c("bg_blue" if not err else "red", " " * 60))
    print(_c("bold", f"  {title}"))
    if detail:
        print(_c("dim", ("  " + detail)[:60]))
    print(_c("bg_blue" if not err else "red", " " * 60))
    print(_c("gray", "─" * 58))


class AudioUnavailable(Exception):
    """Raised when transcription cannot run (engine down / ffmpeg missing / bad input)."""


# ── Status file ──────────────────────────────────────────────────────────────

def _default_status() -> dict[str, Any]:
    return {
        "active": False,
        "ready": False,
        "state": "unknown",
        "message": "",
        "errors": [],
        "engine": "faster-whisper",
        "device": WHISPER_DEVICE,
        "compute_type": WHISPER_COMPUTE,
        "default_model": WHISPER_DEFAULT_MODEL,
        "models_loaded": [],
        "models": [],
        "valid_models": list(VALID_MODELS),
        "port": WHISPER_PORT,
    }


def _read_status() -> dict[str, Any]:
    try:
        return json.loads(STATUS_FILE.read_text("utf-8"))
    except Exception:
        return _default_status()


def _write_status(data: dict[str, Any]) -> None:
    data["updated_at"] = time.time()
    tmp = STATUS_FILE.with_suffix(".tmp")
    try:
        MODELS_DIR.mkdir(parents=True, exist_ok=True)
        tmp.write_text(json.dumps(data, indent=2), "utf-8")
        tmp.replace(STATUS_FILE)
    except Exception:
        # If /models is read-only we cannot persist the flag; fall back to the
        # in-process cached status used by the route.
        _MEM_STATUS.update(data)


_MEM_STATUS: dict[str, Any] = _default_status()


def get_status() -> dict[str, Any]:
    """Return the current whisper status, probing the live server for liveness."""
    data = _read_status()
    if _MEM_STATUS and _MEM_STATUS.get("updated_at"):
        data.update({k: v for k, v in _MEM_STATUS.items() if k != "updated_at"})

    live = _probe_server(timeout=2)
    if live:
        data["active"] = True
        data["ready"] = True
        data["state"] = "ready"
        data["message"] = "Whisper engine is online."
    else:
        if data.get("state") not in ("deactivated", "preparing"):
            data["state"] = "preparing"
        data["active"] = False
        data["ready"] = False
    return data


# ── Local whisper server probe ───────────────────────────────────────────────

def _server_url(path: str) -> str:
    return f"http://{WHISPER_HOST}:{WHISPER_PORT}{path}"


def _probe_server(timeout: float = 2.0) -> bool:
    try:
        with urllib.request.urlopen(_server_url("/health"), timeout=timeout) as resp:
            if resp.status != 200:
                return False
            body = resp.read().decode("utf-8", "ignore").strip()
            try:
                parsed = json.loads(body)
                return isinstance(parsed, dict) and parsed.get("status") == "ok"
            except (ValueError, TypeError):
                return body == "ok"
    except Exception:
        return False


# ── ffmpeg helpers (shared by both sides; no heavy deps) ──────────────────────

def _have_ffmpeg() -> bool:
    return bool(shutil.which(FFMPEG_BIN)) and bool(shutil.which(FFPROBE_BIN))


def _ffprobe_duration(path: str) -> float:
    """Best-effort media duration in seconds via ffprobe. 0.0 on failure."""
    try:
        out = subprocess.run(
            [FFPROBE_BIN, "-v", "error",
             "-show_entries", "format=duration",
             "-of", "default=noprint_wrappers=1:nokey=1", path],
            check=True, capture_output=True, timeout=30,
        )
        return max(0.0, float(out.stdout.decode("utf-8", "ignore").strip() or 0.0))
    except Exception:
        return 0.0


def has_audio_stream(path: str) -> bool:
    """True if the container declares at least one audio stream (via ffprobe).

    Used by the video-prepare route to decide whether to even attempt a
    transcription (avoids a needless ffmpeg decode when the clip is silent /
    audio-less)."""
    if not shutil.which(FFPROBE_BIN):
        return True  # assume yes — let the transcriber try + report no speech
    try:
        out = subprocess.run(
            [FFPROBE_BIN, "-v", "error", "-select_streams", "a",
             "-show_entries", "stream=codec_type",
             "-of", "default=noprint_wrappers=1", path],
            check=True, capture_output=True, timeout=20,
        )
        return "codec_type=audio" in out.stdout.decode("utf-8", "ignore")
    except Exception:
        return True


def _is_wav_16k_mono(path: str) -> bool:
    """Cheap sniff: is the file already a 16kHz mono WAV we can feed directly?"""
    try:
        out = subprocess.run(
            [FFPROBE_BIN, "-v", "error",
             "-show_entries", "stream=sample_rate,channels,codec_name",
             "-of", "default=noprint_wrappers=1", path],
            check=True, capture_output=True, timeout=20,
        )
        txt = out.stdout.decode("utf-8", "ignore")
        return ("sample_rate=16000" in txt and "channels=1" in txt
                and "codec_name=pcm" in txt)
    except Exception:
        return False


def extract_audio(input_path: str, out_wav: str, *, timeout: int = 240) -> str:
    """Decode any ffmpeg-readable audio/video to 16kHz mono WAV.

    faster-whisper expects 16kHz mono PCM. ffmpeg does the decode + resample in
    one pass; if the input is already a 16kHz mono WAV it is passed through
    unchanged (avoids a needless decode). Returns the wav path.
    """
    if not shutil.which(FFMPEG_BIN):
        raise AudioUnavailable("ffmpeg is not available in the sandbox to decode audio")
    if _is_wav_16k_mono(input_path):
        # Symlink/copy so the caller's out_wav contract holds without a decode.
        try:
            if os.path.abspath(input_path) != os.path.abspath(out_wav):
                shutil.copyfile(input_path, out_wav)
            return out_wav
        except Exception:
            pass
    cmd = [FFMPEG_BIN, "-nostdin", "-y", "-i", input_path,
           "-vn", "-ac", "1", "-ar", "16000", "-f", "wav", out_wav]
    try:
        subprocess.run(cmd, check=True, capture_output=True, timeout=timeout)
    except subprocess.CalledProcessError as e:
        raise AudioUnavailable(
            f"ffmpeg audio extraction failed: "
            f"{(e.stderr or b'').decode('utf-8','ignore')[:300]}"
        )
    except subprocess.TimeoutExpired:
        raise AudioUnavailable("ffmpeg audio extraction timed out")
    return out_wav


# ── Transcription (gunicorn worker → whisper subprocess over localhost HTTP) ──

def handle_transcribe(
    input_path: str,
    *,
    model_size: Optional[str] = None,
    language: str = "auto",
    beam_size: Optional[int] = None,
    vad_filter: Optional[bool] = None,
    word_timestamps: bool = False,
) -> dict[str, Any]:
    """Forward a workspace file to the local whisper server and return the
    transcript. The subprocess decodes audio (ffmpeg) + runs faster-whisper; we
    only proxy the request so the heavy CTranslate2 imports stay out of the
    gunicorn worker (mirrors the OCR proxy pattern).
    """
    if model_size is not None and model_size not in VALID_MODELS:
        raise AudioUnavailable(
            f"invalid model '{model_size}'; must be one of {', '.join(VALID_MODELS)}"
        )
    if not os.path.exists(input_path):
        raise AudioUnavailable(f"input file not found: {input_path}")

    if not _probe_server(timeout=3):
        raise AudioUnavailable(
            "Whisper engine is not running. It may still be warming up, or "
            "deactivated (check sandbox logs: /models/whisper-server.log)."
        )

    payload = {
        "audio_path": input_path,
        "model": model_size or "",
        "language": language,
        "beam_size": -1 if beam_size is None else int(beam_size),
        "vad_filter": -1 if vad_filter is None else (1 if vad_filter else 0),
        "word_timestamps": 1 if word_timestamps else 0,
    }
    body = json.dumps(payload).encode("utf-8")
    req = urllib.request.Request(
        _server_url("/audio"), data=body,
        headers={"Content-Type": "application/json"}, method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=WHISPER_CALL_TIMEOUT) as resp:
            raw = resp.read().decode("utf-8", "ignore")
            status = resp.status
    except urllib.error.HTTPError as e:
        detail = e.read().decode("utf-8", "ignore")[:500]
        raise AudioUnavailable(f"whisper-server HTTP {e.code}: {detail}")
    except Exception as e:
        raise AudioUnavailable(f"whisper-server request failed: {e}")

    try:
        data = json.loads(raw) if raw else {}
    except (ValueError, TypeError):
        raise AudioUnavailable(f"whisper-server returned non-JSON: {raw[:200]}")

    if status != 200:
        msg = data.get("error") or f"whisper-server HTTP {status}"
        raise AudioUnavailable(msg)
    if isinstance(data, dict) and data.get("error"):
        raise AudioUnavailable(str(data["error"]))
    return data


# ── Whisper subprocess: model loading + transcription ────────────────────────
# Everything below is imported lazily by the whisper subprocess only (bootstrap()
# + the HTTP server). The gunicorn server never imports faster_whisper / ctranslate2.

_MODELS: dict[str, Any] = {}            # model_size -> loaded WhisperModel
_MODELS_LOCK = threading.Lock()
_INFER_LOCK = threading.Lock()         # serializes transcribe() (not thread-safe)
_BOOTSTRAP_LIVE = False


def _ensure_hf_cache() -> None:
    """Point the HF cache at the persistent /models volume so downloaded models
    survive restarts, and stage the baked-in default models there on first boot.

    faster-whisper downloads Systran/faster-whisper-<size> to $HF_HOME. The
    entrypoint sets HOME=/tmp/.root-home (tmpfs) so without this redirect every
    restart would re-download. We set HF_HOME=/models/.hf_cache and copy the
    image-baked cache (built in the Dockerfile) there on first boot.
    """
    hf_cache = MODELS_DIR / ".hf_cache"
    try:
        os.environ["HF_HOME"] = str(hf_cache)
        os.environ["HF_HUB_CACHE"] = str(hf_cache / "hub")
        hf_cache.mkdir(parents=True, exist_ok=True)
    except Exception as e:
        log(f"could not prepare HF cache dir: {e}", level="warn")
        return
    src = MODEL_SRC_DIR
    if not src.is_dir():
        return
    dst_hub = hf_cache / "hub"
    try:
        if not dst_hub.exists() or not any(dst_hub.iterdir()):
            if any(src.iterdir()):
                shutil.copytree(str(src), str(dst_hub), dirs_exist_ok=True)
                log(f"staged baked-in whisper models -> {dst_hub}", level="step")
    except Exception as e:
        log(f"could not stage baked-in whisper models: {e}", level="warn")


def _load_model(model_size: str) -> Any:
    """Import faster_whisper lazily and load (or reuse) a model for `model_size`.

    Models are cached in-process keyed by size, so a run that switches sizes
    pays the load cost once per size. The default model is pre-loaded at
    bootstrap so the common path is instant.
    """
    from faster_whisper import WhisperModel  # type: ignore  # local import keeps ctranslate2 out of gunicorn

    try:
        import ctranslate2  # type: ignore
        ctranslate2.set_num_threads(max(1, WHISPER_THREADS))
        log(f"ctranslate2.set_num_threads({max(1, WHISPER_THREADS)})", level="step")
    except Exception:
        pass

    model = WhisperModel(
        model_size,
        device=WHISPER_DEVICE,
        compute_type=WHISPER_COMPUTE,
        cpu_threads=max(1, WHISPER_THREADS),
        num_workers=WHISPER_NUM_WORKERS,
    )
    log(f"loaded faster-whisper '{model_size}' ({WHISPER_DEVICE}/{WHISPER_COMPUTE})", level="ok")
    return model


def _get_model(model_size: str) -> Any:
    global _MODELS
    if model_size not in _MODELS:
        with _MODELS_LOCK:
            if model_size not in _MODELS:
                _MODELS[model_size] = _load_model(model_size)
    return _MODELS[model_size]


def _transcribe_request(payload: dict[str, Any]) -> dict[str, Any]:
    """Full transcription of one audio/video file. Runs inside the whisper
    subprocess: extract audio (ffmpeg) + run faster-whisper + return segments.
    """
    audio_path = str(payload.get("audio_path") or "").strip()
    if not audio_path:
        raise AudioUnavailable("missing audio_path")
    if not os.path.exists(audio_path):
        raise AudioUnavailable(f"input file not found: {audio_path}")

    model_size = str(payload.get("model") or WHISPER_DEFAULT_MODEL).strip() or WHISPER_DEFAULT_MODEL
    if model_size not in VALID_MODELS:
        raise AudioUnavailable(
            f"invalid model '{model_size}'; must be one of {', '.join(VALID_MODELS)}"
        )
    language = str(payload.get("language") or "auto").strip() or "auto"
    beam_raw = payload.get("beam_size")
    beam_size = DEFAULT_BEAM_SIZE if beam_raw in (None, -1, "") else int(beam_raw)
    vad_raw = payload.get("vad_filter")
    vad_filter = DEFAULT_VAD_FILTER if vad_raw in (None, -1, "") else bool(vad_raw)
    word_ts = bool(payload.get("word_timestamps"))

    # Decode to 16kHz mono WAV in /tmp (tmpfs, fast + read/write).
    tmp_wav = f"/tmp/whisper-{os.getpid()}-{int(time.time() * 1000)}.wav"
    try:
        extract_audio(audio_path, tmp_wav)
        duration_src = _ffprobe_duration(audio_path)
        if duration_src <= 0:
            duration_src = _ffprobe_duration(tmp_wav)

        lang_arg: Optional[str] = None if language == "auto" else language
        model = _get_model(model_size)
        t0 = time.time()
        segments_gen, info = model.transcribe(
            tmp_wav,
            language=lang_arg,
            beam_size=beam_size,
            vad_filter=vad_filter,
            vad_parameters=None,
            word_timestamps=word_ts,
        )
        # faster_whisper returns a generator; materialize it now so the whole
        # decode happens under _INFER_LOCK (the GPU/CPU work is not reentrant).
        segments: list[dict[str, Any]] = []
        for seg in segments_gen:
            entry: dict[str, Any] = {
                "start": round(float(seg.start), 2),
                "end": round(float(seg.end), 2),
                "text": (seg.text or "").strip(),
            }
            if word_ts and getattr(seg, "words", None):
                entry["words"] = [
                    {"start": round(float(w.start), 2),
                     "end": round(float(w.end), 2),
                     "word": (w.word or "").strip(),
                     "probability": round(float(getattr(w, "probability", 0.0) or 0.0), 3)}
                    for w in seg.words
                ]
            segments.append(entry)
        elapsed = time.time() - t0
    finally:
        try:
            os.unlink(tmp_wav)
        except Exception:
            pass

    full_text = " ".join(s["text"] for s in segments if s["text"])
    detected = getattr(info, "language", None) or language
    info_duration = getattr(info, "duration", None)
    duration = float(info_duration) if info_duration else (duration_src or 0.0)
    # Bound the per-segment timeline volume; the full text is always returned.
    truncated = len(segments) > MAX_SEGMENTS_RETURNED
    ret_segments = segments if not truncated else segments[:MAX_SEGMENTS_RETURNED]

    return {
        "model": model_size,
        "language": detected,
        "language_probability": round(float(getattr(info, "language_probability", 0.0) or 0.0), 3),
        "duration": round(duration, 2),
        "segment_count": len(segments),
        "segments_truncated": truncated,
        "segments": ret_segments,
        "text": full_text,
        "transcribe_seconds": round(elapsed, 2),
        "realtime_factor": round(elapsed / duration, 3) if duration > 0 else None,
    }


# ── Whisper subprocess HTTP server ────────────────────────────────────────────

class _WhisperHandler(BaseHTTPRequestHandler):
    server_version = "ChatinterfaceWhisper/1.0"

    def _send(self, status: int, payload: dict[str, Any]) -> None:
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        try:
            self.wfile.write(body)
        except Exception:
            pass

    def log_message(self, fmt: str, *args: Any) -> None:
        pass  # keep our own log file

    def do_GET(self) -> None:
        if self.path == "/health" or self.path.startswith("/health?"):
            if _MODELS:
                self._send(200, {
                    "status": "ok", "engine": "faster-whisper",
                    "device": WHISPER_DEVICE, "compute_type": WHISPER_COMPUTE,
                    "default_model": WHISPER_DEFAULT_MODEL,
                    "models_loaded": sorted(_MODELS.keys()),
                })
            else:
                self._send(503, {"status": "loading", "engine": "faster-whisper",
                                 "error": "no model loaded yet"})
            return
        if self.path == "/status" or self.path.startswith("/status?"):
            self._send(200, get_status())
            return
        self._send(404, {"error": "not found"})

    def do_POST(self) -> None:
        if self.path != "/audio":
            self._send(404, {"error": "not found"})
            return
        try:
            length = int(self.headers.get("Content-Length", "0") or "0")
        except ValueError:
            length = 0
        raw = self.rfile.read(length) if length > 0 else b""
        try:
            req = json.loads(raw.decode("utf-8")) if raw else {}
        except (ValueError, TypeError):
            self._send(400, {"error": "invalid JSON body"})
            return
        # Serialize inference: CTranslate2 predict is not thread-safe.
        if not _INFER_LOCK.acquire(timeout=WHISPER_CALL_TIMEOUT):
            self._send(503, {"error": "Whisper engine is busy with another request; retry shortly."})
            return
        try:
            result = _transcribe_request(req)
        except AudioUnavailable as e:
            self._send(503, {"error": str(e)})
            return
        except Exception as e:
            tb = traceback.format_exc()
            log(f"transcription failed: {e}\n{tb}", level="error")
            self._send(500, {"error": f"transcription failed: {e}"})
            return
        finally:
            _INFER_LOCK.release()
        self._send(200, result)


def _start_http_server() -> Optional[ThreadingHTTPServer]:
    """Bind the whisper HTTP server on 127.0.0.1:WHISPER_PORT."""
    try:
        srv = ThreadingHTTPServer((WHISPER_HOST, WHISPER_PORT), _WhisperHandler)
    except OSError as e:
        log(f"could not bind {WHISPER_HOST}:{WHISPER_PORT}: {e}", level="error")
        return None
    log(f"Whisper server listening on http://{WHISPER_HOST}:{WHISPER_PORT}", level="ok")
    return srv


# ── Bootstrap (background process) ──────────────────────────────────────────

def bootstrap() -> None:
    """Entry point invoked in the background by entrypoint.sh.

    Pre-stages the HF cache, binds a local HTTP server on
    127.0.0.1:WHISPER_PORT that serves /audio + /health, and eagerly loads the
    default model so the first request is fast. Keeps the status file updated so
    the app can decide whether to advertise the audio tools. Never raises —
    always writes a final status.
    """
    banner("Chatinterface Whisper — faster-whisper",
           f"{WHISPER_DEVICE}/{WHISPER_COMPUTE} · default={WHISPER_DEFAULT_MODEL}")
    status = _default_status()
    status["state"] = "preparing"
    status["message"] = "Preparing Whisper engine (loading faster-whisper)…"
    _write_status(status)

    try:
        MODELS_DIR.mkdir(parents=True, exist_ok=True)
    except Exception as e:
        status["state"] = "deactivated"
        status["message"] = f"/models not writable: {e}. Mount a /models volume."
        status["errors"].append(status["message"])
        log(f"/models not writable: {e}", level="error")
        _write_status(status)
        return

    if not _have_ffmpeg():
        status["state"] = "deactivated"
        status["message"] = "ffmpeg/ffprobe not found in the sandbox image."
        status["errors"].append(status["message"])
        _write_status(status)
        banner_done("WHISPER DEACTIVATED", status["message"], err=True)
        return

    _ensure_hf_cache()

    global _BOOTSTRAP_LIVE
    srv = _start_http_server()
    if srv is None:
        status["state"] = "deactivated"
        status["message"] = f"could not bind Whisper server port {WHISPER_PORT}"
        status["errors"].append(status["message"])
        _write_status(status)
        banner_done("WHISPER DEACTIVATED", status["message"], err=True)
        return
    _BOOTSTRAP_LIVE = True

    server_thread = threading.Thread(
        target=_serve_forever, args=(srv,), name="whisper-http", daemon=True
    )
    server_thread.start()

    # Eagerly load the default model so the first /audio call isn't slow.
    try:
        _get_model(WHISPER_DEFAULT_MODEL)
        status = _read_status()
        status["models_loaded"] = sorted(_MODELS.keys())
    except Exception as e:
        status = _read_status()
        status["state"] = "deactivated"
        status["active"] = False
        status["ready"] = False
        status["message"] = f"faster-whisper model load failed: {e}"
        status["errors"].append(status["message"])
        _write_status(status)
        banner_done("WHISPER DEACTIVATED", status.get("message", ""), err=True)
        # Keep the http server up so /health reports the failure (not conn refused).
        _serve_until_exit(server_thread)
        return

    status = _read_status()
    status["active"] = True
    status["ready"] = True
    status["state"] = "ready"
    status["models_loaded"] = sorted(_MODELS.keys())
    status["message"] = "Whisper engine is online."
    _write_status(status)
    banner_done("WHISPER READY",
                f"faster-whisper @ {WHISPER_HOST}:{WHISPER_PORT} "
                f"({WHISPER_DEVICE}/{WHISPER_COMPUTE}, loaded={','.join(sorted(_MODELS.keys()))})")
    _serve_until_exit(server_thread)


def _serve_forever(srv: ThreadingHTTPServer) -> None:
    try:
        srv.serve_forever()
    except Exception as e:
        log(f"http server stopped: {e}", level="error")


def _serve_until_exit(server_thread: threading.Thread) -> None:
    try:
        while server_thread.is_alive():
            server_thread.join(timeout=3600)
    except KeyboardInterrupt:
        pass


# ── CLI ──────────────────────────────────────────────────────────────────────

def _cli() -> int:
    if len(sys.argv) < 2:
        print("usage: audio.py {--bootstrap|--status|--probe}", file=sys.stderr)
        return 2
    cmd = sys.argv[1]
    if cmd == "--bootstrap":
        bootstrap()
        return 0
    if cmd == "--status":
        print(json.dumps(get_status(), indent=2))
        return 0
    if cmd == "--probe":
        return 0 if _probe_server(timeout=5) else 1
    print(f"unknown command: {cmd}", file=sys.stderr)
    return 2


if __name__ == "__main__":
    raise SystemExit(_cli())
