# /// script
# requires-python = ">=3.11"
# dependencies = ["modal==1.5.0"]
# ///
"""Modal's own program, also where the internet is reached through a proxy, as in an agent's VM: Modal ignores HTTPS_PROXY, and would only say after
a minute that it can't connect. Run with its arguments (setup.ts: `token new`), or imported by image.py. Without a proxy it changes nothing."""
import asyncio
import base64
import os
import ssl
from urllib.parse import unquote, urlsplit
from urllib.request import getproxies, proxy_bypass

from grpclib.client import Channel


async def tunnel(proxy: str, host: str, port: int):
    """A connection to the host, by CONNECT. What goes through it is encrypted between here and the host."""
    at = urlsplit(proxy if "://" in proxy else f"http://{proxy}")
    if at.scheme != "http":
        raise ConnectionError(f"Can't use a proxy of the kind {at.scheme}")
    reader, writer = await asyncio.open_connection(at.hostname, at.port or 80)
    login = f"{unquote(at.username)}:{unquote(at.password or '')}" if at.username else ""
    auth = f"Proxy-Authorization: Basic {base64.b64encode(login.encode()).decode()}\r\n" if login else ""
    writer.write(f"CONNECT {host}:{port} HTTP/1.1\r\nHost: {host}:{port}\r\n{auth}\r\n".encode())
    answer = (await reader.readuntil(b"\r\n\r\n")).split(b"\r\n")[0].decode("latin-1")
    if answer.split(" ")[1:2] != ["200"]:
        writer.close()
        raise SystemExit(f"The proxy did not let this machine reach {host}: {answer}")
    sock = writer.get_extra_info("socket").dup()
    writer.close()
    return sock


direct = Channel._create_connection


async def connect(self):
    proxy = getproxies().get("https") or getproxies().get("all")
    if not proxy or not self._host or not self._ssl or proxy_bypass(self._host):
        return await direct(self)
    for name in ("SSL_CERT_FILE", "REQUESTS_CA_BUNDLE", "NODE_EXTRA_CA_CERTS"):  # what this machine trusts besides, such as the proxy's own
        if os.path.isfile(os.environ.get(name, "")):
            self._ssl.load_verify_locations(os.environ[name])
    for path in (ssl.get_default_verify_paths().openssl_cafile, "/etc/ssl/certs/ca-certificates.crt"):
        if os.path.isfile(path):
            self._ssl.load_verify_locations(path)
    sock = await tunnel(proxy, self._host, self._port)
    _, protocol = await self._loop.create_connection(self._protocol_factory, sock=sock, ssl=self._ssl, server_hostname=self._host)
    return protocol


Channel._create_connection = connect

if __name__ == "__main__":
    from modal.__main__ import main

    main()
