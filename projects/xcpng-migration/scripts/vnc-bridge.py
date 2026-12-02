#!/usr/bin/env python3
"""vnc-bridge.py: expose an XCP-ng VM's graphical console (VNC/RFB) on a local Unix socket of the Mac.

Usage:  vnc-bridge.py <vm-name-label> [port, default 5901]
Then:   vncdo -s ~/.local/share/vmh000-xcpng/vnc/5901.sock capture shot.png   (or vnc-type.py 5901)
The "port" is no longer a TCP port: it only names the socket <port>.sock, so vnc-type.py and
vnc-type-secret.sh keep taking the same number. A viewer must be able to open a Unix socket path.

Why it exists: qemu on dom0 serves each HVM guest's console on a Unix socket,
/var/run/xen/vnc-<domid>, but dom0's sshd has AllowStreamLocalForwarding=no and dom0 has
neither socat nor nc. So for every VNC client that connects locally, this script starts
`ssh root@<SITE_DOM0> python3 -c <relay>` (address from ../site.conf) and copies bytes both ways; the small relay on dom0
joins its stdin/stdout to the Unix socket. The dom-id is looked up once at start, so restart
this bridge after the VM reboots (the domain id changes).

Runs until killed (Ctrl+C). No credentials involved: SSH uses the agent key ~/.ssh/vmh000_xcpng_ed25519.

Who can connect (F8, 2026-12-02): the console behind the relay asks for no password, so whoever reaches the
listener gets the VM's keyboard, mouse and screen. It used to be a TCP port on the loopback address, which
Docker Desktop containers (through host.docker.internal) and other macOS accounts can reach too. It is now a
Unix socket in ~/.local/share/vmh000-xcpng/vnc, a folder of this user's own with mode 0700, so only this user's
processes can open it; the socket file itself is 0600.
"""
import fcntl
import os
import socket
import stat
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


# Folder of the console sockets, one per running bridge, named <port>.sock. vnc-type.py builds the same path from
# the same number: change both together. The state folder above it is readable by every account, so this
# subfolder, mode 0700, is what keeps other users out; Docker containers reach Mac loopback TCP ports, not it.
SOCK_DIR = os.path.expanduser("~/.local/share/vmh000-xcpng/vnc")


def listen_unix(sock_dir: str, port: int):
    """Listen on <sock_dir>/<port>.sock, a Unix socket only this user can open (F8).

    sock_dir: folder of the sockets; created 0700 if missing, refused unless it is a real folder (not a symlink)
              owned by this user with no group or other permission bits.
    port:     the bridge's number (an int, so it cannot carry a path); it names <port>.sock and <port>.lock.
    Returns (listening socket, socket path, lock fd). The lock fd must stay open for the life of the bridge: it holds
    an flock on <port>.lock, so a second bridge on the same number exits instead of taking the name over. A socket
    file left by a killed bridge (pkill sends SIGTERM, which skips any clean-up) is removed once the lock is won;
    liveness is never tested by connecting, because every accepted connection opens a root SSH session to dom0.
    Exits with a message when a check above fails (a plain file in the folder's place makes makedirs raise instead).
    """
    os.makedirs(sock_dir, mode=0o700, exist_ok=True)
    st = os.lstat(sock_dir)
    if not stat.S_ISDIR(st.st_mode) or st.st_uid != os.getuid() or st.st_mode & 0o077:
        sys.exit(f"vnc-bridge.py: {sock_dir} must be a folder of your own with mode 0700: fix or remove it")
    path = os.path.join(sock_dir, f"{port}.sock")
    # macOS holds at most 103 bytes in sun_path; vncdotool splits its server argument on ":", so a path holding
    # one would be read as host:display by vncdo and vnc-type.py.
    if len(os.fsencode(path)) > 103 or ":" in path:
        sys.exit(f"vnc-bridge.py: socket path {path} is too long or holds ':'")
    lock = os.open(os.path.join(sock_dir, f"{port}.lock"), os.O_RDWR | os.O_CREAT, 0o600)
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        sys.exit(f"vnc-bridge.py: a bridge on {port} is already running")
    try:
        old = os.lstat(path)
    except FileNotFoundError:
        pass
    else:
        if not stat.S_ISSOCK(old.st_mode):
            sys.exit(f"vnc-bridge.py: {path} exists and is not a socket: remove it")
        os.unlink(path)  # stale: we hold the lock, so no bridge is serving it
    ls = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    # bind() creates the socket file with the umask applied: 0177 makes it 0600. No other thread runs yet, so
    # changing the process-wide umask for this one call is safe.
    mask = os.umask(0o177)
    try:
        ls.bind(path)
    finally:
        os.umask(mask)
    ls.listen(4)
    return ls, path, lock


def main():
    vm = sys.argv[1]
    port = int(sys.argv[2]) if len(sys.argv) > 2 else 5901
    path = f"/var/run/xen/vnc-{domid(vm)}"
    ls, sock, _lock = listen_unix(SOCK_DIR, port)  # _lock stays open (and locked) until the process ends
    print(f"bridge for {vm} ({path}) on {sock}", flush=True)
    while True:
        c, _ = ls.accept()
        threading.Thread(target=serve, args=(c, path), daemon=True).start()


if __name__ == "__main__":
    main()
