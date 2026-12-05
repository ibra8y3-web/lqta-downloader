import asyncio
import hashlib
import hmac
import json
import os
import shutil
import subprocess
import time

import pytest
from aiohttp import web
from aiohttp.test_utils import TestServer

from app.config import Settings
from app.server import make_app

KEY = "k" * 32
TOKEN = "123456789:" + "A" * 35
FFMPEG = shutil.which("ffmpeg") or "/opt/instinct/media/bin/ffmpeg"
FFPROBE = shutil.which("ffprobe") or "/opt/instinct/media/bin/ffprobe"


@pytest.fixture(scope="session")
def media_files(tmp_path_factory):
    d = tmp_path_factory.mktemp("media")
    vid = d / "clip.mkv"
    subprocess.run([FFMPEG, "-y", "-v", "error", "-f", "lavfi", "-i", "testsrc=duration=2:size=160x120:rate=10", "-f", "lavfi", "-i", "sine=frequency=440:duration=2",
                    "-c:v", "libx264", "-c:a", "aac", "-shortest", str(vid)], check=True)
    return {"mkv": vid.read_bytes()}


class Recorder:
    def __init__(self):
        self.tg_calls = []      # (method, fields)
        self.callbacks = []     # payloads
        self.bad_signatures = 0
        self.cancel_next = False
        self.tg_status = 200


@pytest.fixture
async def env(media_files):
    rec = Recorder()
    big = b"\0" * (51 * 1024 * 1024)

    async def pdf(_):
        return web.Response(body=b"%PDF-1.4\n" + b"x" * 2048, content_type="application/pdf")

    async def mkv(_):
        return web.Response(body=media_files["mkv"], content_type="video/x-matroska")

    async def fake_pdf(_):  # html error page that claims to be a pdf
        return web.Response(body=b"<html>nope</html>", content_type="application/octet-stream")

    async def page(_):
        return web.Response(text="<html></html>", content_type="text/html")

    async def bigfile(_):
        return web.Response(body=big, content_type="application/zip")

    async def slow(_):
        resp = web.StreamResponse(headers={"Content-Type": "application/zip", "Content-Length": str(8 * 1024 * 1024)})
        await resp.prepare(_)
        for _i in range(8):
            await resp.write(b"PK\x03\x04" + b"\0" * (1024 * 1024 - 4))
            await asyncio.sleep(0.5)
        return resp

    async def gone(_):
        return web.Response(status=404)

    async def tg(request: web.Request):
        method = request.match_info["method"]
        fields = {}
        file_info = None
        if request.content_type.startswith("multipart"):
            reader = await request.multipart()
            async for part in reader:
                data = await part.read()
                if part.filename:
                    file_info = (part.name, part.filename, len(data))
                else:
                    fields[part.name] = data.decode()
        rec.tg_calls.append((method, fields, file_info, request.match_info["token"]))
        if rec.tg_status != 200:
            return web.json_response({"ok": False, "description": "boom"}, status=rec.tg_status)
        if method == "sendVideo" and file_info and file_info[1].endswith(".mkv"):
            return web.json_response({"ok": False, "description": "Bad Request: wrong file type"}, status=400)
        name = file_info[0]
        obj = {"file_id": f"FID-{len(rec.tg_calls)}", "file_unique_id": f"UID-{len(rec.tg_calls)}", "file_name": file_info[1], "file_size": file_info[2]}
        return web.json_response({"ok": True, "result": {"message_id": 7, name: obj}})

    async def cb(request: web.Request):
        body = await request.read()
        ts = request.headers.get("x-lqta-timestamp", "")
        expect = hmac.new(KEY.encode(), ts.encode() + b"." + body, hashlib.sha256).hexdigest()
        if not hmac.compare_digest(expect, request.headers.get("x-lqta-signature", "")):
            rec.bad_signatures += 1
            return web.Response(status=403)
        payload = json.loads(body)
        rec.callbacks.append(payload)
        if rec.cancel_next and payload["type"] == "progress":
            return web.json_response({"cancel": True})
        return web.json_response({"ok": True})

    src = web.Application()
    src.router.add_get("/file.pdf", pdf)
    src.router.add_get("/clip.mkv", mkv)
    src.router.add_get("/fake.pdf", fake_pdf)
    src.router.add_get("/page", page)
    src.router.add_get("/big.zip", bigfile)
    src.router.add_get("/slow.zip", slow)
    src.router.add_get("/gone.pdf", gone)
    ext = web.Application(client_max_size=200 * 1024 * 1024)
    ext.router.add_post("/bot{token}/{method}", tg)
    ext.router.add_post("/cb", cb)
    src_srv, ext_srv = TestServer(src), TestServer(ext)
    await src_srv.start_server()
    await ext_srv.start_server()
    tmp = os.path.join("/tmp", f"lqta-proc-test-{os.getpid()}-{time.time_ns()}")
    settings = Settings(processor_key=KEY, bot_token=TOKEN, telegram_api_base=str(ext_srv.make_url("")).rstrip("/"), temp_dir=tmp,
                        allow_private_networks=True, allow_insecure_callbacks=True, ffmpeg_path=FFMPEG, ffprobe_path=FFPROBE, read_timeout=10)
    app = make_app(settings)
    srv = TestServer(app)
    await srv.start_server()

    class E:
        pass
    e = E()
    e.rec, e.settings, e.tmp = rec, settings, tmp
    e.proc = app["processor"]
    e.src = lambda p: str(src_srv.make_url(p))
    e.cb_url = str(ext_srv.make_url("/cb"))
    e.url = lambda p: str(srv.make_url(p))
    e.job = lambda **kw: {"job_id": kw.pop("job_id", "job-" + str(time.time_ns())), "chat_id": 42, "operation": "none", "callback_url": e.cb_url,
                          "max_bytes": 50 * 1024 * 1024, "caption": "cap", **kw}
    yield e
    await srv.close(); await src_srv.close(); await ext_srv.close()
    shutil.rmtree(tmp, ignore_errors=True)


async def wait_for(pred, timeout=20):
    end = time.time() + timeout
    while time.time() < end:
        if pred():
            return True
        await asyncio.sleep(0.05)
    return False

