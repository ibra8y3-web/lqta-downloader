"""SSRF guard. Every connection (including redirects) resolves the host and refuses private ranges."""
from __future__ import annotations

import asyncio
import ipaddress
import re
import socket
from urllib.parse import urlsplit

import aiohttp
from aiohttp.abc import AbstractResolver

from .errors import JobError

_BLOCKED_SUFFIXES = (".local", ".localhost", ".internal", ".lan", ".home", ".corp", ".intranet", ".private", ".home.arpa")


def ip_blocked(ip: str) -> bool:
    try:
        a = ipaddress.ip_address(ip.split("%")[0])
    except ValueError:
        return True
    if getattr(a, "ipv4_mapped", None):
        a = a.ipv4_mapped
    return not a.is_global or a.is_multicast


def validate_url(raw: str, allow_private: bool = False) -> str:
    raw = (raw or "").strip()
    if not raw or len(raw) > 2048:
        raise JobError("E_INVALID_URL", "bad length")
    try:
        u = urlsplit(raw)
        port = u.port
    except ValueError:
        raise JobError("E_INVALID_URL", "unparseable")
    if u.scheme not in ("http", "https") or not u.hostname:
        raise JobError("E_BLOCKED_URL", "scheme")
    if u.username or u.password:
        raise JobError("E_BLOCKED_URL", "credentials")
    if allow_private:
        return raw
    if port not in (None, 80, 443):
        raise JobError("E_BLOCKED_URL", "port")
    host = u.hostname.lower().rstrip(".")
    try:
        ipaddress.ip_address(host)
        if ip_blocked(host):
            raise JobError("E_BLOCKED_URL", "private address")
    except ValueError:
        if "." not in host or host.endswith(_BLOCKED_SUFFIXES) or re.fullmatch(r"[0-9a-fx.]+", host):  # also catches 0x7f.1 style IPv4 spellings
            raise JobError("E_BLOCKED_URL", "private host name")
    return raw


class SafeResolver(AbstractResolver):
    """Resolves at connect time so DNS rebinding cannot swap in a private address after validation."""

    def __init__(self, allow_private: bool = False):
        self.allow_private = allow_private

    async def resolve(self, host, port=0, family=socket.AF_INET):
        loop = asyncio.get_running_loop()
        try:
            infos = await loop.getaddrinfo(host, port, family=socket.AF_UNSPEC, type=socket.SOCK_STREAM)
        except socket.gaierror as e:
            raise OSError(f"dns failure for {host}") from e
        out = []
        for fam, _, _, _, sa in infos:
            ip = sa[0]
            if not self.allow_private and ip_blocked(ip):
                raise JobError("E_BLOCKED_URL", f"{host} resolves to a private address")
            out.append({"hostname": host, "host": ip, "port": port, "family": fam, "proto": 0, "flags": 0})
        if not out:
            raise OSError("no address")
        return out

    async def close(self):
        pass


# hosts behind a CDN answer aiohttp's default User-Agent with 403; a plain browser string is enough to be served
BROWSER_UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) "
              "Chrome/131.0.0.0 Safari/537.36")


def make_session(allow_private: bool, read_timeout: int) -> aiohttp.ClientSession:
    conn = aiohttp.TCPConnector(resolver=SafeResolver(allow_private), use_dns_cache=False)
    return aiohttp.ClientSession(connector=conn, trust_env=False,
                                 headers={"User-Agent": BROWSER_UA, "Accept": "*/*"},
                                 timeout=aiohttp.ClientTimeout(total=None, connect=20, sock_connect=20, sock_read=read_timeout))
