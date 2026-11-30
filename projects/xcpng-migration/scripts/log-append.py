#!/usr/bin/env python3
"""log-append.py: add one entry to the project's LOG.md in the right place.

Usage: python3 -I log-append.py <LOG.md> <YYYY-MM-DD> < entry-text

LOG.md is grouped under "## YYYY-MM-DD" headings, and a day's section may end with reference
material (the "### Verified file hashes" table under 2026-11-29). An entry therefore goes at the end
of that day's running entries: before the first "### " sub-heading of the section, else before the
next "## " heading, else at the end of the file. A missing day heading is added at the end.
Written for scripts/patch-monthly.sh (automatic runs) so its summaries read in time order.
"""
import sys

path, day = sys.argv[1], sys.argv[2]
entry = sys.stdin.read().strip("\n")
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
