#!/usr/bin/env python3
"""vnc-type.py: type text read from stdin into a VNC console, holding Shift explicitly.

Usage:  print -rn -- "text" | vnc-type.py <port> [--enter] [--gb]
        (run with the vncdotool venv's python; see scripts/vnc-type-secret.sh)
        <port> is the number given to vnc-bridge.py: it names the bridge's Unix socket
        ~/.local/share/vmh000-xcpng/vnc/<port>.sock (no longer a TCP port, F8 2026-12-02).

Why: qemu's VNC server on XCP-ng turns each X keysym into a PC scancode for a US keyboard but does
NOT add Shift for upper-case letters or shifted symbols. `vncdo type 'TestAb12!?'` arrived in
Windows as `testab121/` (tested 2026-11-29). So for every character that needs Shift on a US layout,
this sends Shift-down, the unshifted key, Shift-up.
--gb: the guest uses the UK layout (the Windows guest here does). Keys are sent as US-keyboard positions, so the
characters that sit elsewhere on a UK keyboard are remapped (tested 2026-11-29): " is Shift+2,
@ is Shift+', # is the US backslash key, ~ is Shift+that key, \\ is the extra ISO key next to left
Shift (qemu sends it for keysym "less"), | is Shift+keysym "brokenbar" (Shift+"less" gives <,
because qemu then picks the comma key), £ is Shift+3.
The text is never printed or logged.
"""
import os
import stat
import sys
import time

from vncdotool import api

# Folder of vnc-bridge.py's console sockets (its SOCK_DIR; change both together). vncdotool opens a Unix socket
# when its server argument is the path of an existing file (seen in vncdotool 1.4.2).
SOCK_DIR = os.path.expanduser("~/.local/share/vmh000-xcpng/vnc")

# Shifted US-layout characters -> the key that produces them with Shift held.
SHIFTED = dict(zip('~!@#$%^&*()_+{}|:"<>?', "`1234567890-=[]\\;',./"))
# UK layout overrides: char -> (US-position key to press, hold Shift?)
GB = {'"': ('2', True), '@': ("'", True), '#': ('\\', False), '~': ('\\', True),
      '\\': ('<', False), '|': ('\u00a6', True), '£': ('3', True)}


def main():
    port = int(sys.argv[1])  # an int, as in vnc-bridge.py, so the socket name cannot carry a path
    sock = os.path.join(SOCK_DIR, f"{port}.sock")
    enter = "--enter" in sys.argv[2:]
    gb = "--gb" in sys.argv[2:]
    text = sys.stdin.read()
    # vncdotool treats a server path that does not exist as a host name and tries TCP to it: refuse first.
    try:
        is_sock = stat.S_ISSOCK(os.stat(sock).st_mode)
    except OSError:
        is_sock = False
    if not is_sock:
        sys.exit(f"vnc-type.py: no bridge socket {sock}: start vnc-bridge.py <vm> {port} first")
    c = api.connect(sock)
    try:
        for ch in text:
            if gb and ch in GB:
                key, shift = GB[ch]
                if shift:
                    c.keyDown("shift"); c.keyPress(key); c.keyUp("shift")
                else:
                    c.keyPress(key)
                time.sleep(0.05)
                continue
            base = ch.lower() if ch.isalpha() and ch.isupper() else SHIFTED.get(ch)
            if base is not None:
                c.keyDown("shift"); c.keyPress(base); c.keyUp("shift")
            else:
                c.keyPress(ch)
            time.sleep(0.05)  # pace keys so the guest never drops one
        if enter:
            c.keyPress("enter")
    finally:
        api.shutdown()
    print(f"typed {len(text)} characters" + (" + Enter" if enter else ""))


if __name__ == "__main__":
    main()
