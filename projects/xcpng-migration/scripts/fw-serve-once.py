#!/usr/bin/python3 -I
# fw-serve-once.py: serve ONE file over plain HTTP for one short window (a few GETs at most), for the iLO's InstallFromURI fetch (phase 13, firmware-apply.sh).
#
# Usage: /usr/bin/python3 -I fw-serve-once.py <file> <bind-address> <port> [<allowed-client-address>]
#   <port> 0 lets the system pick a free port.
#   Prints exactly one line on stdout once listening:  READY <port> /<32 hex>/<file name>
#   (the URL path is random: 128 bits from the system's random source, so nobody on the LAN can guess it).
#
# Behaviour (each rule is part of the contract firmware-apply.sh relies on):
#   - Up to MAX_GETS (5) GETs of the random path, from the allowed client when one is given, are answered; the server
#     exits as soon as the bytes it has sent cover the whole file. Changed 2026-12-10 after the first live run: the iLO
#     opened the download, closed it after 131072 bytes and reported "Firmware upgrade via web page failed"; with one
#     GET only, a second request (probably the iLO reading the header first and then fetching again) found nothing.
#     That cause is unproven: every request is now logged (Range, User-Agent, bytes sent) so the next run shows it.
#   - A single byte range (`Range: bytes=a-b` or `bytes=a-`) is answered 206 with Content-Range; several ranges, or a
#     range outside the file, get 416 (and count as a GET). Coverage of the file is the union of the bytes actually sent.
#   - Any other request (wrong path, wrong client, other methods) gets an error status and does NOT count. A HEAD of
#     the right path is answered with the headers only and does not count either.
#   - It exits after 600 s whatever happens (FW_SERVE_LIMIT, in seconds, may only shorten it; used by the tests), so a
#     fetch that never comes cannot leave a server running on the LAN.
#   - One request at a time, each connection limited to 120 s of silence. On top of that a hard alarm ends the process
#     at the deadline even in the middle of a transfer (a client trickling bytes would otherwise keep it alive): exit 2
#     if a GET had started, 3 if not.
#   - Exit status: 0 = every byte of the file was sent (in one GET or several); 2 = a GET started but the file was not
#     covered when the GETs ran out or the deadline passed (the iLO then has at most a partial image: its own signature
#     check refuses it, and firmware-apply.sh fails the job); 3 = the deadline passed without a GET; 1 = usage or file
#     error. Log lines go to stderr, one per event, control characters removed.
# Run it with -I (isolated mode) so nothing from the current directory or the environment is imported.
import http.server
import os
import secrets
import signal
import socket
import sys
import time

LIMIT_MAX = 600
MAX_GETS = 5          # GETs of the right path from the allowed client before the server gives up


def say(msg):
    """One log line on stderr, control characters replaced (the client's request line is not trusted)."""
    clean = "".join(ch if ch.isprintable() else "?" for ch in str(msg))[:300]
    print("fw-serve-once: " + clean, file=sys.stderr, flush=True)


