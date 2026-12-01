#!/usr/bin/env python3
"""log-append.py: add one entry to the project's LOG.md in the right place.

Usage: python3 -I log-append.py <LOG.md> <YYYY-MM-DD> < entry-text

LOG.md is grouped under "## YYYY-MM-DD" headings, and a day's section may end with reference
material (the "### Verified file hashes" table under 2026-11-29). An entry therefore goes at the end
of that day's running entries: before the first "### " sub-heading of the section, else before the
next "## " heading, else at the end of the file. A missing day heading is added at the end.
Written for scripts/patch-monthly.sh (automatic runs) so its summaries read in time order.

One call writes ONE entry of ONE line (security finding F07, 2026-12-01). The entry text can come from a less
trusted caller (the broker logs a plan's deny reason, which the agent container supplies), and both this script
and the broker's reader (recentEntries in broker.ts) treat a blank line as the end of an entry and a "## " line as
a new day. So every run of control characters and Unicode line/paragraph separators (CR, LF, tab, VT, FF, NEL,
U+2028/U+2029 ...) becomes one space, and an entry that would start with "#" (a heading) gets a backslash in
front ("\\#" shows as a plain "#" in Markdown). Every caller writes one-line entries, so nothing they write today
changes. An entry that is empty after this is refused with exit status 2 and the file is left untouched.
"""
import re
import sys

# Characters that end a line for some reader (Python's splitlines, universal-newline reads, Markdown viewers),
# plus every other C0 control and DEL: none belongs in a log line.
LINE_BREAKS = re.compile(r"[\x00-\x1f\x7f\x85\u2028\u2029]+")

path, day = sys.argv[1], sys.argv[2]
entry = LINE_BREAKS.sub(" ", sys.stdin.read()).strip()
if not entry:
    print("log-append.py: empty entry, nothing written", file=sys.stderr)
    sys.exit(2)
if entry.startswith("#"):
    entry = "\\" + entry   # never a heading: "## 2099-01-01" would open a day of the caller's choice
lines = open(path, encoding="utf-8").read().split("\n")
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
open(path, "w", encoding="utf-8").write("\n".join(lines))
