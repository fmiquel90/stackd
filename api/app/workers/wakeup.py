"""Outbound calls to an on-demand pool's launcher (SPECS §7.6).

The wake-up URL is operator-supplied and points into the customer's account (an API Gateway stage).
In production it gets the notification targets' egress rules (§13): https, a public host, every
request pinned to the addresses one vetted DNS lookup returned, no redirects followed. Outside
production plain http and private hosts are accepted, for a launcher stub on the dev network.
"""

from __future__ import annotations

import re

import httpx

from app.config import get_settings
from app.crypto import decrypt
from app.models.worker import WorkerPool
from app.notifications.dispatcher import check_url_safe, check_url_syntax

_HTTP_TIMEOUT = 5.0
_ERROR_MAX = 200
# Sent as a header: printable ASCII only, so it can never smuggle a second header line.
API_KEY_RE = re.compile(r"^[\x21-\x7e]{1,1024}$")


def check_wakeup_url(url: str) -> str:
    """Absolute http(s), a host, no credentials, query or fragment (paths are appended to it);
    https and a public literal host in production. Raises ValueError."""
    try:
        parsed = httpx.URL(url)
    except httpx.InvalidURL as exc:
        raise ValueError(f"invalid url: {exc}") from exc
    if parsed.scheme not in ("http", "https"):
        raise ValueError("url must use the http or https scheme")
    if not parsed.host:
        raise ValueError("url must include a host")
    if parsed.userinfo:
        raise ValueError("url must not carry credentials")
    if parsed.query or parsed.fragment:
        raise ValueError("url must not carry a query string or a fragment")
    if get_settings().is_production:
        check_url_syntax(url)
    return url


def wakeup_api_key(pool: WorkerPool) -> str:
    assert pool.wakeup_api_key_enc is not None
    return decrypt(pool.wakeup_api_key_enc)


async def wakeup_request(method: str, base_url: str, path: str, api_key: str) -> httpx.Response:
    """`method {base_url}{path}` with the launcher's `x-api-key`, 5 s, redirects not followed.

    In production the URL is re-vetted now (DNS may have changed since it was saved) and the
    request goes to the vetted addresses only, Host/SNI/certificate kept on the hostname — the
    notification delivery's DNS-rebinding guard (`deliver`)."""
    url = httpx.URL(base_url.rstrip("/") + path)
    headers = {"x-api-key": api_key}
    async with httpx.AsyncClient(
        transport=httpx.AsyncHTTPTransport(), timeout=_HTTP_TIMEOUT, follow_redirects=False
    ) as http:
        if not get_settings().is_production:
            return await http.request(method, url, headers=headers)
        _, addrs = await check_url_safe(str(url))
        headers["Host"] = url.netloc.decode("ascii")
        extensions = {"sni_hostname": url.raw_host.decode("ascii")}
        error: Exception = ValueError(f"url host {url.host!r} does not resolve")
        for addr in addrs:
            try:
                return await http.request(
                    method, url.copy_with(host=str(addr)), headers=headers, extensions=extensions
                )
            except (httpx.ConnectError, httpx.ConnectTimeout) as exc:
                error = exc  # unreachable — try the host's next vetted address
        raise error


def _short(exc: Exception) -> str:
    text = str(exc) or type(exc).__name__
    return text if len(text) <= _ERROR_MAX else text[: _ERROR_MAX - 1] + "…"


async def probe(pool: WorkerPool) -> dict[str, object]:
    """`GET {wakeup_url}/probe` with the key: does the launcher answer and accept the key? Starts
    nothing. Never returns the response body, nor the key."""
    assert pool.wakeup_url is not None
    try:
        resp = await wakeup_request("GET", pool.wakeup_url, "/probe", wakeup_api_key(pool))
    except Exception as exc:  # external endpoint — its failure is the probe's answer
        return {"ok": False, "status": None, "error": _short(exc)}
    if resp.is_success:
        return {"ok": True, "status": resp.status_code, "error": None}
    if resp.is_redirect:
        return {"ok": False, "status": resp.status_code, "error": "redirect not followed"}
    return {"ok": False, "status": resp.status_code, "error": f"HTTP {resp.status_code}"}
