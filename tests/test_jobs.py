import asyncio
import os

import aiohttp

from .conftest import KEY, TOKEN, wait_for


async def post(e, job, key=KEY):
    async with aiohttp.ClientSession() as s:
        async with s.post(e.url("/v1/jobs"), json=job, headers={"authorization": f"Bearer {key}"} if key else {}) as r:
            return r.status, await r.text()


def types(e):
    return [c["type"] for c in e.rec.callbacks]


async def test_auth_required(env):
    assert (await post(env, env.job(url=env.src("/file.pdf")), key="wrong"))[0] == 401
    assert (await post(env, env.job(url=env.src("/file.pdf")), key=None))[0] == 401


async def test_bad_input(env):
    assert (await post(env, {"job_id": "x"}))[0] == 400
    assert (await post(env, env.job(url=env.src("/f"), operation="rm -rf")))[0] == 400
    bad = env.job(url=env.src("/f")); bad["callback_url"] = "ftp://x"
    assert (await post(env, bad))[0] == 400


async def test_pdf_end_to_end(env):
    job = env.job(url=env.src("/file.pdf"), filename="report.pdf", category="documents")
    status, _ = await post(env, job)
    assert status == 202
    assert await wait_for(lambda: "done" in types(env))
    done = [c for c in env.rec.callbacks if c["type"] == "done"][0]
    assert done["file"]["file_id"].startswith("FID") and done["filename"] == "report.pdf" and len(done["checksum"]) == 64
    method, fields, finfo, token = env.rec.tg_calls[0]
    assert method == "sendDocument" and fields["chat_id"] == "42" and finfo[1] == "report.pdf" and token == TOKEN
    assert await wait_for(lambda: not os.path.exists(os.path.join(env.tmp, job["job_id"])))  # temp files cleaned
    assert env.rec.bad_signatures == 0


async def test_extract_audio_with_real_ffmpeg(env):
    job = env.job(url=env.src("/clip.mkv"), filename="clip.mkv", category="videos", operation="extract_audio")
    assert (await post(env, job))[0] == 202
    assert await wait_for(lambda: "done" in types(env))
    method, fields, finfo, _ = env.rec.tg_calls[0]
    assert method == "sendAudio" and finfo[1] == "clip.mp3" and finfo[2] > 1000


async def test_convert_to_mp4_with_real_ffmpeg(env):
    job = env.job(url=env.src("/clip.mkv"), filename="clip.mkv", category="videos", operation="to_mp4")
    assert (await post(env, job))[0] == 202
    assert await wait_for(lambda: "done" in types(env))
    method, fields, finfo, _ = env.rec.tg_calls[0]
    assert method == "sendVideo" and finfo[1] == "clip.mp4"
    assert fields.get("width") == "160" and fields.get("height") == "120" and "duration" in fields


async def test_video_falls_back_to_document_when_sendvideo_rejected(env):
    job = env.job(url=env.src("/clip.mkv"), filename="clip.mkv", category="videos")
    assert (await post(env, job))[0] == 202
    assert await wait_for(lambda: "done" in types(env))
    assert [c[0] for c in env.rec.tg_calls] == ["sendVideo", "sendDocument"]


async def test_html_disguised_as_pdf_rejected(env):
    assert (await post(env, env.job(url=env.src("/fake.pdf"), filename="fake.pdf")))[0] == 202
    assert await wait_for(lambda: "failed" in types(env))
    f = [c for c in env.rec.callbacks if c["type"] == "failed"][0]
    assert f["code"] == "E_FILE_MISMATCH" and not f["transient"] and not env.rec.tg_calls


async def test_html_page_not_downloadable(env):
    assert (await post(env, env.job(url=env.src("/page"), filename="page")))[0] == 202
    assert await wait_for(lambda: "failed" in types(env))
    assert [c for c in env.rec.callbacks if c["type"] == "failed"][0]["code"] == "E_NOT_DOWNLOADABLE"


async def test_404_is_link_expired(env):
    assert (await post(env, env.job(url=env.src("/gone.pdf"), filename="gone.pdf")))[0] == 202
    assert await wait_for(lambda: "failed" in types(env))
    assert [c for c in env.rec.callbacks if c["type"] == "failed"][0]["code"] == "E_LINK_EXPIRED"


async def test_too_large_checked_before_upload(env):
    # 51 MB file, cap 50 MB: rejected by the byte cap, nothing sent to Telegram
    assert (await post(env, env.job(url=env.src("/big.zip"), filename="big.zip")))[0] == 202
    assert await wait_for(lambda: "failed" in types(env))
    assert [c for c in env.rec.callbacks if c["type"] == "failed"][0]["code"] == "E_TOO_LARGE" and not env.rec.tg_calls


async def test_job_cap_from_request(env):
    assert (await post(env, env.job(url=env.src("/file.pdf"), filename="a.pdf", max_bytes=1000)))[0] == 202
    assert await wait_for(lambda: "failed" in types(env))
    assert [c for c in env.rec.callbacks if c["type"] == "failed"][0]["code"] == "E_TOO_LARGE"


async def test_private_url_refused_when_guard_on(env):
    from dataclasses import replace
    env.proc.s = replace(env.proc.s, allow_private_networks=False)
    status, body = await post(env, env.job(url="http://127.0.0.1:9/x.pdf", filename="x.pdf"))
    assert status == 422 and "E_BLOCKED_URL" in body


async def test_telegram_5xx_is_transient(env):
    env.rec.tg_status = 502
    assert (await post(env, env.job(url=env.src("/file.pdf"), filename="r.pdf")))[0] == 202
    assert await wait_for(lambda: "failed" in types(env))
    f = [c for c in env.rec.callbacks if c["type"] == "failed"][0]
    assert f["code"] == "E_TELEGRAM_UNAVAILABLE" and f["transient"]


async def test_token_never_in_failure_message(env):
    env.rec.tg_status = 403
    assert (await post(env, env.job(url=env.src("/file.pdf"), filename="r.pdf")))[0] == 202
    assert await wait_for(lambda: "failed" in types(env))
    assert TOKEN not in str(env.rec.callbacks)


async def test_duplicate_job_not_run_twice_and_done_replayed(env):
    job = env.job(url=env.src("/slow.zip"), filename="slow.zip")
    assert (await post(env, job))[0] == 202
    assert (await post(env, job))[0] == 409  # still running
    assert await wait_for(lambda: "done" in types(env), 30)
    n = len(env.rec.tg_calls)
    before = types(env).count("done")
    assert (await post(env, job))[0] == 409  # finished: result replayed, no second upload
    assert await wait_for(lambda: types(env).count("done") == before + 1)
    assert len(env.rec.tg_calls) == n


async def test_worker_can_cancel_through_progress_reply(env):
    env.rec.cancel_next = True
    job = env.job(url=env.src("/slow.zip"), filename="slow.zip")
    env.proc.s = type(env.proc.s)(**{**env.proc.s.__dict__})
    assert (await post(env, job))[0] == 202
    assert await wait_for(lambda: job["job_id"] not in env.proc.running, 30)
    assert "done" not in types(env) and not env.rec.tg_calls
    assert not os.path.exists(os.path.join(env.tmp, job["job_id"]))


async def test_health(env):
    async with aiohttp.ClientSession() as s:
        async with s.get(env.url("/health")) as r:
            assert r.status == 200

