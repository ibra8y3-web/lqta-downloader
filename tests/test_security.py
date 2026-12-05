import pytest

from app.errors import JobError
from app.security import SafeResolver, ip_blocked, validate_url


@pytest.mark.parametrize("u", ["http://127.0.0.1/x", "http://localhost/x", "http://10.0.0.5/a", "http://192.168.1.1/", "http://169.254.169.254/latest/meta-data",
                               "http://[::1]/", "http://[::ffff:127.0.0.1]/", "file:///etc/passwd", "ftp://example.com/a", "https://user:pw@example.com/",
                               "https://example.com:8443/x", "http://intranet/x", "http://printer.local/x", "http://metadata.google.internal/", "http://0x7f.1/",
                               "http://2130706433/"])
def test_blocked(u):
    with pytest.raises(JobError):
        validate_url(u)


def test_public_ok():
    assert validate_url("https://example.com/a.pdf")


def test_ip_blocked_cases():
    assert ip_blocked("100.64.0.1") and ip_blocked("fe80::1") and ip_blocked("fc00::1") and not ip_blocked("8.8.8.8")


async def test_resolver_blocks_private_resolution():
    with pytest.raises(JobError):
        await SafeResolver(False).resolve("localhost", 80)

