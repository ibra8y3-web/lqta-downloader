# LQTA processor

The small server that does what a Cloudflare Worker cannot: **yt-dlp** (YouTube, Facebook, TikTok, Instagram),
**ffmpeg** (audio extraction, mp4 remux), and files over the Worker's streamed limit.

The Worker stays the bot: it receives Telegram updates, keeps jobs and the library in D1, and calls this service
only when it needs one of those three things. If this service is asleep or absent, the Worker still works for every
ordinary link.

## Endpoints

| Method | Path | What it does |
|---|---|---|
| `GET` | `/health` | `{"ok":true,"running":N,"engine":{"ok":true,"version":"...","cookies":false}}` |
| `POST` | `/v1/jobs` | a full job: the processor downloads, converts and uploads to Telegram itself, signing progress/done/failed callbacks to the Worker |
| `POST` | `/ytdlp/info` | preview data for a platform link: one direct URL, size, title, and the formats on offer |
| `GET` | `/ytdlp/download?url=...` | downloads + merges with ffmpeg, then streams the finished file back with a real `Content-Length` |

`engine.cookies` is `true` only when `YTDLP_COOKIES_FILE` is set and the file is really there, so a deploy can
check from outside that the cookies loaded instead of reading the log.

Every endpoint except `/health` needs `Authorization: Bearer $PROCESSOR_KEY`.
URLs are SSRF-checked (private networks, localhost, metadata IPs are refused).

## Environment variables

| Name | Required | Example | Meaning |
|---|---|---|---|
| `PROCESSOR_KEY` | yes | `openssl rand -hex 32` | shared secret; must equal the Worker's `PROCESSOR_KEY` |
| `BOT_TOKEN` | yes | `123456:AA...` | same bot token as the Worker; the processor uploads to Telegram with it |
| `CALLBACK_ALLOWED_PREFIX` | strongly recommended | `https://lqta.<sub>.workers.dev/` | only callbacks to this prefix are accepted |
| `PORT` | no (Render sets it) | `8080` | the server binds `0.0.0.0:$PORT` |
| `MAX_BYTES` | no | `52428800` | hard cap, cannot exceed Telegram's 50 MB |
| `CONCURRENCY` | no | `1` | jobs at once; keep 1 on the free plan (0.1 CPU, 512 MB) |
| `TEMP_DIR` | no | `/tmp/lqta-processor` | where downloads and merges happen; swept on a timer |
| `LOG_LEVEL` | no | `INFO` | |
| `FFMPEG_PATH` / `FFPROBE_PATH` | no | `ffmpeg` / `ffprobe` | already on `PATH` in the image |
| `ALLOW_PRIVATE_NETWORKS` | no | *(never in production)* | tests only |
| `ALLOW_INSECURE_CALLBACKS` | no | *(never in production)* | tests only, allows an `http://` callback |

## What the Dockerfile does

```
FROM python:3.12-slim                       # small base image
RUN apt-get install ffmpeg ca-certificates  # ffmpeg + ffprobe from Debian, needed for merge/convert
    useradd --uid 10001 app                 # runs as a non-root user
WORKDIR /srv
COPY requirements.txt . && pip install -r requirements.txt   # aiohttp + yt-dlp
COPY app ./app
USER app
ENV PORT=8080 TEMP_DIR=/tmp/lqta-processor PYTHONUNBUFFERED=1
EXPOSE 8080
HEALTHCHECK ... urllib.request.urlopen('http://127.0.0.1:8080/health')
CMD ["python", "-m", "app.server"]
```

`PORT` is read from the environment (`app/config.py`), so Render's injected `PORT` wins over the `8080` default.
The server binds `0.0.0.0`, which is what Render requires.

## Deploying on Render (free plan, no card)

1. Push this folder to a GitHub repository (nothing secret is in it: `.env` and keys are not committed).
2. Render → **New → Web Service** → connect the repo → Language **Docker**.
3. Instance type **Free**. Region: whichever is closest to Egypt (Frankfurt is usually the best free option).
4. Health check path: **`/health`**.
5. Environment variables: `PROCESSOR_KEY`, `BOT_TOKEN`, `CALLBACK_ALLOWED_PREFIX`, `CONCURRENCY=1`.
   Do not set `PORT`: Render does.
6. Deploy, then open `https://<service>.onrender.com/health`. It must answer
   `{"ok":true,...,"engine":{"ok":true,"version":"..."}}`. `engine.ok:false` means yt-dlp did not install.
7. On the Worker side add: `PROCESSOR_URL=https://<service>.onrender.com` (no trailing slash) and the secret
   `PROCESSOR_KEY` with the same value, plus `PUBLIC_URL=https://<worker>.workers.dev`.

Free services sleep after 15 minutes without traffic. The Worker wakes the service before a job
(`GET /health` with a 20 s timeout) and reports `E_PROCESSOR_WAKING` instead of failing when the wake is still in
progress, so a sleeping service costs one retry, not a lost file.

## Run locally

```
python -m venv .venv && . .venv/bin/activate
pip install -r requirements.txt -r requirements-dev.txt
PROCESSOR_KEY=k BOT_TOKEN=123456:TEST python -m app.server
pytest -q          # 42 tests
```

