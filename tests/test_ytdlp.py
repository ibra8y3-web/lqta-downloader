"""The yt-dlp engine endpoints: authorisation, the preview payload, the streamed file, and honest errors."""
import asyncio
import json

import pytest
from aiohttp import web
from aiohttp.test_utils import TestClient

from app import ytdlp
from app.config import Settings
from app.errors import JobError
from app.server import make_app

KEY = "k" * 32
TOKEN = "123456789:" + "A" * 35
URL = "https://www.youtube.com/watch?v=abc"


@pytest.fixture
async def client(tmp_path):
    settings = Settings(processor_key=KEY, bot_token=TOKEN, temp_dir=str(tmp_path), allow_private_networks=True)
    app = make_app(settings)
    client = TestClient(__import__("aiohttp").test_utils.TestServer(app))
    await client.start_server()
    yield client, settings
    await client.close()


async def test_info_requires_the_key(client):
    server, _ = client
    r = await server.post("/ytdlp/info", json={"url": URL})
    assert r.status == 401


async def test_info_returns_the_preview_and_formats(client, monkeypatch):
    server, settings = client
    monkeypatch.setattr(ytdlp, "probe", lambda url, s: {
        "url": "https://rr1.googlevideo.com/videoplayback?id=1", "title": "clip.mp4", "ext": "mp4",
        "size": 1234, "mime": "video/mp4", "category": "videos", "duration": 48.7,
        "formats": [{"id": "137", "ext": "mp4", "kind": "video", "size": 1234, "label": "720p"}],
    })
    r = await server.post("/ytdlp/info", json={"url": URL}, headers={"Authorization": f"Bearer {KEY}"})
    assert r.status == 200
    body = await r.json()
    assert body["ext"] == "mp4" and body["size"] == 1234
    assert body["formats"][0]["label"] == "720p"


async def test_info_reports_a_link_the_engine_cannot_read(client, monkeypatch):
    server, _ = client

    def boom(url, s):
        raise JobError("E_NOT_DOWNLOADABLE", "yt-dlp: unsupported URL")

    monkeypatch.setattr(ytdlp, "probe", boom)
    r = await server.post("/ytdlp/info", json={"url": URL}, headers={"Authorization": f"Bearer {KEY}"})
    assert r.status == 422
    assert (await r.json())["code"] == "E_NOT_DOWNLOADABLE"


async def test_info_refuses_a_plain_http_url(client):
    server, _ = client
    r = await server.post("/ytdlp/info", json={"url": "http://example.com/x"}, headers={"Authorization": f"Bearer {KEY}"})
    assert r.status == 400


async def test_download_streams_the_finished_file(client, monkeypatch, tmp_path):
    server, _ = client
    f = tmp_path / "clip.mp4"
    f.write_bytes(b"x" * 5000)
    monkeypatch.setattr(ytdlp, "download", lambda url, s, outdir: str(f))
    r = await server.get(f"/ytdlp/download?url={URL}", headers={"Authorization": f"Bearer {KEY}"})
    assert r.status == 200
    assert r.headers["Content-Length"] == "5000"
    assert len(await r.read()) == 5000


async def test_health_reports_the_engine(client):
    server, _ = client
    r = await server.get("/health")
    body = await r.json()
    assert body["ok"] is True
    assert "engine" in body
