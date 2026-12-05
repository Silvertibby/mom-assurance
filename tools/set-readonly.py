#!/usr/bin/env python3
"""Put one Home Assistant user in the built-in read-only group (system-read-only).

This does not hide entities from them. It does stop them from controlling
entities (arm/disarm, open the garage, etc.) from the app, the HA UI, or the API.

Uses a long-lived token from the environment (HA_TOKEN). Never prints it.
Does not edit .storage files.

  HA_URL=http://127.0.0.1:8123 HA_TOKEN=... python3 tools/set-readonly.py --user-id ID
  HA_URL=http://127.0.0.1:8123 HA_TOKEN=... python3 tools/set-readonly.py --username mom
  HA_URL=... HA_TOKEN=... python3 tools/set-readonly.py --list
"""
from __future__ import annotations

import argparse, base64, json, os, socket, ssl, sys, urllib.parse


class _WS:
    def __init__(self, sock, leftover=b""):
        self.sock = sock
        self.buf = leftover

    def _read(self, n):
        while len(self.buf) < n:
            chunk = self.sock.recv(4096)
            if not chunk:
                raise RuntimeError("connection closed")
            self.buf += chunk
        out, self.buf = self.buf[:n], self.buf[n:]
        return out

    def recv_text(self) -> dict:
        while True:
            hdr = self._read(2)
            opcode, length = hdr[0] & 0x0F, hdr[1] & 0x7F
            if length == 126:
                length = int.from_bytes(self._read(2), "big")
            elif length == 127:
                length = int.from_bytes(self._read(8), "big")
            data = self._read(length)
            if opcode == 0x1:
                return json.loads(data.decode())
            if opcode == 0x8:
                raise RuntimeError("connection closed")
            # ignore ping/pong/binary

    def send_text(self, obj) -> None:
        raw = json.dumps(obj).encode()
        frame = bytearray([0x81])
        n, mask = len(raw), os.urandom(4)
        if n < 126:
            frame.append(0x80 | n)
        elif n < 65536:
            frame.append(0x80 | 126)
            frame.extend(n.to_bytes(2, "big"))
        else:
            frame.append(0x80 | 127)
            frame.extend(n.to_bytes(8, "big"))
        frame.extend(mask)
        frame.extend(b ^ mask[i % 4] for i, b in enumerate(raw))
        self.sock.sendall(frame)

    def close(self):
        try:
            self.sock.close()
        except Exception:
            pass


def _connect(url: str) -> _WS:
    u = urllib.parse.urlparse(url)
    host, port = u.hostname, u.port
    if port is None:
        port = 443 if u.scheme in ("https", "wss") else 80
    path = u.path or "/api/websocket"
    raw = socket.create_connection((host, port), timeout=15)
    sock = ssl.create_default_context().wrap_socket(raw, server_hostname=host) if u.scheme in ("https", "wss") else raw
    key = base64.b64encode(os.urandom(16)).decode()
    req = (
        f"GET {path} HTTP/1.1\r\n"
        f"Host: {host}:{port}\r\n"
        "Upgrade: websocket\r\nConnection: Upgrade\r\n"
        f"Sec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n"
    )
    sock.sendall(req.encode())
    buf = b""
    while b"\r\n\r\n" not in buf:
        chunk = sock.recv(4096)
        if not chunk:
            raise RuntimeError("websocket handshake failed")
        buf += chunk
    _, leftover = buf.split(b"\r\n\r\n", 1)
    return _WS(sock, leftover)


def ws_call(http_url: str, token: str, payload: dict):
    u = urllib.parse.urlparse(http_url)
    scheme = "wss" if u.scheme == "https" else "ws"
    ws = _connect(f"{scheme}://{u.netloc}/api/websocket")
    try:
        hello = ws.recv_text()
        if hello.get("type") != "auth_required":
            raise RuntimeError("unexpected hello")
        ws.send_text({"type": "auth", "access_token": token})
        auth = ws.recv_text()
        if auth.get("type") != "auth_ok":
            raise RuntimeError("auth failed")
        ws.send_text({"id": 1, **payload})
        while True:
            m = ws.recv_text()
            if m.get("id") == 1:
                if not m.get("success"):
                    err = (m.get("error") or {}).get("message") or "request failed"
                    raise RuntimeError(err)
                return m.get("result")
    finally:
        ws.close()


def show(u: dict) -> None:
    groups = ",".join(u.get("group_ids") or [])
    flags = []
    if u.get("is_owner"):
        flags.append("owner")
    if u.get("is_admin"):
        flags.append("admin")
    if u.get("local_only"):
        flags.append("local-only")
    if u.get("system_generated"):
        flags.append("system")
    extra = (" [" + ", ".join(flags) + "]") if flags else ""
    login = u.get("username") or "—"
    print(f"{u.get('id')}\t{login}\t{u.get('name')}\t{groups}{extra}")


def main() -> int:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--user-id")
    p.add_argument("--username")
    p.add_argument("--list", action="store_true", help="list users and exit")
    args = p.parse_args()
    token = os.environ.get("HA_TOKEN") or ""
    if not token:
        sys.stderr.write("Set HA_TOKEN to a long-lived access token (Profile → Security).\n")
        return 2
    url = os.environ.get("HA_URL", "http://127.0.0.1:8123").rstrip("/")
    users = ws_call(url, token, {"type": "config/auth/list"})
    if args.list or not (args.user_id or args.username):
        for u in users:
            if not u.get("system_generated"):
                show(u)
        if not (args.user_id or args.username):
            return 0

    target = None
    for u in users:
        if args.user_id and u.get("id") == args.user_id:
            target = u
            break
        if args.username and (u.get("username") or "").lower() == args.username.strip().lower():
            target = u
            break
    if not target:
        sys.stderr.write("User not found.\n")
        return 1
    if target.get("is_owner") or target.get("system_generated"):
        sys.stderr.write("Refusing to change the owner or a system user.\n")
        return 1
    groups = target.get("group_ids") or []
    if groups == ["system-read-only"]:
        print("Already read-only:")
        show(target)
        return 0
    ws_call(url, token, {
        "type": "config/auth/update",
        "user_id": target["id"],
        "group_ids": ["system-read-only"],
    })
    print("Updated to read-only:")
    for u in ws_call(url, token, {"type": "config/auth/list"}):
        if u.get("id") == target["id"]:
            show(u)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
