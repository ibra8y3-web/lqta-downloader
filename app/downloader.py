from __future__ import annotations

import asyncio
import hashlib
import os
import shutil
import time
from typing import Awaitable, Callable, Optional
from urllib.parse import urljoin

import aiohttp

from .errors import Cancelled, JobError
from .security import validate_url

ProgressCb = Callable[[int, Optional[int], float], Awaitable[None]]


def _http_error(status: int) -> JobError:
    if status in (404, 410):
        return JobError("E_LINK_EXPIRED", f"HTTP {status}")
    if status in (401, 403, 451):
        return JobError("E_NOT_DOWNLOADABLE", f"HTTP {status}")
    return JobError("E_SOURCE_HTTP_ERROR", f"HTTP {status}", transient=status == 429 or status >= 500)


async def download(session: aiohttp.ClientSession, url: str, dest: str, *, max_bytes: int, allow_private: bool,
                   progress: ProgressCb, interval: float = 3.0, max_redirects: int = 5):
    """Stream to disk with a hard byte cap. Returns (final_url, content_type, size, sha256)."""
    current = validate_url(url, allow_private)
    for _ in range(max_redirects + 1):
        try:
            resp = await session.get(current, allow_redirects=False)
        except JobError:
            raise
        except asyncio.TimeoutError:
            raise JobError("E_TIMEOUT", "connect timeout", True)
        except (aiohttp.ClientError, OSError) as e:
            raise JobError("E_SOURCE_UNREACHABLE", str(e)[:200], True)
        if resp.status in (301, 302, 303, 307, 308):
            loc = resp.headers.get("location")
            resp.release()
            if not loc:
                raise JobError("E_SOURCE_HTTP_ERROR", "redirect without location")
            current = validate_url(urljoin(current, loc), allow_private)
            continue
        break
    else:
        raise JobError("E_SOURCE_HTTP_ERROR", "too many redirects")
    async with resp:
        if resp.status != 200:
            raise _http_error(resp.status)
        ctype = (resp.headers.get("content-type") or "").split(";")[0].strip().lower()
        if ctype in ("text/html", "application/xhtml+xml"):
            raise JobError("E_NOT_DOWNLOADABLE", "html page")
        total = resp.content_length
        if total is not None and total > max_bytes:
            raise JobError("E_TOO_LARGE", f"size {total} > {max_bytes}")
        free = shutil.disk_usage(os.path.dirname(dest)).free
        if total is not None and total + 64 * 1024 * 1024 > free:
            raise JobError("E_INTERNAL", "not enough disk space", True)
        h = hashlib.sha256()
        got = 0
        start = last = time.monotonic()
        try:
            with open(dest, "wb") as f:
                async for chunk in resp.content.iter_chunked(256 * 1024):
                    got += len(chunk)
                    if got > max_bytes:
                        raise JobError("E_TOO_LARGE", f"size > {max_bytes}")
                    f.write(chunk)
                    h.update(chunk)
                    now = time.monotonic()
                    if now - last >= interval:
                        last = now
                        await progress(got, total, got / max(now - start, 0.001))
        except asyncio.TimeoutError:
            raise JobError("E_TIMEOUT", "stalled", True)
        except aiohttp.ClientError as e:
            raise JobError("E_SOURCE_UNREACHABLE", str(e)[:200], True)
    if got == 0:
        raise JobError("E_FILE_EMPTY")
    if total is not None and got != total:
        raise JobError("E_SOURCE_UNREACHABLE", "connection closed early", True)
    await progress(got, total or got, got / max(time.monotonic() - start, 0.001))
    return current, ctype, got, h.hexdigest()
