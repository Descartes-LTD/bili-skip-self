"""Local FastAPI helper for Bilibili audio download and faster-whisper transcription.

Design:
- Binds only to 127.0.0.1 and is called by the extension background.
- Audio is fetched from Bilibili playurl (with yt-dlp fallback) into a temporary
  directory and deleted after the request.
- /transcribe supports optional startSec/endSec. If a full transcript cache exists,
  the range is sliced from it; otherwise clip_timestamps limits Whisper's work.
- Range requests never overwrite the full per-cid transcript cache.
- CUDA is preferred and falls back to CPU on runtime/model-load failure.
"""

from __future__ import annotations

import json
import math
import os
import re
import tempfile
import time
import urllib.request
from pathlib import Path
from typing import Optional
from urllib.parse import urlencode, urlsplit

from fastapi import FastAPI, Header, HTTPException
from pydantic import BaseModel, Field

HELPER_TOKEN = os.getenv("HELPER_TOKEN", "").strip()
WHISPER_MODEL = os.getenv("WHISPER_MODEL", "small").strip() or "small"
WHISPER_DEVICE = os.getenv("WHISPER_DEVICE", "auto").strip() or "auto"
WHISPER_COMPUTE_TYPE = os.getenv("WHISPER_COMPUTE_TYPE", "auto").strip() or "auto"
WHISPER_LANGUAGE = os.getenv("WHISPER_LANGUAGE", "zh").strip()
BILI_COOKIE_FILE = os.getenv("BILI_COOKIE_FILE", "").strip()
CACHE_TTL_DAYS = int(os.getenv("CACHE_TTL_DAYS", "30") or "30")
HELPER_PORT = int(os.getenv("HELPER_PORT", "8765") or "8765")
CACHE_DIR = Path(
    os.getenv("HELPER_CACHE_DIR", str(Path(__file__).resolve().parent / "cache"))
).expanduser()

USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36"
)

app = FastAPI(title="Bili Skip Self Helper", version="0.1.2")

_model = None
_model_device: Optional[str] = None
_cpu_fallback = False


class TranscribeRequest(BaseModel):
    bvid: str = Field(min_length=1)
    cid: int = Field(gt=0)
    page: int = Field(default=1, ge=1)
    title: str = ""
    duration: float = 0.0
    startSec: Optional[float] = Field(default=None, ge=0)
    endSec: Optional[float] = Field(default=None, ge=0)


def require_token(x_helper_token: str = Header(default="")) -> None:
    if HELPER_TOKEN and x_helper_token != HELPER_TOKEN:
        raise HTTPException(status_code=401, detail="invalid helper token")


def configured_language() -> str:
    return WHISPER_LANGUAGE or "auto"


def resolve_transcribe_range(req: TranscribeRequest) -> Optional[tuple[float, float]]:
    has_start = req.startSec is not None
    has_end = req.endSec is not None
    if not has_start and not has_end:
        return None
    if not has_start or not has_end:
        raise HTTPException(status_code=400, detail="startSec and endSec must be provided together")

    start = float(req.startSec)
    end = float(req.endSec)
    if not (math.isfinite(start) and math.isfinite(end)) or end <= start:
        raise HTTPException(status_code=400, detail="invalid transcription range")

    if req.duration > 0:
        start = min(max(0.0, start), req.duration)
        end = min(end, req.duration)
        if end <= start:
            raise HTTPException(status_code=400, detail="transcription range is outside video")

    return start, end


def slice_segments(segments: list[dict], start: float, end: float) -> list[dict]:
    return [
        segment
        for segment in segments
        if isinstance(segment, dict)
        and float(segment.get("end", 0)) > start
        and float(segment.get("start", 0)) < end
    ]


@app.get("/health")
def health(x_helper_token: str = Header(default="")) -> dict:
    require_token(x_helper_token)
    return {
        "ok": True,
        "model": WHISPER_MODEL,
        "device": _model_device or WHISPER_DEVICE,
        "language": configured_language(),
    }


def cache_path(cid: int) -> Path:
    return CACHE_DIR / f"{cid}.json"


def read_cache(cid: int) -> Optional[dict]:
    path = cache_path(cid)
    if not path.exists():
        return None
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return None

    if data.get("model") != WHISPER_MODEL:
        return None
    if data.get("configuredLanguage") != configured_language():
        return None

    created = float(data.get("createdAt", 0))
    if CACHE_TTL_DAYS >= 0 and time.time() - created > CACHE_TTL_DAYS * 86400:
        return None
    return data


def write_cache(cid: int, data: dict) -> None:
    CACHE_DIR.mkdir(parents=True, exist_ok=True)
    path = cache_path(cid)
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
    tmp.replace(path)


