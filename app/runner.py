"""One-shot job runner for GitHub Actions: runs a single job (same pipeline as the Render processor) and exits.

Input: JOB_JSON env (the same body the Worker POSTs to /v1/jobs). DRY_RUN=1 skips the Telegram upload and keeps the
finished file in OUT_DIR so a test can inspect it. Callbacks to the Worker are signed exactly as on Render."""
from __future__ import annotations

import asyncio
import json
import logging
import os
import shutil

import aiohttp

from .config import Settings
from .security import make_session
from .server import Processor


async def amain() -> int:
    s = Settings.from_env()
    job = json.loads(os.environ["JOB_JSON"])
    dry = os.environ.get("DRY_RUN") == "1"
    p = Processor(s)
    p.session = make_session(s.allow_private_networks, s.read_timeout)
    p.api = aiohttp.ClientSession(trust_env=False)
    job = p.validate(job)
    job["max_bytes"] = min(job["max_bytes"], s.max_bytes)
    if dry:
        from . import server as srv
        out_dir = os.environ.get("OUT_DIR", "out")
        os.makedirs(out_dir, exist_ok=True)

        async def fake_send(session, base, token, chat_id, path, name, category, caption, **kw):
            dst = os.path.join(out_dir, name)
            shutil.copy(path, dst)
            return {"dry_run": True, "name": name, "bytes": os.path.getsize(dst), "category": category}
        srv.send_file = fake_send
    await p.run(job)
    await p.session.close()
    await p.api.close()
    return 0


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    raise SystemExit(asyncio.run(amain()))
