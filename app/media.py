"""ffprobe / ffmpeg wrappers. Arguments are passed as lists, never through a shell."""
from __future__ import annotations

import asyncio
import json
import os
import subprocess
from typing import Optional

from .errors import JobError

# magic numbers so the file type is not taken from the extension alone
def sniff(path: str) -> Optional[str]:
    with open(path, "rb") as f:
        b = f.read(512)
    if b[:4] == b"%PDF": return "pdf"
    if b[:4] in (b"PK\x03\x04", b"PK\x05\x06"): return "zip"
    if b[:6] == b"Rar!\x1a\x07": return "rar"
    if b[:4] == b"7z\xbc\xaf": return "7z"
    if b[:8] == b"\x89PNG\r\n\x1a\n": return "png"
    if b[:3] == b"\xff\xd8\xff": return "jpeg"
    if b[:4] == b"GIF8": return "gif"
    if b[:4] == b"RIFF" and b[8:12] == b"WEBP": return "webp"
    if b[:4] == b"RIFF" and b[8:12] == b"WAVE": return "wav"
    if b[4:8] == b"ftyp": return "mp4"
    if b[:4] == b"\x1aE\xdf\xa3": return "matroska"
    if b[:3] == b"ID3" or (b[:2] and b[0] == 0xFF and (b[1] & 0xE0) == 0xE0): return "mp3"
    if b[:4] == b"fLaC": return "flac"
    if b[:4] == b"OggS": return "ogg"
    if b[:2] == b"MZ": return "exe"
    head = b[:256].lstrip().lower()
    if head.startswith((b"<!doctype html", b"<html", b"<head", b"<body")): return "html"
    return None

EXPECT = {"pdf": {"pdf"}, "zip": {"zip"}, "apk": {"zip"}, "epub": {"zip"}, "rar": {"rar"}, "7z": {"7z"}, "png": {"png"},
          "jpg": {"jpeg"}, "jpeg": {"jpeg"}, "gif": {"gif"}, "webp": {"webp"}, "mp4": {"mp4"}, "m4a": {"mp4"}, "mov": {"mp4"},
          "mkv": {"matroska"}, "webm": {"matroska"}, "mp3": {"mp3"}, "wav": {"wav"}, "flac": {"flac"}, "ogg": {"ogg"}, "exe": {"exe"}}


def check_content(path: str, filename: str) -> None:
    ext = filename.rsplit(".", 1)[-1].lower() if "." in filename else ""
    magic = sniff(path)
    if magic == "html" and ext not in ("html", "htm", "txt", "svg", "csv"):
        raise JobError("E_FILE_MISMATCH", "html content")
    exp = EXPECT.get(ext)
    if exp and (magic is None or magic not in exp):
        raise JobError("E_FILE_MISMATCH", f"{ext} vs {magic}")


