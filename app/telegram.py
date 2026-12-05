from __future__ import annotations

import os
from typing import Optional

import aiohttp

from .errors import JobError


def _file_from(msg: dict) -> Optional[dict]:
    for kind in ("document", "video", "audio", "animation", "voice", "video_note"):
        o = msg.get(kind)
        if o:
            return {"kind": kind, "file_id": o["file_id"], "file_unique_id": o["file_unique_id"], "file_name": o.get("file_name"),
                    "mime_type": o.get("mime_type"), "file_size": o.get("file_size"), "duration": o.get("duration"),
                    "width": o.get("width"), "height": o.get("height")}
    return None


async def send_file(session: aiohttp.ClientSession, base: str, token: str, chat_id: int, path: str, filename: str,
                    category: str, caption: str, *, duration=None, width=None, height=None, thumb: Optional[str] = None,
                    limit: int = 50 * 1024 * 1024) -> dict:
    """Upload from disk with multipart. Checks Telegram's 50 MB bot limit before any bytes leave."""
    size = os.path.getsize(path)
    if size > limit:
        raise JobError("E_TOO_LARGE", f"{size} > {limit}")
    plan = [("sendVideo", "video"), ("sendDocument", "document")] if category == "videos" else \
           [("sendAudio", "audio"), ("sendDocument", "document")] if category == "music" else [("sendDocument", "document")]
    last: Optional[JobError] = None
    for method, field in plan:
        with open(path, "rb") as f, (open(thumb, "rb") if thumb and method == "sendVideo" else _Null()) as tf:
            fd = aiohttp.FormData()
            fd.add_field("chat_id", str(chat_id))
            fd.add_field("caption", caption[:1024])
            if method == "sendVideo":
                fd.add_field("supports_streaming", "true")
                for k, v in (("duration", duration), ("width", width), ("height", height)):
                    if v: fd.add_field(k, str(int(v)))
                if thumb:
                    fd.add_field("thumbnail", tf, filename="thumb.jpg", content_type="image/jpeg")
            if method == "sendAudio" and duration:
                fd.add_field("duration", str(int(duration)))
            fd.add_field(field, f, filename=filename, content_type="application/octet-stream")
            try:
                async with session.post(f"{base}/bot{token}/{method}", data=fd, timeout=aiohttp.ClientTimeout(total=900)) as r:
                    status = r.status
                    try:
                        body = await r.json(content_type=None)
                    except ValueError:
                        raise JobError("E_TELEGRAM_UNAVAILABLE", f"non-JSON answer HTTP {status}", True)
            except (aiohttp.ClientError, OSError) as e:
                raise JobError("E_TELEGRAM_UNAVAILABLE", type(e).__name__, True)
        if body.get("ok"):
            info = _file_from(body["result"])
            if not info:
                raise JobError("E_TELEGRAM_REJECTED", "no file in answer")
            return info
        desc = str(body.get("description", ""))
        last = JobError("E_TELEGRAM_UNAVAILABLE" if status >= 500 or status == 429 else "E_TELEGRAM_REJECTED", desc.replace(token, "***")[:200],
                        transient=status >= 500 or status == 429)
        if status != 400:
            raise last
    raise last  # type: ignore[misc]


class _Null:
    def __enter__(self): return None
    def __exit__(self, *a): return False
