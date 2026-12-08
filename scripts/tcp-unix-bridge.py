#!/usr/bin/env python3
"""Byte-level bridge between 127.0.0.1 TCP and AF_UNIX.

Modes:
  python3 tcp-unix-bridge.py unix PATH HOST PORT
      Listen on AF_UNIX PATH, forward to HOST:PORT (owner exports
      bundled listeners to a shared data-dir socket).
  python3 tcp-unix-bridge.py tcp PATH
      Listen on 127.0.0.1:0, print "PORT <n>" on stdout, forward to
      unix PATH (an adapter in another netns uses this to reach the
      shared socket with a normal ws://127.0.0.1:n client).

Do not inherit acde-listen.js; this is unhooked python3.
"""
from __future__ import annotations

import os
import select
import socket
import sys
import threading


def splice(a: socket.socket, b: socket.socket) -> None:
    try:
        while True:
            r, _, _ = select.select([a, b], [], [], 60)
            if not r:
                continue
            for src, dst in ((a, b), (b, a)):
                if src not in r:
                    continue
                try:
                    data = src.recv(65536)
                except OSError:
                    return
                if not data:
                    return
                try:
                    dst.sendall(data)
                except OSError:
                    return
    finally:
        for s in (a, b):
            try:
                s.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
            try:
                s.close()
            except OSError:
                pass


def handle_to_tcp(client: socket.socket, host: str, port: int) -> None:
    upstream = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    try:
        upstream.settimeout(10)
        upstream.connect((host, port))
        upstream.settimeout(None)
        client.settimeout(None)
        splice(client, upstream)
    except OSError:
        try:
            client.close()
        except OSError:
            pass
        try:
            upstream.close()
        except OSError:
            pass


def handle_to_unix(client: socket.socket, path: str) -> None:
    upstream = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    try:
        upstream.settimeout(10)
        upstream.connect(path)
        upstream.settimeout(None)
        client.settimeout(None)
        splice(client, upstream)
    except OSError:
        try:
            client.close()
        except OSError:
            pass
        try:
            upstream.close()
        except OSError:
            pass


def serve_unix(path: str, host: str, port: int) -> None:
    if os.path.exists(path):
        os.unlink(path)
    os.makedirs(os.path.dirname(path) or '.', exist_ok=True)
    srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    srv.bind(path)
    os.chmod(path, 0o600)
    srv.listen(128)
    print(f'bridging {path} -> {host}:{port}', flush=True)
    while True:
        client, _ = srv.accept()
        threading.Thread(target=handle_to_tcp, args=(client, host, port), daemon=True).start()


def serve_tcp(path: str) -> None:
    srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    srv.bind(('127.0.0.1', 0))
    port = srv.getsockname()[1]
    srv.listen(128)
    print(f'PORT {port}', flush=True)
    print(f'bridging 127.0.0.1:{port} -> {path}', flush=True)
    while True:
        client, _ = srv.accept()
        threading.Thread(target=handle_to_unix, args=(client, path), daemon=True).start()


def main() -> int:
    if len(sys.argv) >= 2 and sys.argv[1] == 'tcp':
        if len(sys.argv) != 3:
            print('usage: tcp-unix-bridge.py tcp SOCKET_PATH', file=sys.stderr)
            return 2
        serve_tcp(sys.argv[2])
        return 0
    if len(sys.argv) >= 2 and sys.argv[1] == 'unix':
        if len(sys.argv) != 5:
            print('usage: tcp-unix-bridge.py unix SOCKET_PATH HOST PORT', file=sys.stderr)
            return 2
        serve_unix(sys.argv[2], sys.argv[3], int(sys.argv[4]))
        return 0
    # Back-compat: SOCKET_PATH HOST PORT
    if len(sys.argv) == 4:
        serve_unix(sys.argv[1], sys.argv[2], int(sys.argv[3]))
        return 0
    print('usage: tcp-unix-bridge.py unix SOCKET_PATH HOST PORT | tcp SOCKET_PATH', file=sys.stderr)
    return 2


if __name__ == '__main__':
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        sys.exit(0)
