from __future__ import annotations

import asyncio
import hashlib
import hmac
import json
import logging
import os
import re
import shutil
import tempfile
import time
from typing import Optional

import aiohttp
from aiohttp import web

from . import media, ytdlp
from .config import Settings
from .downloader import download
from .errors import Cancelled, JobError
from .security import make_session
from .telegram import send_file

log = logging.getLogger("lqta.processor")
JOB_ID_RE = re.compile(r"^[A-Za-z0-9-]{8,64}$")
OPERATIONS = {"none", "extract_audio", "to_mp4"}
CATEGORY_BY_EXT = {"mp4": "videos", "mkv": "videos", "webm": "videos", "mov": "videos", "avi": "videos", "mp3": "music", "m4a": "music",
                   "wav": "music", "flac": "music", "ogg": "music", "aac": "music"}


def redact(text: str, secrets) -> str:
    for s in secrets:
        if s:
            text = text.replace(s, "***")
    return re.sub(r"\b\d{6,}:[A-Za-z0-9_-]{30,}\b", "***", text)


def safe_name(name: str) -> str:
    n = re.sub(r"[\x00-\x1f\x7f]", "", name or "")
    n = re.sub(r'[\\/:*?"<>|]', "_", n).lstrip(".").strip() or "file"
    return n[:120]


def sign(key: str, ts: str, body: bytes) -> str:
    return hmac.new(key.encode(), ts.encode() + b"." + body, hashlib.sha256).hexdigest()


