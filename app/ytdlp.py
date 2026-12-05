"""yt-dlp engine: the only way to reach YouTube, Facebook, TikTok and Instagram from a server.

A plain HTTP fetch cannot do it (measured 5 Dec 2026: Facebook answers a server's browser User-Agent with 400 and
its fbcdn video URLs with 403 "Bad URL timestamp"; yt-dlp on the same server gets the same reel in 11 formats).
yt-dlp is imported lazily so the processor still starts, and still converts files with ffmpeg, when it is absent.
"""
from __future__ import annotations

import logging
import os
import re
import shutil
from typing import Optional

from .errors import JobError

log = logging.getLogger(__name__)

# Formats a Telegram bot can actually deliver: one file, no separate audio track, no live stream.
MAX_FORMATS = 12

# h264 (avc1) + aac (mp4a) first: AV1 and Opus play on new phones only, and an old Android or the Telegram player
# chokes on them. The order matters more than the codecs: a file that already carries both streams in one mp4 needs no
# ffmpeg pass at all, and every re-encode risks the 512MB free instance (see to_h264_sync). So: progressive mp4 that
# fits the 50MB bot limit, then a sized DASH pair that fits, then progressive files whose size the site does not
# report (Facebook's sd/hd answer "unknown" for codecs and filesize, and those are the 18MB h264 reels), then any
# sized mp4 pair, and only then whatever the site offers. The preview uses this same selector, so the size it shows is
# the size that arrives.
FORMAT_SELECTOR = "/".join((
    "b[ext=mp4][vcodec^=avc1][acodec^=mp4a][filesize<45M]",
    "b[ext=mp4][acodec!=none][vcodec!=none][filesize<45M]",
    "bv*[vcodec^=avc1][filesize<45M]+ba*[acodec^=mp4a]",
    "b[ext=mp4][vcodec^=avc1][acodec^=mp4a]",
    "b[ext=mp4][acodec!=none][vcodec!=none]",
    "bv*[ext=mp4][filesize<45M]+ba[ext=m4a]",
    "b",
))

# A re-encode is the one step the free 512MB instance cannot survive for long videos: x264 on ten minutes of video
# goes over the limit and Render kills the service mid-request. Refuse it up front with a code the bot can explain.
REENCODE_MAX_SECONDS = 600
PLAYABLE_VIDEO = {"h264"}
PLAYABLE_AUDIO = {"aac"}


def _options(settings, outdir: Optional[str] = None) -> dict:
    """yt-dlp options. Kept free of imports so it can be tested without yt-dlp installed."""
    opts = {
        "quiet": True,
        "no_warnings": True,
        "noplaylist": True,
        "nocheckcertificate": False,
        "socket_timeout": 30,
        "retries": 3,
        "cachedir": False,
    }
    # yt-dlp wants a DIRECTORY here, not a command name: "ffmpeg" is treated as a path that does not exist and the
    # merge step then fails with "ffmpeg is not installed" even though it is on PATH. Resolve it first.
    cookies = getattr(settings, "ytdlp_cookies_file", "") or ""
    if cookies and os.path.isfile(cookies):
        # YouTube asks a datacenter IP to "confirm you are not a bot"; a cookies file from a signed-in account is the
        # only thing that answers it. It is optional: without it the engine reports the real reason instead of failing
        # silently.
        opts["cookiefile"] = cookies
    ffmpeg = shutil.which(settings.ffmpeg_path) or (settings.ffmpeg_path if os.path.isfile(settings.ffmpeg_path) else None)
    if ffmpeg:
        opts["ffmpeg_location"] = os.path.dirname(os.path.abspath(ffmpeg))
    if outdir:
        opts.update({
            "outtmpl": os.path.join(outdir, "%(title).80s-%(id)s.%(ext)s"),
            "format": FORMAT_SELECTOR,
            "merge_output_format": "mp4",
            "postprocessors": [{"key": "FFmpegVideoRemuxer", "preferedformat": "mp4"}],
        })
    return opts


# YouTube answers a datacenter IP with "Sign in to confirm you're not a bot". Different player clients are blocked at
# different rates, so the engine asks each in turn and takes the first answer (measured 5 Dec 2026: all of them were
# blocked from a datacenter IP without cookies, but the order costs nothing and is the difference when one is open).
PLAYER_CLIENTS = ("", "tv_embedded", "android_vr", "ios", "mweb")


