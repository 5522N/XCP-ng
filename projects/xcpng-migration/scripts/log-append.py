#!/usr/bin/env python3
"""log-append.py: add one entry to the project's LOG.md in the right place.

Usage: python3 -I log-append.py <LOG.md> <YYYY-MM-DD> < entry-text

LOG.md is grouped under "## YYYY-MM-DD" headings, and a day's section may end with reference
material (the "### Verified file hashes" table under 2026-11-29). An entry therefore goes at the end
of that day's running entries: before the first "### " sub-heading of the section, else before the
next "## " heading, else at the end of the file. A missing day heading is added at the end.
Written for scripts/patch-monthly.sh (automatic runs) so its summaries read in time order.

One call writes ONE entry, one paragraph (security finding F07, 2026-12-01; refined after review). The entry text
can come from a less trusted caller (the broker logs a plan's deny reason, which the agent container supplies), and
both this script and the broker's reader (recentEntries in broker.ts) treat a blank line as the end of an entry and a
"## " line as a new day. So every line break other than LF (CRLF, CR, VT, FF, NEL, U+2028/U+2029) becomes LF, every
other control character (tab included) becomes a space, blank and whitespace-only lines are dropped, and any line
that would start with "#" (a heading) gets a backslash in front ("\\#" shows as a plain "#" in Markdown). Single
line breaks are kept, so the owner's manual multi-line entries (wrapped text, lists) keep their lines and still read
as one entry. An entry that is empty after this is refused with exit status 2 and the file is left untouched.
"""
import fcntl
import os
import re
import stat
import sys
import tempfile
import time

# Line breaks some reader honours besides LF (Python's splitlines, universal-newline reads, Markdown viewers): made LF.
OTHER_BREAKS = re.compile(r"\r\n|[\r\x0b\x0c\x85\u2028\u2029]")
# Every other C0 control (tab included) and DEL: no place in a log line, made a space. U+FEFF (zero width no-break
# space) too (host-vm REVIEW2 N1, H-FEFF, 2026-12-01): Python's strip() keeps it, but the broker's reader (recentEntries,
# JS line.trim() === "") treats a line holding only U+FEFF as BLANK, so such a line ended the entry there and the next
# line read as a stand-alone entry. U+FEFF is the only character JS trim() removes and Python's isspace() does not
# (the reviewer compared every BMP code point); as a space, the line is blank here too and is dropped, and a U+FEFF in
# front of "#" can no longer keep a heading-like line from being escaped.
CONTROLS = re.compile(r"[\x00-\x09\x0b-\x1f\x7f\ufeff]+")

path, day = sys.argv[1], sys.argv[2]
kept = []
for line in CONTROLS.sub(" ", OTHER_BREAKS.sub("\n", sys.stdin.read())).split("\n"):
    line = line.rstrip()
    if not line.strip():
        continue                       # a blank line would end the entry and start a new one
    if line.lstrip().startswith("#"):
        line = "\\" + line.lstrip()     # never a heading: "## 2099-01-01" would open a day of the caller's choice
    kept.append(line)
entry = "\n".join(kept)
if not entry:
    print("log-append.py: empty entry, nothing written", file=sys.stderr)
    sys.exit(2)


def open_locked(target, wait=10.0):
    """Open the log and hold an exclusive flock on it; return the open file (closing it releases the lock).

    Every writer (the broker's logmd, patch-monthly.sh, guard-ctl.sh, autopilot-ctl.sh, the manual command) goes
    through this script, so this one lock serialises them all (finding E019: two appends close together lost one).
    The lock sits on the log file itself, not on a sidecar file, so no new file appears next to LOG.md. Because a
    writer REPLACES the file (below), a process that waited on the old file's lock re-checks that the path still
    names the file it locked, and starts again on the new one if not.

    The wait is bounded (review finding 2): the broker awaits this script, also on the containment path, so a
    stalled lock holder (stopped, hung I/O) must not stall it. After `wait` seconds without the lock the entry is
    written anyway, unlocked, as before E019 (a lost update is possible then; a lost or late entry is worse), and a
    warning goes to stderr.
    """
    deadline = time.monotonic() + wait
    while True:
        f = open(target, encoding="utf-8")
        while True:
            try:
                fcntl.flock(f.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                if time.monotonic() >= deadline:
                    print(f"log-append.py: {target} stayed locked for {wait:.0f} s (a stalled writer?); "
                          "writing without the lock", file=sys.stderr)
                    return f
                time.sleep(0.05)
        try:
            now = os.stat(target)
        except FileNotFoundError:
            now = None
        mine = os.fstat(f.fileno())
        if now is not None and (now.st_dev, now.st_ino) == (mine.st_dev, mine.st_ino):
            return f
        f.close()


def write_whole(target, text, mode):
    """Replace the log with text in one step: a complete copy in the same directory, fsync'd, then renamed over it.

    A crash or power cut now leaves either the old log or the new one, never an empty or cut-short file (LOG.md is
    not in git, so there is no other copy). The copy keeps the log's permission bits. If the rename (or creating
    the copy) is refused with EPERM, as some sandboxes do for a rename over an existing file, the text is written
    in place instead, as before this change, so the entry is never lost; the lock still serialises writers.
    """
    folder = os.path.dirname(target)
    tmp = None
    try:
        fd, tmp = tempfile.mkstemp(dir=folder, prefix="." + os.path.basename(target) + ".", suffix=".tmp")
        with os.fdopen(fd, "w", encoding="utf-8") as t:
            t.write(text)
            t.flush()
            os.fsync(t.fileno())
        os.chmod(tmp, mode)
        os.replace(tmp, target)
        tmp = None
    except PermissionError:
        if tmp is not None:
            os.unlink(tmp)
            tmp = None
        with open(target, "w", encoding="utf-8") as f:
            f.write(text)
            f.flush()
            os.fsync(f.fileno())
        return
    finally:
        if tmp is not None:      # any other failure: the old log stays as it was; remove the partial copy
            try:
                os.unlink(tmp)
            except OSError:
                pass
    try:                         # make the rename itself durable
        dfd = os.open(folder, os.O_RDONLY)
        try:
            os.fsync(dfd)
        finally:
            os.close(dfd)
    except OSError:
        pass


target = os.path.realpath(path)   # a symlinked LOG.md keeps its link: the file it points to is replaced
with open_locked(target) as log:
    lines = log.read().split("\n")
    head = f"## {day}"
    if head not in lines:
        while lines and lines[-1] == "":
            lines.pop()
        lines += ["", head, "", entry, ""]
    else:
        i = lines.index(head) + 1
        end = len(lines)
        for j in range(i, len(lines)):
            if lines[j].startswith("## ") or lines[j].startswith("### "):
                end = j
                break
        # keep one blank line between entries
        while end > i and lines[end - 1] == "":
            end -= 1
        lines[end:end] = ["", entry, ""]
    write_whole(target, "\n".join(lines), stat.S_IMODE(os.fstat(log.fileno()).st_mode))
