#!/usr/bin/python3 -I
"""Native messaging host: forwards beat frames from the Chrome extension to the
GNOME pill's socket ($XDG_RUNTIME_DIR/ytmusic-pill.sock), one JSON per line.
Beat numbers and small video frames pass through here; nothing is stored."""
import json
import os
import socket
import struct
import sys
import time

SOCK = os.path.join(os.environ.get("XDG_RUNTIME_DIR") or f"/run/user/{os.getuid()}", "ytmusic-pill.sock")


def read_message(stream):
    head = stream.read(4)
    if len(head) < 4:
        return None
    (length,) = struct.unpack("<I", head)
    if length > 1048576:
        return None
    return stream.read(length)


def main():
    stdin = sys.stdin.buffer
    conn = None
    retry_at = 0.0
    while True:
        raw = read_message(stdin)
        if raw is None:
            break                                   # Chrome closed us
        try:
            msg = json.loads(raw)
        except ValueError:
            continue
        line = (json.dumps(msg, separators=(",", ":")) + "\n").encode()
        if conn is None and time.monotonic() >= retry_at:
            try:
                conn = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
                conn.connect(SOCK)
            except OSError:
                conn = None
                retry_at = time.monotonic() + 2.0   # pill not running yet
        if conn is not None:
            try:
                conn.sendall(line)
            except OSError:
                conn.close()
                conn = None
                retry_at = time.monotonic() + 1.0


if __name__ == "__main__":
    main()