def _ydl(settings, outdir: Optional[str] = None, selector: Optional[str] = None, progress=None, player_client: str = ""):
    try:
        import yt_dlp
    except ImportError as e:  # pragma: no cover - depends on the image
        raise JobError("E_PROCESSING_FAILED", "yt-dlp is not installed in this image") from e
    opts = _options(settings, outdir)
    if selector:
        opts["format"] = selector
    if player_client:
        opts["extractor_args"] = {"youtube": {"player_client": [player_client]}}
    if progress:
        opts["progress_hooks"] = [lambda d: progress(
            int(d.get("downloaded_bytes") or 0),
            d.get("total_bytes") or d.get("total_bytes_estimate"),
            float(d.get("speed") or 0.0),
        )]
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
    avc = [f for f in progressive if str(f.get("vcodec") or "").startswith("avc1") and str(f.get("acodec") or "").startswith("mp4a")]
    under = [f for f in (avc or progressive) if (_size(f) or 0) <= max_bytes]
    best = max(under or avc or progressive, key=lambda f: (f.get("height") or 0, _size(f) or 0), default=None)
    if best is None:
        video = [f for f in formats if f.get("vcodec") not in (None, "none")]
        best = max(video, key=lambda f: (f.get("height") or 0, _size(f) or 0), default=None)
    if best is None and formats:
        best = formats[-1]
    if best is None:
        raise JobError("E_NOT_DOWNLOADABLE", "yt-dlp found no downloadable format")
    return best


# "4.9M views", "86K reactions", "1,2 ألف مشاهدة" ... these belong to the page, not to the file name.
_COUNTER = re.compile(
    r"\d+(?:[.,]\d+)?\s*[KMB]?\s*(?:views?|reactions?|likes?|comments?|shares?|plays?|watch(?:es|ed)?|مشاهدات?|مشاهدة|تفاعلات?|تفاعل|إعجابات?|تعليقات?)",
    re.I,
)
_SEP = r"[|•·｜│]"   # ｜ is the fullwidth bar Facebook puts between the counters and the caption
_SITE_SUFFIX = re.compile(r"\s*" + _SEP + r"?\s*[\-–—]?\s*(?:facebook|instagram|tiktok|youtube|twitter|x|reels?)\s*$", re.I)
_HASHTAGS = re.compile(r"#(?=[\w\u0600-\u06ff])", re.U)   # keep the word, drop the hash


def clean_title(raw: str) -> str:
    """Turn a page title into a file name: drop view/reaction counters, site suffixes and hashtag runs."""
    s = re.sub(r"[\x00-\x1f\x7f]", "", str(raw or "")).strip()
    s = _COUNTER.sub(" ", s)
    s = _HASHTAGS.sub("", s)
    s = _SITE_SUFFIX.sub("", s)
    s = re.sub(r"(?:\s*" + _SEP + r"\s*){2,}", " · ", s)   # separators left behind by the removed parts
    s = re.sub(_SEP + r"+", " ", s)
    s = re.sub(r"\s{2,}", " ", s).strip(" -–—_.·|•｜│\t")
    return s[:100]


def _title(info: dict, ext: str) -> str:
    cleaned = clean_title(str(info.get("title") or ""))
    if not cleaned:  # a title that was only counters ("4.9M views · 86K reactions")
        cleaned = clean_title(str(info.get("id") or "")) or "video"
    name = re.sub(r'[\\/:*?"<>|]', "_", cleaned).strip() or "video"
    return name if name.lower().endswith("." + ext) else f"{name}.{ext}"


def engine_status() -> dict:
    """What /health reports: whether the engine is installed and which version answers."""
    try:
        import yt_dlp
        return {"ok": True, "version": getattr(yt_dlp.version, "__version__", "unknown")}
    except ImportError:
        return {"ok": False, "detail": "yt-dlp is not installed in this image"}


def probe(url: str, settings) -> dict:
    """Everything the Worker needs to show a preview: one direct URL, its size, and the formats on offer.

    The format is chosen with the same selector the download uses, so the size on the preview is the size that will
    actually arrive (a merged avc1 + mp4a file), not the biggest track the page happens to advertise.
    """
    info = None
    last: Optional[Exception] = None
    for client in PLAYER_CLIENTS:
        with _ydl(settings, selector=FORMAT_SELECTOR, player_client=client) as ydl:
            try:
                info = ydl.extract_info(url, download=False)
                break
            except Exception as e:  # yt-dlp raises its own DownloadError
                last = e
                continue
    if info is None:
        raise JobError("E_ENGINE_FAILED", f"yt-dlp: {str(last)[:200]}") from last
    if not info:
        raise JobError("E_NOT_DOWNLOADABLE", "yt-dlp returned nothing")
    if info.get("_type") == "playlist":
        entries = [e for e in (info.get("entries") or []) if e]
        if not entries:
            raise JobError("E_NOT_DOWNLOADABLE", "empty playlist")
        info = entries[0]
    selected = [f for f in (info.get("requested_formats") or []) if f.get("url")]
    if selected:  # the selector already decided: video track + audio track, merged to mp4
        best = dict(selected[0])
        total = sum(_size(f) or 0 for f in selected)
        if total:
            best["filesize"] = total
        ext = "mp4"
    else:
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