class Processor:
    def __init__(self, settings: Settings):
        self.s = settings
        self.sem = asyncio.Semaphore(settings.concurrency)
        self.running: dict = {}
        self.finished: dict = {}  # job_id -> (expiry, done payload)
        self.session: Optional[aiohttp.ClientSession] = None  # downloads (SSRF-guarded)
        self.api: Optional[aiohttp.ClientSession] = None  # trusted endpoints: Telegram and the callback

    # ------------------------------------------------------------ callbacks
    async def callback(self, url: str, payload: dict, retries: int = 1) -> Optional[dict]:
        body = json.dumps(payload).encode()
        for attempt in range(retries):
            ts = str(int(time.time() * 1000))
            try:
                async with self.api.post(url, data=body, headers={"content-type": "application/json", "x-lqta-timestamp": ts,
                                                                   "x-lqta-signature": sign(self.s.processor_key, ts, body)},
                                         timeout=aiohttp.ClientTimeout(total=30)) as r:
                    if r.status < 300:
                        try:
                            return await r.json(content_type=None)
                        except Exception:
                            return {}
                    if r.status < 500 and r.status != 429:
                        log.warning("callback rejected: HTTP %s", r.status)
                        return None
            except (aiohttp.ClientError, asyncio.TimeoutError, OSError) as e:
                log.warning("callback failed: %s", type(e).__name__)
            await asyncio.sleep(min(2 ** attempt, 20))
        return None

    # ------------------------------------------------------------ pipeline
    async def run(self, job: dict):
        jid, cb = job["job_id"], job["callback_url"]
        tmp = os.path.join(self.s.temp_dir, jid)
        os.makedirs(tmp, exist_ok=True)
        stage = {"name": "downloading", "got": 0, "total": None, "speed": 0.0}
        cancelled = asyncio.Event()

        async def report(name=None):
            if name:
                stage["name"] = name
            r = await self.callback(cb, {"type": "progress", "job_id": jid, "stage": stage["name"], "downloaded": stage["got"],
                                         "total": stage["total"], "speed": stage["speed"]})
            if r and r.get("cancel"):
                cancelled.set()
                raise Cancelled()

        async def heartbeat():
            while True:
                await asyncio.sleep(15)
                try:
                    await report()
                except Cancelled:
                    return

        async def on_progress(got, total, speed):
            stage.update(got=got, total=total, speed=speed)
            await report()

        hb = None
        try:
            async with self.sem:
                src = os.path.join(tmp, "source")
                if job.get("engine"):
                    # yt-dlp owns these hosts: a plain HTTP fetch of the media URL only works from the machine that
                    # asked for it, so the engine downloads here and the Worker never touches the URL itself.
                    loop = asyncio.get_running_loop()

                    def hook(got, total, speed):
                        asyncio.run_coroutine_threadsafe(on_progress(got, total, speed), loop)

                    src = await asyncio.to_thread(ytdlp.download, job["url"], self.s, tmp, hook)
                    final_url, ctype, sha = job["url"], None, None
                else:
                    final_url, ctype, size, sha = await download(self.session, job["url"], src, max_bytes=job["max_bytes"],
                                                                 allow_private=self.s.allow_private_networks, progress=on_progress)
                filename = safe_name(job.get("filename") or os.path.basename(final_url.split("?")[0]) or "file")
                if job.get("engine"):
                    # the engine may have re-encoded the file (webm/vp9 -> h264 mp4); the name must follow the real
                    # container or the content check below rejects a perfectly good download
                    real_ext = os.path.splitext(src)[1].lower()
                    if real_ext and not filename.lower().endswith(real_ext):
                        filename = (filename.rsplit(".", 1)[0] if "." in filename else filename) + real_ext
                media.check_content(src, filename)
                await report("processing")
                hb = asyncio.create_task(heartbeat())
                path, out_name, category = src, filename, job.get("category") or CATEGORY_BY_EXT.get(filename.rsplit(".", 1)[-1].lower(), "other")
                base = filename.rsplit(".", 1)[0] if "." in filename else filename
                op = job["operation"]
                if op == "extract_audio":
                    path, out_name, category = os.path.join(tmp, "out.mp3"), f"{base}.mp3", "music"
                    await media.extract_audio(self.s.ffmpeg_path, src, path, self.s.ffmpeg_timeout)
                elif op == "to_mp4":
                    path, out_name, category = os.path.join(tmp, "out.mp4"), f"{base}.mp4", "videos"
                    await media.to_mp4(self.s.ffmpeg_path, src, path, self.s.ffmpeg_timeout)
                info = {}
                thumb = None
                if category in ("videos", "music"):
                    info = await media.probe(self.s.ffprobe_path, path)
                    if category == "videos" and info.get("has_video"):
                        t = os.path.join(tmp, "thumb.jpg")
                        thumb = t if await media.thumbnail(self.s.ffmpeg_path, path, t) else None
                    elif category == "videos":
                        category = "other"  # not decodable as video: send as plain document
                hb.cancel(); hb = None
                limit = min(job["max_bytes"], self.s.max_bytes)
                out_size = os.path.getsize(path)
                if out_size > limit:  # explicit check before trying to upload
                    raise JobError("E_TOO_LARGE", f"{out_size} > {limit}")
                await report("uploading")
                sent = await send_file(self.api, self.s.telegram_api_base, self.s.bot_token, int(job["chat_id"]), path, out_name, category,
                                       job.get("caption") or "", duration=info.get("duration"), width=info.get("width"),
                                       height=info.get("height"), thumb=thumb, limit=limit)
            payload = {"type": "done", "job_id": jid, "file": sent, "checksum": sha if op == "none" else None, "filename": out_name}
            self.finished[jid] = (time.time() + self.s.result_cache_seconds, payload)
            await self.callback(cb, payload, retries=4)
        except Cancelled:
            log.info("job %s cancelled by the worker", jid)
        except JobError as e:
            await self._fail(job, e.code, e.message, e.transient)
        except Exception as e:  # never let one job kill the service
            log.exception("job %s crashed", jid)
            await self._fail(job, "E_INTERNAL", type(e).__name__, True)
        finally:
            if hb:
                hb.cancel()
            shutil.rmtree(tmp, ignore_errors=True)  # temp files never outlive the job
            self.running.pop(jid, None)

    async def _fail(self, job, code, message, transient):
        msg = redact(message, [self.s.bot_token, self.s.processor_key])[:300]
        log.warning("job %s failed: %s %s", job["job_id"], code, msg)
        await self.callback(job["callback_url"], {"type": "failed", "job_id": job["job_id"], "code": code, "message": msg, "transient": transient}, retries=4)

    # ------------------------------------------------------------ http
    def authorised(self, request: web.Request) -> bool:
        h = request.headers.get("authorization", "")
        return bool(self.s.processor_key) and h.startswith("Bearer ") and hmac.compare_digest(h[7:].encode(), self.s.processor_key.encode())

    def validate(self, d: dict) -> dict:
        def bad(m): raise web.HTTPBadRequest(text=m)
        if not isinstance(d, dict): bad("body")
        if not JOB_ID_RE.match(str(d.get("job_id", ""))): bad("job_id")
        if d.get("operation", "none") not in OPERATIONS: bad("operation")
        try: chat_id = int(d["chat_id"])
        except (KeyError, TypeError, ValueError): bad("chat_id")
        url = str(d.get("callback_url", ""))
        prefix = self.s.callback_allowed_prefix
        if prefix and not url.startswith(prefix): bad("callback_url not allowed")
        if not (url.startswith("https://") or (self.s.allow_insecure_callbacks and url.startswith("http://"))): bad("callback_url must be https")
        max_bytes = int(d.get("max_bytes") or self.s.max_bytes)
        return {"job_id": str(d["job_id"]), "url": str(d.get("url", "")), "chat_id": chat_id, "operation": d.get("operation", "none"),
                "filename": str(d.get("filename") or ""), "category": d.get("category"), "caption": str(d.get("caption") or ""),
                "callback_url": url, "max_bytes": min(max_bytes, self.s.max_bytes), "engine": d.get("engine") is True}

    async def post_job(self, request: web.Request) -> web.Response:
        if not self.authorised(request):
            return web.Response(status=401, text="unauthorized")
        try:
            data = await request.json()
        except Exception:
            return web.Response(status=400, text="bad json")
        job = self.validate(data)
        self.prune()
        jid = job["job_id"]
        if jid in self.running:
            return web.json_response({"accepted": True, "state": "running"}, status=409)
        if jid in self.finished:  # finished earlier, callback may have been lost: replay it, do not redo the work
            asyncio.create_task(self.callback(job["callback_url"], self.finished[jid][1], retries=4))
            return web.json_response({"accepted": True, "state": "done"}, status=409)
        try:
            from .security import validate_url
            validate_url(job["url"], self.s.allow_private_networks)
        except JobError as e:
            return web.json_response({"code": e.code}, status=422)
        self.running[jid] = asyncio.create_task(self.run(job))
        return web.json_response({"accepted": True}, status=202)

    def prune(self):
        t = time.time()
        for k in [k for k, (exp, _) in self.finished.items() if exp < t]:
            self.finished.pop(k, None)

    # ------------------------------------------------------------ yt-dlp engine
    def _engine_url(self, request: web.Request) -> Optional[str]:
        url = str(request.query.get("url") or "") if request.method == "GET" else ""
        return url or None

    async def ytdlp_info(self, request: web.Request) -> web.Response:
        """Preview data for a platform link: one direct URL, its size, and the formats on offer."""
        if not self.authorised(request):
            return web.Response(status=401, text="unauthorized")
        try:
            data = await request.json()
        except Exception:
            return web.Response(status=400, text="bad json")
        url = str(data.get("url") or "")
        if not (url.startswith("https://") or (self.s.allow_insecure_callbacks and url.startswith("http://"))):
            return web.Response(status=400, text="url must be https")
        from .security import validate_url
        try:
            validate_url(url, self.s.allow_private_networks)
        except JobError as e:
            return web.json_response({"code": e.code}, status=422)
        try:
            info = await asyncio.to_thread(ytdlp.probe, url, self.s)
        except JobError as e:
            return web.json_response({"code": e.code, "message": redact(str(e), [self.s.bot_token, self.s.processor_key])}, status=422)
        except Exception as e:  # never leak a stack trace or a token
            log.warning("ytdlp info failed: %s", redact(str(e), [self.s.bot_token, self.s.processor_key]))
            return web.json_response({"code": "E_PROCESSING_FAILED"}, status=502)
        return web.json_response(info)

    async def ytdlp_download(self, request: web.Request) -> web.Response:
        """Stream the finished file back to the Worker. Merging happens on disk first, so the bytes are final."""
        if not self.authorised(request):
            return web.Response(status=401, text="unauthorized")
        url = str(request.query.get("url") or "")
        if not (url.startswith("https://") or (self.s.allow_insecure_callbacks and url.startswith("http://"))):
            return web.Response(status=400, text="url must be https")
        from .security import validate_url
        try:
            validate_url(url, self.s.allow_private_networks)
        except JobError as e:
            return web.json_response({"code": e.code}, status=422)
        work = tempfile.mkdtemp(dir=self.s.temp_dir, prefix="ytdlp-")
        try:
            try:
                path = await asyncio.to_thread(ytdlp.download, url, self.s, work)
            except JobError as e:
                return web.json_response({"code": e.code, "message": redact(str(e), [self.s.bot_token, self.s.processor_key])}, status=422)
            except Exception as e:
                log.warning("ytdlp download failed: %s", redact(str(e), [self.s.bot_token, self.s.processor_key]))
                return web.json_response({"code": "E_PROCESSING_FAILED"}, status=502)
            size = os.path.getsize(path)
            name = safe_name(os.path.basename(path))
            resp = web.StreamResponse(headers={
                "Content-Type": "application/octet-stream",
                "Content-Length": str(size),
                "Content-Disposition": f'attachment; filename="{name}"',
            })
            await resp.prepare(request)
            with open(path, "rb") as fh:
                while True:
                    chunk = await asyncio.to_thread(fh.read, 64 * 1024)
                    if not chunk:
                        break
                    await resp.write(chunk)
            await resp.write_eof()
            return resp
        finally:
            shutil.rmtree(work, ignore_errors=True)

    async def health(self, request: web.Request) -> web.Response:
        engine = ytdlp.engine_status()
        # is a cookies file actually in place? /health answers that from outside, without reading the log.
        path = self.s.ytdlp_cookies_file
        engine["cookies"] = bool(path and os.path.isfile(path))
        return web.json_response({"ok": True, "running": len(self.running), "engine": engine})

    def sweep_temp(self):
        root = self.s.temp_dir
        os.makedirs(root, exist_ok=True)
        for d in os.listdir(root):
            p = os.path.join(root, d)
            if d not in self.running and time.time() - os.path.getmtime(p) > self.s.temp_max_age_seconds:
                shutil.rmtree(p, ignore_errors=True)

    async def _sweeper(self):
        while True:
            await asyncio.sleep(600)
            try:
                self.sweep_temp()
            except OSError:
                pass

    async def on_start(self, app):
        self.session = make_session(self.s.allow_private_networks, self.s.read_timeout)
        self.api = aiohttp.ClientSession(trust_env=False)
        self.sweep_temp()
        app["sweeper"] = asyncio.create_task(self._sweeper())

    async def on_stop(self, app):
        app["sweeper"].cancel()
        for t in list(self.running.values()):
            t.cancel()
        await self.session.close()
        await self.api.close()


def make_app(settings: Settings) -> web.Application:
    p = Processor(settings)
    app = web.Application(client_max_size=64 * 1024)
    app["processor"] = p
    app.router.add_get("/health", p.health)
    app.router.add_post("/v1/jobs", p.post_job)
    app.router.add_post("/ytdlp/info", p.ytdlp_info)
    app.router.add_get("/ytdlp/download", p.ytdlp_download)
    app.on_startup.append(p.on_start)
    app.on_cleanup.append(p.on_stop)
    return app


def main():
    logging.basicConfig(level=os.environ.get("LOG_LEVEL", "INFO"), format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    s = Settings.from_env()
    if not s.processor_key or not s.bot_token:
        raise SystemExit("PROCESSOR_KEY and BOT_TOKEN must be set in the environment")
    web.run_app(make_app(s), host="0.0.0.0", port=s.port, access_log=None)


if __name__ == "__main__":
    main()

