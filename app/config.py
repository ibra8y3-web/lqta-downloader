from __future__ import annotations

import os
from dataclasses import dataclass, field

TG_UPLOAD_LIMIT = 50 * 1024 * 1024


@dataclass(frozen=True)
class Settings:
    processor_key: str = field(default="", repr=False)
    bot_token: str = field(default="", repr=False)
    telegram_api_base: str = "https://api.telegram.org"
    callback_allowed_prefix: str = ""  # e.g. https://lqta.example.workers.dev/ ; empty = any https URL
    temp_dir: str = "/tmp/lqta-processor"
    max_bytes: int = TG_UPLOAD_LIMIT
    concurrency: int = 1
    read_timeout: int = 60
    ffmpeg_path: str = "ffmpeg"
    ffprobe_path: str = "ffprobe"
    ffmpeg_timeout: int = 600
    ytdlp_cookies_file: str = ""   # optional: a cookies.txt exported from a signed-in account
    allow_private_networks: bool = False  # tests only
    allow_insecure_callbacks: bool = False  # tests only (http callback URL)
    result_cache_seconds: int = 3600
    temp_max_age_seconds: int = 3600
    port: int = 8080

    @classmethod
    def from_env(cls, e=None) -> "Settings":
        e = os.environ if e is None else e
        return cls(
            processor_key=e.get("PROCESSOR_KEY", ""),
            bot_token=e.get("BOT_TOKEN", ""),
            telegram_api_base=e.get("TELEGRAM_API_BASE", "https://api.telegram.org").rstrip("/"),
            callback_allowed_prefix=e.get("CALLBACK_ALLOWED_PREFIX", ""),
            temp_dir=e.get("TEMP_DIR", "/tmp/lqta-processor"),
            max_bytes=min(int(e.get("MAX_BYTES", TG_UPLOAD_LIMIT)), TG_UPLOAD_LIMIT),
            concurrency=max(1, int(e.get("CONCURRENCY", "1"))),
            read_timeout=int(e.get("READ_TIMEOUT", "60")),
            ffmpeg_path=e.get("FFMPEG_PATH", "ffmpeg"),
            ffprobe_path=e.get("FFPROBE_PATH", "ffprobe"),
            ffmpeg_timeout=int(e.get("FFMPEG_TIMEOUT", "600")),
            ytdlp_cookies_file=e.get("YTDLP_COOKIES_FILE", ""),
            allow_private_networks=e.get("ALLOW_PRIVATE_NETWORKS", "").lower() in {"1", "true"},
            port=int(e.get("PORT", "8080")),
        )