def main(argv):
    if len(argv) not in (4, 5):
        say("usage: fw-serve-once.py <file> <bind-address> <port> [<allowed-client>]")
        return 1
    fname, bind, port_s = argv[1], argv[2], argv[3]
    allowed = argv[4] if len(argv) == 5 else None
    try:
        port = int(port_s)
        if not 0 <= port <= 65535:
            raise ValueError
    except ValueError:
        say("port must be a number from 0 to 65535")
        return 1
    try:
        size = os.path.getsize(fname)
        if not os.path.isfile(fname):
            raise OSError("not a regular file")
    except OSError as e:
        say("cannot read the file: %s" % e)
        return 1
    limit = LIMIT_MAX
    env_limit = os.environ.get("FW_SERVE_LIMIT", "")
    if env_limit.isdigit() and 0 < int(env_limit) < LIMIT_MAX:
        limit = int(env_limit)
    deadline = time.monotonic() + limit
    url_path = "/%s/%s" % (secrets.token_hex(16), os.path.basename(fname))
    state = {"served": False, "gets": 0, "covered": [], "done": False}

    class Handler(http.server.BaseHTTPRequestHandler):
        timeout = 120                      # seconds of silence before a connection is dropped
        server_version = "fw-serve-once"
        sys_version = ""

        def log_message(self, fmt, *args):  # route http.server's own log to our one-line stderr format
            say("%s %s" % (self.client_address[0], fmt % args))

        def _refuse(self, code):
            self.send_error(code)

        def _allowed(self):
            return allowed is None or self.client_address[0] == allowed

        def do_HEAD(self):
            if self.path != url_path or not self._allowed():
                return self._refuse(404 if self.path != url_path else 403)
            self.send_response(200)
            self.send_header("Content-Type", "application/octet-stream")
            self.send_header("Content-Length", str(size))
            self.end_headers()

        def _covered_all(self):
            """True when the union of the byte intervals sent so far is the whole file [0, size)."""
            end = 0
            for a, b in sorted(state["covered"]):
                if a > end:
                    return False
                end = max(end, b)
            return end >= size

        def _range(self):
            """(start, end_exclusive, partial) from a single 'bytes=a-b' or 'bytes=a-' Range header; None if unusable."""
            h = self.headers.get("Range")
            if h is None:
                return (0, size, False)
            h = h.strip()
            if not h.startswith("bytes=") or "," in h:
                return None
            a, _, b = h[6:].partition("-")
            if not (a.isascii() and a.isdigit()) or (b and not (b.isascii() and b.isdigit())):
                return None
            start = int(a)
            end = (int(b) + 1) if b else size
            end = min(end, size)
            if start >= size or end <= start:
                return None
            return (start, end, True)

        def do_GET(self):
            if self.path != url_path:
                return self._refuse(404)
            if not self._allowed():
                return self._refuse(403)
            if state["gets"] >= MAX_GETS:
                say("GET refused: %d GETs already served" % MAX_GETS)
                return self._refuse(429)
            state["gets"] += 1
            state["served"] = True
            ua = self.headers.get("User-Agent", "")
            say("GET %d of %d: Range %s, User-Agent %s" % (state["gets"], MAX_GETS, self.headers.get("Range", "none"), ua[:80] or "none"))
            r = self._range()
            if r is None:
                say("GET %d: unusable Range header, answered 416" % state["gets"])
                self.send_response(416)
                self.send_header("Content-Range", "bytes */%d" % size)
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            start, end, partial = r
            self.send_response(206 if partial else 200)
            self.send_header("Content-Type", "application/octet-stream")
            self.send_header("Content-Length", str(end - start))
            self.send_header("Accept-Ranges", "bytes")
            if partial:
                self.send_header("Content-Range", "bytes %d-%d/%d" % (start, end - 1, size))
            self.end_headers()
            sent = 0
            try:
                with open(fname, "rb") as f:
                    f.seek(start)
                    while start + sent < end:
                        chunk = f.read(min(65536, end - start - sent))
                        if not chunk:
                            break
                        self.wfile.write(chunk)
                        sent += len(chunk)
                self.wfile.flush()
            except OSError as e:
                say("GET %d: transfer broke after %d of %d bytes: %s" % (state["gets"], sent, end - start, e))
            if sent:
                state["covered"].append((start, start + sent))
            if sent == end - start:
                say("GET %d: sent bytes %d-%d (%d bytes)" % (state["gets"], start, end - 1, sent))
            if self._covered_all():
                state["done"] = True

        # Every other method is refused by BaseHTTPRequestHandler itself (501).

    try:
        srv = http.server.HTTPServer((bind, port), Handler)
    except OSError as e:
        say("cannot listen on %s port %s: %s" % (bind, port, e))
        return 1
    def hard_stop(signum, frame):
        say("hard deadline of %d s reached%s" % (limit, " during the transfer" if state["served"] else ""))
        os._exit(2 if state["served"] else 3)
    signal.signal(signal.SIGALRM, hard_stop)
    signal.alarm(limit + 1)                 # one second after the soft check below, so a clean miss exits 3 normally
    srv.timeout = 1                         # handle_request() returns every second so the deadline is checked
    print("READY %d %s" % (srv.server_address[1], url_path), flush=True)
    try:
        while not state["done"] and state["gets"] < MAX_GETS:
            if time.monotonic() >= deadline:
                say("deadline of %d s passed %s" % (limit, "with the file not fully sent" if state["served"] else "without the fetch"))
                return 2 if state["served"] else 3
            try:
                srv.handle_request()
            except (OSError, socket.timeout) as e:
                say("request error: %s" % e)
    finally:
        srv.server_close()
    if state["done"]:
        say("the whole file was sent (%d GET(s))" % state["gets"])
        return 0
    say("%d GETs served and the file was never fully sent" % state["gets"])
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv))
