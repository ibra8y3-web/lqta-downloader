"""yt-dlp engine: the only way to reach YouTube, Facebook, TikTok and Instagram from a server.

A plain HTTP fetch cannot do it (measured 5 Dec 2026: Facebook answers a server's browser User-Agent with 400 and
its fbcdn video URLs with 403 "Bad URL timestamp"; yt-dlp on the same server gets the same reel in 11 formats).
yt-dlp is imported lazily so the processor still starts, and still converts files with ffmpeg, when it is absent.
"""
from __future__ import annotations

import os
import re
import shutil
from typing import Optional

from .errors import JobError

# Formats a Telegram bot can actually deliver: one file, no separate audio track, no live stream.
MAX_FORMATS = 12


def _ydl(settings, outdir: Optional[str] = None):
    try:
        import yt_dlp  # noqa: F401
    except ImportError as e:  # pragma: no cover - depends on the image
        raise JobError("E_PROCESSING_FAILED", "yt-dlp is not installed in this image") from e
    import yt_dlp

    opts = {
        "quiet": True,
        "no_warnings": True,
        "noplaylist": True,
        "nocheckcertificate": False,
        "socket_timeout": 30,
        "retries": 3,
        "cachedir": False,
    }
    # yt-dlp wants a directory or a real file here, not a bare command name like "ffmpeg": give it the folder
    # ffmpeg really lives in, and leave the option out when it is not found (yt-dlp then searches PATH itself).
    ffmpeg_bin = shutil.which(settings.ffmpeg_path)
    if ffmpeg_bin:
        opts["ffmpeg_location"] = os.path.dirname(os.path.realpath(ffmpeg_bin))
    if outdir:
        opts.update({
            "outtmpl": os.path.join(outdir, "%(title).80s-%(id)s.%(ext)s"),
            # best video + best audio merged by ffmpeg, and never above what a bot can upload
            "format": f"bv*[filesize<{settings.max_bytes}]+ba/b[filesize<{settings.max_bytes}]/b",
            "merge_output_format": "mp4",
            "postprocessors": [{"key": "FFmpegVideoRemuxer", "preferedformat": "mp4"}],
        })
    return yt_dlp.YoutubeDL(opts)


def _size(f: dict) -> Optional[int]:
    if f.get("filesize"):
        return int(f["filesize"])
    if f.get("filesize_approx"):
        return int(f["filesize_approx"])
    return None


def _pick(info: dict, max_bytes: int) -> dict:
    """The single best downloadable URL: a progressive mp4 first, otherwise the best video track."""
    formats = [f for f in (info.get("formats") or []) if f.get("url") and f.get("protocol") not in {"m3u8_native", "m3u8"}]
    progressive = [f for f in formats if f.get("ext") == "mp4" and f.get("acodec") not in (None, "none") and f.get("vcodec") not in (None, "none")]
    under = [f for f in progressive if (_size(f) or 0) <= max_bytes]
    best = max(under or progressive, key=lambda f: (f.get("height") or 0, _size(f) or 0), default=None)
    if best is None:
        video = [f for f in formats if f.get("vcodec") not in (None, "none")]
        best = max(video, key=lambda f: (f.get("height") or 0, _size(f) or 0), default=None)
    if best is None and formats:
        best = formats[-1]
    if best is None:
        raise JobError("E_NOT_DOWNLOADABLE", "yt-dlp found no downloadable format")
    return best


def _title(info: dict, ext: str) -> str:
    name = re.sub(r"[\x00-\x1f\x7f]", "", str(info.get("title") or info.get("id") or "video")).strip() or "video"
    name = re.sub(r'[\\/:*?"<>|]', "_", name)[:100]
    return name if name.lower().endswith("." + ext) else f"{name}.{ext}"


def engine_status() -> dict:
    """What /health reports: whether the engine is installed and which version answers."""
    try:
        import yt_dlp
        return {"ok": True, "version": getattr(yt_dlp.version, "__version__", "unknown")}
    except ImportError:
        return {"ok": False, "detail": "yt-dlp is not installed in this image"}


def probe(url: str, settings) -> dict:
    """Everything the Worker needs to show a preview: one direct URL, its size, and the formats on offer."""
    with _ydl(settings) as ydl:
        try:
            info = ydl.extract_info(url, download=False)
        except Exception as e:  # yt-dlp raises its own DownloadError
            raise JobError("E_NOT_DOWNLOADABLE", f"yt-dlp: {str(e)[:200]}") from e
    if not info:
        raise JobError("E_NOT_DOWNLOADABLE", "yt-dlp returned nothing")
    if info.get("_type") == "playlist":
        entries = [e for e in (info.get("entries") or []) if e]
        if not entries:
            raise JobError("E_NOT_DOWNLOADABLE", "empty playlist")
        info = entries[0]
    best = _pick(info, settings.max_bytes)
    ext = str(best.get("ext") or info.get("ext") or "mp4").lower()
    formats = []
    for f in (info.get("formats") or [])[:MAX_FORMATS]:
        if not f.get("url"):
            continue
        kind = "audio" if f.get("vcodec") in (None, "none") else "video"
        label = f"{f.get('height')}p" if f.get("height") else (f.get("format_note") or f.get("format_id") or kind)
        formats.append({"id": str(f.get("format_id") or ""), "ext": str(f.get("ext") or ext), "kind": kind,
                        "size": _size(f), "label": str(label)})
    return {
        "url": best["url"],
        "title": _title(info, ext),
        "ext": ext,
        "size": _size(best),
        "mime": f"video/{ext}" if ext in {"mp4", "webm", "mkv"} else (f"audio/{ext}" if ext in {"mp3", "m4a", "aac", "ogg"} else None),
        "category": "videos" if ext in {"mp4", "webm", "mkv", "mov"} else ("music" if ext in {"mp3", "m4a", "aac", "ogg"} else None),
        "duration": info.get("duration"),
        "formats": formats,
    }


def download(url: str, settings, outdir: str) -> str:
    """Download (merging with ffmpeg when needed) and return the path of the finished file."""
    os.makedirs(outdir, exist_ok=True)
    with _ydl(settings, outdir) as ydl:
        try:
            info = ydl.extract_info(url, download=True)
        except Exception as e:
            raise JobError("E_NOT_DOWNLOADABLE", f"yt-dlp: {str(e)[:200]}") from e
    path = None
    if info:
        path = info.get("requested_downloads", [{}])[0].get("filepath") if info.get("requested_downloads") else None
    if not path or not os.path.exists(path):
        files = [os.path.join(outdir, f) for f in os.listdir(outdir)]
        files = [f for f in files if os.path.getsize(f) > 0]
        path = max(files, key=os.path.getsize, default=None)
    if not path:
        raise JobError("E_NOT_DOWNLOADABLE", "yt-dlp produced no file")
    if os.path.getsize(path) > settings.max_bytes:
        os.remove(path)
        raise JobError("E_TOO_LARGE", "file is over the bot limit")
    return path
