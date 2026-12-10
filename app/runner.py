"""One-shot job runner for GitHub Actions. Dispatch carries a job id only; the job body never appears in the repo.

JOB_ID: id from the workflow input.
Body source: JOBS_JSON secret (test: {id: job}) or, in production, GET JOB_FETCH_URL/<id> signed with PROCESSOR_KEY.
Nothing user-identifying is printed: stdout/stderr are muted while the job runs and one summary line is emitted.
DRY_RUN=1 (tests only) skips the Telegram upload and keeps the result in OUT_DIR."""
from __future__ import annotations

import asyncio
import contextlib
import io
import json
import logging
import os
import shutil
import time

import aiohttp

from . import ytdlp
from .config import Settings
from .security import make_session
from .server import Processor, sign, redact


async def load_job(s: Settings, job_id: str) -> dict:
    blob = os.environ.get("JOBS_JSON", "")
    if blob:
        return json.loads(blob)[job_id]
    base = os.environ["JOB_FETCH_URL"].rstrip("/")
    ts = str(int(time.time() * 1000))
    async with aiohttp.ClientSession(trust_env=False) as c:
        async with c.get(f"{base}/{job_id}", headers={"x-lqta-timestamp": ts, "x-lqta-signature": sign(s.processor_key, ts, b"")},
                         timeout=aiohttp.ClientTimeout(total=30)) as r:
            r.raise_for_status()
            return await r.json()


async def amain() -> str:
    s = Settings.from_env()
    job_id = os.environ["JOB_ID"]
    dry = os.environ.get("DRY_RUN") == "1"
    out_dir = os.environ.get("OUT_DIR", "out")
    raw = await load_job(s, job_id)
    mode = raw.get("mode", "download")
    p = Processor(s)
    p.session = make_session(s.allow_private_networks, s.read_timeout)
    p.api = aiohttp.ClientSession(trust_env=False)
    seen = {"type": "none", "code": "", "bytes": 0, "msg": ""}
    orig_cb = p.callback

    async def cb(url, payload, retries=1):
        t = payload.get("type")
        if t in ("done", "failed", "info"):
            seen["type"] = t
            seen["code"] = str(payload.get("code", ""))
            f = payload.get("file") or {}
            seen["bytes"] = int(f.get("bytes") or f.get("file_size") or 0) if isinstance(f, dict) else 0
            if t == "failed":
                seen["msg"] = str(payload.get("message") or "")[:300]
        return await orig_cb(url, payload, retries)
    p.callback = cb
    # signal a start immediately: the Worker's watchdog hands the job to the Render processor if nothing arrives
    try:
        await p.callback(raw["callback_url"], {"type": "progress", "job_id": job_id, "stage": "downloading",
                                              "downloaded": 0, "total": 0, "speed": 0}, retries=3)
    except Exception:
        pass
    if dry:
        from . import server as srv
        os.makedirs(out_dir, exist_ok=True)

        async def fake_send(session, base, token, chat_id, path, name, category, caption, **kw):
            dst = os.path.join(out_dir, "result" + os.path.splitext(name)[1])
            shutil.copy(path, dst)
            return {"dry_run": True, "bytes": os.path.getsize(dst), "category": category}
        srv.send_file = fake_send
    sink = io.StringIO()
    try:
        with contextlib.redirect_stdout(sink), contextlib.redirect_stderr(sink):
            logging.disable(logging.CRITICAL)
            if mode == "info":
                try:
                    info = await asyncio.to_thread(ytdlp.probe, raw["url"], s)
                    await p.callback(raw["callback_url"], {"type": "info", "job_id": job_id, "info": info}, retries=4)
                    if dry:
                        os.makedirs(out_dir, exist_ok=True)
                        json.dump(info, open(os.path.join(out_dir, "info.json"), "w"))
                    seen["type"] = "info"
                except Exception as e:
                    code = getattr(e, "code", "E_PROCESSING_FAILED")
                    await p.callback(raw["callback_url"], {"type": "failed", "job_id": job_id, "code": code,
                                                           "message": redact(str(e), [s.bot_token, s.processor_key])[:300], "transient": True}, retries=4)
                    seen["type"], seen["code"] = "failed", str(code)
            else:
                job = p.validate({**raw, "job_id": job_id})
                job["max_bytes"] = min(job["max_bytes"], s.max_bytes)
                await p.run(job)
    finally:
        await p.session.close()
        await p.api.close()
    if dry and os.environ.get("TEST_DEBUG") == "1" and seen.get("msg"):
        # tests only, my own sample URLs: the message goes to the artifact, never to the public log
        with open(os.path.join(out_dir, "fail.txt"), "w") as f:
            f.write(seen["msg"])
    return f"lqta-run: result={seen['type']} code={seen['code'] or '-'} bytes={seen['bytes']}"


def _guard() -> int:
    """One summary line, never a traceback: an exception message can carry the URL."""
    try:
        line = asyncio.run(amain())
    except BaseException as e:
        code = getattr(e, "code", None) or type(e).__name__
        print(f"lqta-run: result=error code={code}")
        return 1
    print(line)
    return 0 if "result=failed" not in line else 1


if __name__ == "__main__":
    raise SystemExit(_guard())
