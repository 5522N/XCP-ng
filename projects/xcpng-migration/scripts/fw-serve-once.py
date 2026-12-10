#!/usr/bin/python3 -I
# fw-serve-once.py: serve ONE file ONCE over plain HTTP, for the iLO's InstallFromURI fetch (phase 13, firmware-apply.sh).
#
# Usage: /usr/bin/python3 -I fw-serve-once.py <file> <bind-address> <port> [<allowed-client-address>]
#   <port> 0 lets the system pick a free port.
#   Prints exactly one line on stdout once listening:  READY <port> /<32 hex>/<file name>
#   (the URL path is random: 128 bits from the system's random source, so nobody on the LAN can guess it).
#
# Behaviour (each rule is part of the contract firmware-apply.sh relies on):
#   - Exactly one GET of the random path, from the allowed client when one is given, is answered with the file's bytes;
#     the server then exits. Any other request (wrong path, wrong client, other methods) gets an error status and does
#     NOT count. A HEAD of the right path is answered with the headers only and does not count either (some clients
#     probe first; probably not the iLO, but harmless).
#   - It exits after 600 s whatever happens (FW_SERVE_LIMIT, in seconds, may only shorten it; used by the tests), so a
#     fetch that never comes cannot leave a server running on the LAN.
#   - One request at a time, each connection limited to 120 s of silence. On top of that a hard alarm ends the process
#     at the deadline even in the middle of a transfer (a client trickling bytes would otherwise keep it alive): exit 2
#     if the GET had started, 3 if not.
#   - Exit status: 0 = the file was sent whole; 2 = the one GET started but the transfer broke (the iLO then has a
#     partial image: its own signature check refuses it, and firmware-apply.sh fails the job); 3 = the deadline passed
#     without the GET; 1 = usage or file error. Log lines go to stderr, one per event, control characters removed.
# Run it with -I (isolated mode) so nothing from the current directory or the environment is imported.
import http.server
import os
import secrets
import signal
import socket
import sys
import time

LIMIT_MAX = 600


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
    state = {"served": False, "broken": False}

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

        def do_GET(self):
            if self.path != url_path:
                return self._refuse(404)
            if not self._allowed():
                return self._refuse(403)
            state["served"] = True          # this GET is the one: whatever happens next, the server stops after it
            self.send_response(200)
            self.send_header("Content-Type", "application/octet-stream")
            self.send_header("Content-Length", str(size))
            self.end_headers()
            sent = 0
            try:
                with open(fname, "rb") as f:
                    while True:
                        chunk = f.read(65536)
                        if not chunk:
                            break
                        self.wfile.write(chunk)
                        sent += len(chunk)
                self.wfile.flush()
            except OSError as e:
                state["broken"] = True
                say("transfer broke after %d of %d bytes: %s" % (sent, size, e))
                return
            if sent != size:
                state["broken"] = True
            say("sent %d of %d bytes" % (sent, size))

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
        while not state["served"]:
            if time.monotonic() >= deadline:
                say("deadline of %d s passed without the fetch" % limit)
                return 3
            try:
                srv.handle_request()
            except (OSError, socket.timeout) as e:
                say("request error: %s" % e)
    finally:
        srv.server_close()
    return 2 if state["broken"] else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