def _locate(info: Optional[dict], outdir: str) -> Optional[str]:
    path = None
    if info and info.get("requested_downloads"):
        path = info["requested_downloads"][0].get("filepath")
    if not path or not os.path.exists(path):
        files = [os.path.join(outdir, f) for f in os.listdir(outdir) if os.path.isfile(os.path.join(outdir, f))]
        files = [f for f in files if os.path.getsize(f) > 0]
        path = max(files, key=os.path.getsize, default=None)
    return path


def _ensure_playable(path: str, info: Optional[dict], settings) -> str:
    """Guarantee h264 + aac: an AV1/Opus mp4 plays on new phones only, and the user's phone is not new."""
    from . import media

    probed = media.probe_sync(settings.ffprobe_path, path)
    if not probed or not probed.get("has_video"):
        return path
    video_ok = probed.get("video_codec") in PLAYABLE_VIDEO
    audio_ok = (not probed.get("has_audio")) or probed.get("audio_codec") in PLAYABLE_AUDIO
    too_big = os.path.getsize(path) > settings.max_bytes
    if video_ok and audio_ok and not too_big:
        log.info("ytdlp: no re-encode needed (%s/%s, %.1f MB)",
                 probed.get("video_codec"), probed.get("audio_codec"), os.path.getsize(path) / 1e6)
        return path
    duration = probed.get("duration") or (info or {}).get("duration")
    if duration and duration > REENCODE_MAX_SECONDS:
        raise JobError("E_TOO_LARGE_FOR_FREE_PLAN",
                       "الفيديو أطول من 10 دقائق ومحتاج ترميز، والخطة المجانية مش هتستحمل الترميز ده")
    log.info("ytdlp: re-encoding %s -> h264/aac (%s/%s, %.1f MB, %ss)",
             os.path.basename(path), probed.get("video_codec"), probed.get("audio_codec"),
             os.path.getsize(path) / 1e6, duration)
    dst = os.path.join(os.path.dirname(path), os.path.splitext(os.path.basename(path))[0] + "-h264.mp4")
    media.to_h264_sync(settings.ffmpeg_path, path, dst, settings.ffmpeg_timeout, duration=duration, max_bytes=settings.max_bytes)
    try:
        os.remove(path)
    except OSError:
        pass
    return dst


def _clean_path(path: str, info: Optional[dict], ext: str) -> str:
    """Rename to the cleaned title: yt-dlp's own outtmpl keeps the raw page title with its view counters."""
    title = clean_title(str((info or {}).get("title") or "")) or str((info or {}).get("id") or "video")
    name = re.sub(r'[\\/:*?"<>|｜│]', "_", title).strip(" -–—_.·") or "video"
    if name.lower().endswith("." + ext):
        name = name[: -(len(ext) + 1)]
    target = os.path.join(os.path.dirname(path), f"{name[:100]}.{ext}")
    if target == path:
        return path
    try:
        os.replace(path, target)
        return target
    except OSError:
        return path


def download(url: str, settings, outdir: str, progress=None) -> str:
    """Download (merging with ffmpeg when needed), guarantee h264+aac, and return the finished file's path."""
    os.makedirs(outdir, exist_ok=True)
    info = None
    last: Optional[Exception] = None
    for selector in (FORMAT_SELECTOR, "b"):
        try:
            with _ydl(settings, outdir, selector, progress) as ydl:
                info = ydl.extract_info(url, download=True)
            last = None
            break
        except Exception as e:
            last = e
            if "Requested format is not available" in str(e):
                continue   # the h264 chain matched nothing: take whatever the site offers, then re-encode below
            raise JobError("E_ENGINE_FAILED", f"yt-dlp: {str(e)[:200]}") from e
    if last is not None:
        raise JobError("E_ENGINE_FAILED", f"yt-dlp: {str(last)[:200]}") from last
    path = _locate(info, outdir)
    if not path:
        raise JobError("E_NOT_DOWNLOADABLE", "yt-dlp produced no file")
    path = _ensure_playable(path, info, settings)
    ext = os.path.splitext(path)[1].lstrip(".").lower() or "mp4"
    path = _clean_path(path, info, ext)
    if os.path.getsize(path) > settings.max_bytes:
        raise JobError("E_TOO_LARGE", "file is over the bot limit")
    return path