async def _run(args: list, timeout: int):
    try:
        proc = await asyncio.create_subprocess_exec(*args, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
    except FileNotFoundError:
        raise JobError("E_PROCESSING_FAILED", "ffmpeg is not installed")
    try:
        out, err = await asyncio.wait_for(proc.communicate(), timeout)
    except asyncio.TimeoutError:
        proc.kill()
        await proc.wait()
        raise JobError("E_PROCESSING_FAILED", "ffmpeg timed out")
    return proc.returncode, out, err


def _parse_probe(data: dict) -> dict:
    v = next((s for s in data.get("streams", []) if s.get("codec_type") == "video"), None)
    a = next((s for s in data.get("streams", []) if s.get("codec_type") == "audio"), None)
    dur = data.get("format", {}).get("duration")
    return {"duration": float(dur) if dur else None, "width": v.get("width") if v else None, "height": v.get("height") if v else None,
            "has_video": v is not None, "has_audio": a is not None,
            "video_codec": (v or {}).get("codec_name"), "audio_codec": (a or {}).get("codec_name")}


async def probe(ffprobe: str, path: str, timeout: int = 60) -> dict:
    """Returns {duration,width,height,has_video,has_audio,video_codec,audio_codec}. Empty dict if not media."""
    rc, out, _ = await _run([ffprobe, "-v", "error", "-print_format", "json", "-show_format", "-show_streams", path], timeout)
    if rc != 0:
        return {}
    try:
        return _parse_probe(json.loads(out))
    except ValueError:
        return {}


def probe_sync(ffprobe: str, path: str, timeout: int = 60) -> dict:
    """Same answer, blocking: the yt-dlp path already runs in a worker thread."""
    try:
        out = subprocess.run([ffprobe, "-v", "error", "-print_format", "json", "-show_format", "-show_streams", path],
                             capture_output=True, timeout=timeout)
    except (FileNotFoundError, subprocess.TimeoutExpired):
        return {}
    if out.returncode != 0:
        return {}
    try:
        return _parse_probe(json.loads(out.stdout))
    except ValueError:
        return {}


def to_h264_sync(ffmpeg: str, src: str, dst: str, timeout: int, duration: Optional[float] = None,
                 max_bytes: Optional[int] = None) -> None:
    """Re-encode to h264 + aac, which every Android phone and Telegram preview can play.

    When a size budget is given, the video bitrate is derived from it so the result fits, instead of hoping CRF lands
    under the limit.
    """
    args = [ffmpeg, "-y", "-v", "error", "-i", src, "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p",
            "-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart"]
    if duration and max_bytes and duration > 0:
        total_kbps = (max_bytes * 8) / duration / 1000 * 0.92     # leave headroom for the container
        video_kbps = max(300, min(5000, int(total_kbps - 128)))
        args += ["-b:v", f"{video_kbps}k", "-maxrate", f"{int(video_kbps * 1.2)}k", "-bufsize", f"{int(video_kbps * 2)}k"]
    else:
        args += ["-crf", "23"]
    args.append(dst)
    try:
        out = subprocess.run(args, capture_output=True, timeout=timeout)
    except FileNotFoundError:
        raise JobError("E_PROCESSING_FAILED", "ffmpeg is not installed")
    except subprocess.TimeoutExpired:
        raise JobError("E_PROCESSING_FAILED", "ffmpeg timed out")
    if out.returncode != 0 or not os.path.exists(dst):
        raise JobError("E_PROCESSING_FAILED", out.stderr.decode(errors="replace")[-300:])


async def extract_audio(ffmpeg: str, src: str, dst: str, timeout: int):
    rc, _, err = await _run([ffmpeg, "-y", "-v", "error", "-i", src, "-vn", "-c:a", "libmp3lame", "-q:a", "2", dst], timeout)
    if rc != 0 or not os.path.exists(dst):
        raise JobError("E_PROCESSING_FAILED", err.decode(errors="replace")[-300:])


async def to_mp4(ffmpeg: str, src: str, dst: str, timeout: int):
    rc, _, err = await _run([ffmpeg, "-y", "-v", "error", "-i", src, "-c:v", "libx264", "-preset", "veryfast", "-crf", "26", "-pix_fmt", "yuv420p",
                             "-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart", dst], timeout)
    if rc != 0 or not os.path.exists(dst):
        raise JobError("E_PROCESSING_FAILED", err.decode(errors="replace")[-300:])


async def thumbnail(ffmpeg: str, src: str, dst: str, timeout: int = 60) -> bool:
    rc, _, _ = await _run([ffmpeg, "-y", "-v", "error", "-ss", "1", "-i", src, "-frames:v", "1", "-vf", "scale=320:-2", dst], timeout)
    if rc != 0 or not os.path.exists(dst):  # clip shorter than 1s
        rc, _, _ = await _run([ffmpeg, "-y", "-v", "error", "-i", src, "-frames:v", "1", "-vf", "scale=320:-2", dst], timeout)
    return rc == 0 and os.path.exists(dst)
