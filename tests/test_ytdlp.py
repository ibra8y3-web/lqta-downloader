"""The yt-dlp engine endpoints: authorisation, the preview payload, the streamed file, and honest errors."""
import asyncio
import json
import os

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


# ---------------------------------------------------------------- the two bugs that cost a real download

def test_ffmpeg_location_is_a_directory_not_a_command_name(monkeypatch):
    """yt-dlp treats a bare "ffmpeg" as a path that does not exist, so the merge step says ffmpeg is not installed."""
    monkeypatch.setattr(ytdlp.shutil, "which", lambda name: "/usr/bin/ffmpeg")
    opts = ytdlp._options(Settings())
    assert opts["ffmpeg_location"] == "/usr/bin"
    assert opts["ffmpeg_location"] != "ffmpeg"


def test_ffmpeg_location_is_left_out_when_ffmpeg_is_missing(monkeypatch):
    monkeypatch.setattr(ytdlp.shutil, "which", lambda name: None)
    opts = ytdlp._options(Settings(ffmpeg_path="ffmpeg"))
    assert "ffmpeg_location" not in opts


def test_ffmpeg_location_accepts_an_absolute_path(monkeypatch, tmp_path):
    binary = tmp_path / "ffmpeg"
    binary.write_bytes(b"")
    monkeypatch.setattr(ytdlp.shutil, "which", lambda name: None)
    opts = ytdlp._options(Settings(ffmpeg_path=str(binary)))
    assert opts["ffmpeg_location"] == str(tmp_path)


@pytest.mark.parametrize("raw,expected", [
    ("Video · 4.9M views · 86K reactions", "Video"),
    ("4.9M views · 86K reactions", ""),
    ("مقطع مضحك | Facebook", "مقطع مضحك"),
    ("Rick Astley - Never Gonna Give You Up (Official Video) 1.2B views", "Rick Astley - Never Gonna Give You Up (Official Video)"),
    ("Night drive #reels #cars", "Night drive reels cars"),
    ("اسم الفيديو ١٢ ألف مشاهدة", "اسم الفيديو ١٢ ألف مشاهدة"),   # Arabic-Indic digits are left alone
])
def test_titles_are_cleaned_for_file_names(raw, expected):
    assert ytdlp.clean_title(raw) == expected


def test_the_real_facebook_title_becomes_a_usable_file_name():
    """The exact title the deployed server produced: counters, a fullwidth bar, emoji and hashtags."""
    raw = "4.9M views · 86K reactions ｜ يلهوي أنت هنا؟ 😂 خضة #محمد_سعد لما شاف #باسم_سمرة ｜"
    assert ytdlp.clean_title(raw) == "يلهوي أنت هنا؟ 😂 خضة محمد_سعد لما شاف باسم_سمرة"
    assert ytdlp._title({"title": raw, "id": "1469374125285365"}, "mp4") == "يلهوي أنت هنا؟ 😂 خضة محمد_سعد لما شاف باسم_سمرة.mp4"


def test_the_downloaded_file_is_renamed_to_the_clean_title(tmp_path):
    title = "4.9M views · 86K reactions ｜ يلهوي أنت هنا؟ 😂 خضة #محمد_سعد لما شاف #باسم_سمرة ｜"
    messy = tmp_path / (title + "-1469374125285365.mp4")   # exactly what yt-dlp's outtmpl writes
    messy.write_bytes(b"x")
    clean = ytdlp._clean_path(str(messy), {"title": title, "id": "1469374125285365"}, "mp4")
    assert os.path.basename(clean) == "يلهوي أنت هنا؟ 😂 خضة محمد_سعد لما شاف باسم_سمرة.mp4"
    assert os.path.exists(clean)


def test_format_selector_prefers_h264_and_aac():
    chain = ytdlp.FORMAT_SELECTOR.split("/")
    assert chain[0] == "b[ext=mp4][vcodec^=avc1][acodec^=mp4a][filesize<45M]"
    assert chain[1] == "b[ext=mp4][acodec!=none][vcodec!=none][filesize<45M]"
    assert chain[2].startswith("bv*[vcodec^=avc1][filesize<45M]+ba*[acodec^=mp4a]")
    assert chain[-1] == "b"
    # the sized choices come before the unsized ones, so a site that reports sizes never lands on a surprise 300MB file
    first_unsized = chain.index("b[ext=mp4][vcodec^=avc1][acodec^=mp4a]")
    assert all("[filesize<45M]" in c for c in chain[:first_unsized])