def _resolve_model_target() -> tuple[str, str]:
    if _cpu_fallback:
        device = "cpu"
        compute = "int8" if WHISPER_COMPUTE_TYPE in ("auto", "float16") else WHISPER_COMPUTE_TYPE
        return device, compute

    device = WHISPER_DEVICE
    if device == "auto":
        try:
            import ctranslate2

            device = "cuda" if ctranslate2.get_cuda_device_count() > 0 else "cpu"
        except Exception:
            device = "cpu"

    compute = WHISPER_COMPUTE_TYPE
    if compute == "auto":
        compute = "float16" if device == "cuda" else "int8"
    return device, compute


def get_model():
    global _model, _model_device, _cpu_fallback
    if _model is not None:
        return _model

    try:
        from faster_whisper import WhisperModel
    except ImportError as exc:
        raise RuntimeError(
            "缺少依赖 faster-whisper，请先执行 pip install -r requirements.txt"
        ) from exc

    device, compute = _resolve_model_target()
    print(
        f"[helper] loading faster-whisper model={WHISPER_MODEL} device={device} compute={compute}",
        flush=True,
    )

    try:
        _model = WhisperModel(WHISPER_MODEL, device=device, compute_type=compute)
    except Exception as exc:
        if device == "cuda" and not _cpu_fallback:
            print(f"[helper] CUDA model load failed ({exc}); retrying on CPU", flush=True)
            _cpu_fallback = True
            _model = None
            _model_device = None
            return get_model()
        raise

    _model_device = device
    return _model


def _bili_headers(bvid: str) -> dict:
    return {
        "User-Agent": USER_AGENT,
        "Referer": f"https://www.bilibili.com/video/{bvid}",
        "Accept": "application/json, video/*, audio/*, */*",
    }


def _fetch_audio_entries(bvid: str, cid: int) -> list[dict]:
    query = urlencode({"bvid": bvid, "cid": cid, "fnval": 4048, "fourk": 1})
    url = f"https://api.bilibili.com/x/player/playurl?{query}"
    request = urllib.request.Request(url, headers=_bili_headers(bvid))
    with urllib.request.urlopen(request, timeout=20) as response:
        payload = json.loads(response.read().decode("utf-8"))

    if payload.get("code") != 0:
        raise RuntimeError(
            f"B站 playurl 接口错误：{payload.get('message') or payload.get('code')}"
        )

    audios = (payload.get("data") or {}).get("dash", {}).get("audio") or []
    if not audios:
        raise RuntimeError("B站接口没有返回 DASH 音轨")

    entries = []
    for audio in sorted(audios, key=lambda item: int(item.get("bandwidth") or 0)):
        urls = []
        for candidate in list(audio.get("backupUrl") or []) + [audio.get("baseUrl")]:
            if isinstance(candidate, str) and candidate and candidate not in urls:
                urls.append(candidate)
        if urls:
            entries.append({"id": audio.get("id"), "bandwidth": audio.get("bandwidth"), "urls": urls})
    return entries


def _probe_url(url: str, headers: dict, timeout: float = 6.0) -> Optional[float]:
    request = urllib.request.Request(url, headers={**headers, "Range": "bytes=0-131071"})
    started = time.time()
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            response.read(131072)
        return time.time() - started
    except Exception:
        return None


def _stream_download(url: str, headers: dict, path: Path, timeout: float = 30.0) -> None:
    request = urllib.request.Request(url, headers=headers)
    with urllib.request.urlopen(request, timeout=timeout) as response, open(path, "wb") as output:
        while True:
            chunk = response.read(1024 * 128)
            if not chunk:
                break
            output.write(chunk)
    if path.stat().st_size == 0:
        raise RuntimeError("下载结果为空")


def _download_audio_direct(bvid: str, cid: int, out_dir: Path) -> str:
    headers = _bili_headers(bvid)
    entries = _fetch_audio_entries(bvid, cid)

    for entry in entries:
        urls = entry["urls"]
        best_url = None
        best_elapsed = None

        for url in urls:
            elapsed = _probe_url(url, headers)
            if elapsed is None:
                continue
            if best_elapsed is None or elapsed < best_elapsed:
                best_elapsed = elapsed
                best_url = url

        ordered = ([best_url] if best_url else []) + [url for url in urls if url != best_url]
        for url in ordered:
            target = out_dir / f"{bvid}-{entry.get('id') or 'audio'}.m4a"
            try:
                _stream_download(url, headers, target)
                print(
                    f"[helper] audio id={entry.get('id')} via {urlsplit(url).netloc} "
                    f"({target.stat().st_size} bytes)",
                    flush=True,
                )
                return str(target)
            except Exception as exc:
                print(f"[helper] mirror failed ({urlsplit(url).netloc}): {exc}", flush=True)

    raise RuntimeError("所有 B站音轨地址均下载失败")


