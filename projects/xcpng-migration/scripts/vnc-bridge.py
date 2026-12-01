#!/usr/bin/env python3
"""vnc-bridge.py: expose an XCP-ng VM's graphical console (VNC/RFB) on a local TCP port of the Mac.

Usage:  vnc-bridge.py <vm-name-label> [local-port, default 5901]
Then:   vncdo -s 127.0.0.1::5901 capture shot.png      (or any VNC viewer on 127.0.0.1:5901)

Why it exists: qemu on dom0 serves each HVM guest's console on a Unix socket,
/var/run/xen/vnc-<domid>, but dom0's sshd has AllowStreamLocalForwarding=no and dom0 has
neither socat nor nc. So for every VNC client that connects locally, this script starts
`ssh root@<SITE_DOM0> python3 -c <relay>` (address from ../site.conf) and copies bytes both ways; the small relay on dom0
joins its stdin/stdout to the Unix socket. The dom-id is looked up once at start, so restart
this bridge after the VM reboots (the domain id changes).

Runs until killed (Ctrl+C). Listens on 127.0.0.1 only. No credentials involved: SSH uses the
agent key ~/.ssh/vmh000_xcpng_ed25519.
"""
import os
import socket
import subprocess
import sys
import threading



def site_value(key):
    """Read one SITE_* value from ../site.conf (the file scripts/site.sh reads; the environment wins).

    The file is parsed as KEY=value lines, never executed. Exits with a message if it or the key is missing.
    """
    if os.environ.get(key):
        return os.environ[key]
    conf = os.environ.get("SITE_CONF") or os.path.join(os.path.dirname(os.path.realpath(__file__)), "..", "site.conf")
    try:
        with open(conf, encoding="utf-8") as f:
            found = []
            for line in f:
                k, sep, v = line.strip().partition("=")
                if sep and k == key:
                    v = v.strip()
                    if len(v) >= 2 and v[0] == v[-1] == '"':
                        v = v[1:-1]
                    found.append(v)
        # A key given twice is refused, as scripts/site.sh refuses it (H16, 2026-12-01): this reader took the first
        # value and the broker's reader the last, so the console bridge could reach another machine than the broker.
        if len(found) > 1:
            sys.exit(f"vnc-bridge.py: {key} appears more than once in {conf}: keep one line")
        if found and found[0]:
            return found[0]
    except OSError as e:
        sys.exit(f"vnc-bridge.py: cannot read {conf}: {e.strerror} (copy site.conf.example to site.conf)")
    sys.exit(f"vnc-bridge.py: {key} missing or empty in {conf}")


HOST = "root@" + site_value("SITE_DOM0")
KEY = os.path.expanduser("~/.ssh/vmh000_xcpng_ed25519")
SSH = ["ssh", "-o", "BatchMode=yes", "-i", KEY, HOST]

# The relay that runs on dom0 (Python 3.6 there): stdin -> socket, socket -> stdout.
RELAY = r"""
import os, select, socket, sys
s = socket.socket(socket.AF_UNIX); s.connect(sys.argv[1])
while True:
    r, _, _ = select.select([0, s], [], [])
    if 0 in r:
        d = os.read(0, 65536)
        if not d: break
        s.sendall(d)
    if s in r:
        d = s.recv(65536)
        if not d: break
        os.write(1, d)
"""


def domid(vm: str) -> str:
    """Return the running domain id of the VM, or exit if it is not running."""
    # sh_quote: a name with a single quote broke the remote command (E134); ssh hands this line to dom0's shell.
    out = subprocess.run(SSH + [f"xe vm-list name-label={sh_quote(vm)} power-state=running params=dom-id --minimal"],
                         capture_output=True, text=True).stdout.strip()
    if not out or out == "-1":
        sys.exit(f"{vm} is not running")
    return out


def pump(src, dst):
    """Copy bytes from a readable file/socket to a writable one until EOF, then close dst's write side."""
    try:
        while True:
            d = src.recv(65536) if isinstance(src, socket.socket) else os.read(src.fileno(), 65536)
            if not d:
                break
            if isinstance(dst, socket.socket):
                dst.sendall(d)
            else:
                # unbuffered pipe (bufsize=0): a raw write may be partial, so loop until all is sent
                while d:
                    d = d[os.write(dst.fileno(), d):]
    except OSError:
        pass
    finally:
        try:
            dst.shutdown(socket.SHUT_WR) if isinstance(dst, socket.socket) else dst.close()
        except OSError:
            pass


def serve(conn, sock_path):
    """One VNC client: spawn an SSH relay and shuttle bytes in both directions."""
    p = subprocess.Popen(SSH + [f"python3 -c {sh_quote(RELAY)} {sock_path}"],
                         stdin=subprocess.PIPE, stdout=subprocess.PIPE, bufsize=0)
    t = threading.Thread(target=pump, args=(conn, p.stdin), daemon=True); t.start()
    pump(p.stdout, conn)
    # terminate() alone left one defunct ssh process per client for the life of the bridge (E134): reap it, and
    # kill it if it does not go within 5 s.
    p.terminate()
    try:
        p.wait(timeout=5)
    except subprocess.TimeoutExpired:
        p.kill()
        p.wait()
    conn.close()


def sh_quote(s: str) -> str:
    """Single-quote a string for the remote shell."""
    return "'" + s.replace("'", "'\\''") + "'"


def main():
    vm = sys.argv[1]
    port = int(sys.argv[2]) if len(sys.argv) > 2 else 5901
    path = f"/var/run/xen/vnc-{domid(vm)}"
    ls = socket.socket(); ls.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    ls.bind(("127.0.0.1", port)); ls.listen(4)
    print(f"bridge for {vm} ({path}) on 127.0.0.1:{port}", flush=True)
    while True:
        c, _ = ls.accept()
        threading.Thread(target=serve, args=(c, path), daemon=True).start()


if __name__ == "__main__":
    main()