def test_a_long_video_that_needs_re_encoding_is_refused_instead_of_killing_the_instance(tmp_path, monkeypatch):
    """x264 on a long video goes over the free instance's 512MB, so the answer is a clear error, not a dead service."""
    from app import media
    src = tmp_path / "long.mp4"
    src.write_bytes(b"x" * 100)
    monkeypatch.setattr(media, "probe_sync", lambda *a, **k: {"duration": 1800, "has_video": True, "has_audio": True,
                                                             "video_codec": "av1", "audio_codec": "opus"})
    monkeypatch.setattr(media, "to_h264_sync", lambda *a, **k: (_ for _ in ()).throw(AssertionError("must not encode")))
    with pytest.raises(JobError) as err:
        ytdlp._ensure_playable(str(src), {}, Settings(max_bytes=10 * 1024 * 1024))
    assert err.value.code == "E_TOO_LARGE_FOR_FREE_PLAN"
    assert os.path.exists(src)


def test_an_av1_opus_download_is_re_encoded_to_h264_aac(tmp_path, monkeypatch):
    from app import media
    src = tmp_path / "clip.mp4"
    src.write_bytes(b"x" * 100)
    seen = {}

    def fake_probe(ffprobe, path, timeout=60):
        return {"duration": 48.7, "has_video": True, "has_audio": True, "video_codec": "av1", "audio_codec": "opus"}

    def fake_transcode(ffmpeg, s, d, timeout, duration=None, max_bytes=None):
        seen["duration"] = duration
        seen["max_bytes"] = max_bytes
        open(d, "wb").write(b"y" * 90)

    monkeypatch.setattr(media, "probe_sync", fake_probe)
    monkeypatch.setattr(media, "to_h264_sync", fake_transcode)
    out = ytdlp._ensure_playable(str(src), {"duration": 48.7}, Settings(max_bytes=1000))
    assert out.endswith("-h264.mp4")
    assert os.path.exists(out) and not os.path.exists(src)
    assert seen["max_bytes"] == 1000


def test_an_h264_aac_file_is_left_alone(tmp_path, monkeypatch):
    from app import media
    src = tmp_path / "clip.mp4"
    src.write_bytes(b"x" * 100)
    monkeypatch.setattr(media, "probe_sync", lambda *a, **k: {"duration": 5, "has_video": True, "has_audio": True, "video_codec": "h264", "audio_codec": "aac"})
    monkeypatch.setattr(media, "to_h264_sync", lambda *a, **k: (_ for _ in ()).throw(AssertionError("must not transcode")))
    assert ytdlp._ensure_playable(str(src), {}, Settings(max_bytes=1000)) == str(src)


def test_a_title_of_only_counters_falls_back_to_the_id():
    name = ytdlp._title({"title": "4.9M views · 86K reactions", "id": "1469374125285365"}, "mp4")
    assert name == "1469374125285365.mp4"


def test_a_cookies_file_is_used_when_it_exists(tmp_path):
    cookies = tmp_path / "cookies.txt"
    cookies.write_text("# Netscape HTTP Cookie File\n")
    assert ytdlp._options(Settings(ytdlp_cookies_file=str(cookies)))["cookiefile"] == str(cookies)


def test_no_cookies_file_means_no_cookiefile_option():
    assert "cookiefile" not in ytdlp._options(Settings(ytdlp_cookies_file="/nope/cookies.txt"))
    assert "cookiefile" not in ytdlp._options(Settings())



async def test_health_says_whether_a_cookies_file_is_in_place(tmp_path):
    """/health has to answer "did the cookies load?" from outside, without anyone reading the log."""
    from aiohttp.test_utils import TestClient, TestServer

    async def cookies_flag(settings):
        srv = TestServer(make_app(settings))
        await srv.start_server()
        client = TestClient(srv)
        await client.start_server()
        try:
            async with client.get("/health") as r:
                return (await r.json())["engine"]["cookies"]
        finally:
            await client.close()

    base = dict(processor_key=KEY, bot_token=TOKEN, temp_dir=str(tmp_path))
    assert await cookies_flag(Settings(**base)) is False                                                 # nothing configured
    assert await cookies_flag(Settings(**base, ytdlp_cookies_file=str(tmp_path / "gone.txt"))) is False  # path set, file missing
    jar = tmp_path / "cookies.txt"
    jar.write_text("# Netscape HTTP Cookie File\n.youtube.com\tTRUE\t/\tTRUE\t0\tSID\tx\n")
    assert await cookies_flag(Settings(**base, ytdlp_cookies_file=str(jar))) is True                     # in place