def _download_audio_ytdlp(bvid: str, page: int, out_dir: Path) -> str:
    try:
        import yt_dlp
    except ImportError as exc:
        raise RuntimeError("缺少依赖 yt-dlp，请先执行 pip install -r requirements.txt") from exc

    url = f"https://www.bilibili.com/video/{bvid}"
    if page > 1:
        url += f"?p={page}"

    options = {
        "format": "bestaudio/best",
        "outtmpl": str(out_dir / "%(id)s.%(ext)s"),
        "noplaylist": True,
        "quiet": True,
        "no_warnings": True,
        "restrictfilenames": True,
        "retries": 3,
        "socket_timeout": 30,
    }

    if BILI_COOKIE_FILE:
        cookie_path = Path(BILI_COOKIE_FILE).expanduser()
        if cookie_path.exists():
            options["cookiefile"] = str(cookie_path)

    try:
        with yt_dlp.YoutubeDL(options) as ydl:
            info = ydl.extract_info(url, download=True)
            if info and "entries" in info:
                entries = list(info.get("entries") or [])
                if entries:
                    info = entries[0]

            downloads = info.get("requested_downloads") or []
            if downloads and downloads[0].get("filepath"):
                return downloads[0]["filepath"]
            return ydl.prepare_filename(info)
    except Exception as exc:
        raise RuntimeError(
            f"yt-dlp 下载音轨失败：{exc}。如遇登录/地区/清晰度限制，请配置 BILI_COOKIE_FILE 后重试。"
        ) from exc


def download_audio(bvid: str, cid: int, page: int, out_dir: Path) -> str:
    try:
        return _download_audio_direct(bvid, cid, out_dir)
    except Exception as direct_error:
        print(
            f"[helper] direct audio download failed: {direct_error}; falling back to yt-dlp",
            flush=True,
        )
        return _download_audio_ytdlp(bvid, page, out_dir)


def _transcribe_with(model, path: str, clip_timestamps: Optional[list[float]] = None) -> tuple[list[dict], str]:
    options = {
        "language": WHISPER_LANGUAGE or None,
        "vad_filter": not clip_timestamps,
        "beam_size": 5,
        "condition_on_previous_text": True,
    }
    if clip_timestamps:
        options["clip_timestamps"] = [float(clip_timestamps[0]), float(clip_timestamps[1])]

    segments_iter, info = model.transcribe(path, **options)
    language = getattr(info, "language", "") or configured_language()
    segments = []
    for segment in segments_iter:
        text = (segment.text or "").strip()
        if not text:
            continue
        segments.append(
            {
                "start": round(float(segment.start), 3),
                "end": round(float(segment.end), 3),
                "text": text,
            }
        )
    return segments, language


def transcribe_audio(
    path: str,
    clip_timestamps: Optional[list[float]] = None,
) -> tuple[list[dict], str]:
    global _model, _model_device, _cpu_fallback
    try:
        model = get_model()
        return _transcribe_with(model, path, clip_timestamps)
    except Exception as exc:
        if _model_device == "cuda" and not _cpu_fallback:
            print(f"[helper] CUDA transcription failed ({exc}); retrying on CPU", flush=True)
            _cpu_fallback = True
            _model = None
            _model_device = None
            try:
                model = get_model()
                return _transcribe_with(model, path, clip_timestamps)
            except Exception as retry_error:
                raise RuntimeError(f"转写失败：{retry_error}") from retry_error
        raise RuntimeError(f"转写失败：{exc}") from exc


@app.post("/transcribe")
def transcribe(req: TranscribeRequest, x_helper_token: str = Header(default="")) -> dict:
    require_token(x_helper_token)

    if not re.match(r"^BV[0-9A-Za-z]+$", req.bvid):
        raise HTTPException(status_code=400, detail="invalid bvid")

    clip = resolve_transcribe_range(req)
    range_payload = {"start": clip[0], "end": clip[1]} if clip else None

    cached = read_cache(req.cid)
    if cached:
        cached_segments = cached.get("segments", [])
        segments = slice_segments(cached_segments, clip[0], clip[1]) if clip else cached_segments
        result = {
            "ok": True,
            "cached": True,
            "language": cached.get("language", ""),
            "segments": segments,
        }
        if range_payload:
            result["range"] = range_payload
        return result

    try:
        with tempfile.TemporaryDirectory(prefix="bili-skip-") as tmp:
            audio_path = download_audio(req.bvid, req.cid, req.page, Path(tmp))
            segments, language = transcribe_audio(audio_path, list(clip) if clip else None)
    except Exception as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc

    if clip:
        return {
            "ok": True,
            "cached": False,
            "language": language,
            "segments": segments,
            "range": range_payload,
        }

    payload = {
        "cid": req.cid,
        "bvid": req.bvid,
        "page": req.page,
        "model": WHISPER_MODEL,
        "configuredLanguage": configured_language(),
        "language": language,
        "segments": segments,
        "createdAt": int(time.time()),
    }
    write_cache(req.cid, payload)

    return {
        "ok": True,
        "cached": False,
        "language": language,
        "segments": segments,
    }


if __name__ == "__main__":
    import uvicorn

    uvicorn.run("app:app", host="127.0.0.1", port=HELPER_PORT)
