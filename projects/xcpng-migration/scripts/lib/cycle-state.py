#!/usr/bin/python3 -I
# cycle-state.py: the ONLY writer (and the shell's reader) of a host cycle's state file (host_maintenance design,
# docs/superpowers/specs/2026-12-11-host-maintenance-design.md, "Steps and state"; plan rulings 1 and 8).
#
# The file is JSON Lines: one JSON object per line, appended and fsynced, never rewritten.
#   line 1   the "recorded" record: {"v":1,"step":"recorded","at":…,"job":…,"mode":…,"plan":…,"boot0":…,"xo_uuid":…,
#            "agw_uuid":…,"ap_prior":…,"guests":[{"uuid":…,"name":…},…]} plus, for job "firmware", "key", "component",
#            "version", "pkg_name", "up_dir".
#   later    {"step":<name>,"at":…} with at most the named fields "guests_held" (bool) and "rc" (int), or
#            {"run":{"pid":N,"start":"<ps lstart>"},"at":…} (who runs the cycle now: the broker's resume proof).
# The "last step" is the last line that has a "step". The broker reads the same file with its own TypeScript reader
# (maintenance.ts readCycleState), which applies the same shapes: change both together.
#
# Usage (run as /usr/bin/python3 -I; exit 0 = ok, 1 = refused with exactly one line "ERROR <why>" on stdout):
#   init <file> <json>       create <file> (O_EXCL, mode 600; it must not exist) and write line 1 from <json>
#   step <file> <step> [k=v…] append a step line
#   run  <file> <pid>         append a run line for <pid>
#   load <file>               validate every line, then print shell-safe lines (see cmd_load)
# Values that leave this script (load) have all passed strict shapes first, so the shell never sees free text except a
# guest name, which is printable, control-free and at most 60 characters (the shell reads it, never evaluates it).
import datetime
import json
import os
import re
import subprocess
import sys

UUID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")
BOOT = re.compile(r"[0-9a-f-]{36}")
PLAN = re.compile(r"p-[a-z0-9]{10,40}")
AT = re.compile(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z")
# Firmware fields: the shapes firmware-apply.sh's catalogue reader and dom0 helpers already enforce.
FW_KEY = re.compile(r"[a-z0-9][a-z0-9.-]{1,40}")
FW_VERSION = re.compile(r"[A-Za-z0-9][A-Za-z0-9._ -]{0,29}")
PKG_NAME = re.compile(r"firmware-[a-z0-9._-]+")
UP_DIR = re.compile(r"/tmp/fwapply\.[A-Za-z0-9]+")
COMPONENTS = ("ilo4", "h240", "system-rom")
# Step names in cycle order, then the final states (constraints: "State names, in order").
STEPS = ("recorded", "guests_down", "flashed", "host_off", "host_rebooting", "host_back", "guests_up", "checks_ok", "done")
FINALS = ("done", "failed", "stopped", "held_unhealthy")
ALL_STEPS = STEPS + FINALS[1:]
# Steps that prove the guests were (being) taken down: REACHED_DOWN 1 once any of them is in the file.
DOWN_OR_LATER = ("guests_down", "flashed", "host_off", "host_rebooting", "host_back", "guests_up", "checks_ok")
REC_KEYS = {"v", "step", "at", "job", "mode", "plan", "boot0", "xo_uuid", "agw_uuid", "ap_prior", "guests"}
FW_KEYS = {"key", "component", "version", "pkg_name", "up_dir"}
NAME_MAX = 60
# A guest whose name is empty or only control characters is stored under this placeholder, never dropped (a VM with no
# name must neither vanish from the list nor block every cycle).
UNNAMED = "(unnamed)"


class Bad(Exception):
    """A refusal: its text becomes the one ERROR line."""


def now_iso():
    return datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def full(rx, v):
    return isinstance(v, str) and rx.fullmatch(v) is not None


def clean_name(n):
    """init: a guest name with control characters replaced by spaces, cut to NAME_MAX (as firmware-apply.sh did); a
    name that is then blank becomes UNNAMED."""
    if n is None:
        n = ""
    if not isinstance(n, str):
        raise Bad("a guest name is not a string")
    n = "".join(" " if (ord(c) < 32 or ord(c) == 127 or 0x80 <= ord(c) < 0xA0) else c for c in n)[:NAME_MAX]
    return n if n.strip() else UNNAMED


def name_ok(n):
    """load: a stored name must already be clean (a hand-edited newline or control character is refused)."""
    return (isinstance(n, str) and 0 < len(n) <= NAME_MAX and n.strip() != ""
            and not any(ord(c) < 32 or ord(c) == 127 or 0x80 <= ord(c) < 0xA0 for c in n))


def check_recorded(r):
    """Validate a line-1 record (dict). Raises Bad naming the first problem."""
    if not isinstance(r, dict):
        raise Bad("line 1 is not an object")
    job = r.get("job")
    want = REC_KEYS | (FW_KEYS if job == "firmware" else set())
    if set(r) != want:
        raise Bad("line 1 keys differ from the recorded shape")
    if r["v"] != 1 or isinstance(r["v"], bool):
        raise Bad("line 1: v is not 1")
    if r["step"] != "recorded":
        raise Bad("line 1 is not the recorded step")
    if not full(AT, r["at"]):
        raise Bad("line 1: at")
    if (job, r["mode"]) not in (("maintenance", "reboot"), ("maintenance", "poweroff"), ("firmware", "firmware")):
        raise Bad("line 1: job/mode")
    if not full(PLAN, r["plan"]):
        raise Bad("line 1: plan id")
    if not full(BOOT, r["boot0"]):
        raise Bad("line 1: boot0")
    if not full(UUID, r["xo_uuid"]):
        raise Bad("line 1: xo_uuid")
    if r["agw_uuid"] != "" and not full(UUID, r["agw_uuid"]):
        raise Bad("line 1: agw_uuid")
    if r["ap_prior"] not in ("on", "off"):
        raise Bad("line 1: ap_prior")
    g = r["guests"]
    if not isinstance(g, list):
        raise Bad("line 1: guests is not a list")
    seen = set()
    for e in g:
        if not isinstance(e, dict) or set(e) != {"uuid", "name"}:
            raise Bad("line 1: a guest entry has the wrong shape")
        if not full(UUID, e["uuid"]) or e["uuid"] in seen:
            raise Bad("line 1: a guest uuid is malformed or repeated")
        seen.add(e["uuid"])
        if not name_ok(e["name"]):
            raise Bad("line 1: a guest name is empty, too long or holds a control character")
    # cycle_record_guests refuses unless the XO VM is running, so it is always among the recorded guests: a record
    # without it is a broken or shifted guest list.
    if r["xo_uuid"] not in seen:
        raise Bad("line 1: the XO VM is not among the recorded guests")
    if job == "firmware":
        if not full(FW_KEY, r["key"]):
            raise Bad("line 1: key")
        if r["component"] not in COMPONENTS:
            raise Bad("line 1: component")
        if not full(FW_VERSION, r["version"]):
            raise Bad("line 1: version")
        # pkg_name and up_dir are empty until the package is on dom0
        if r["pkg_name"] != "" and not full(PKG_NAME, r["pkg_name"]):
            raise Bad("line 1: pkg_name")
        if r["up_dir"] != "" and not full(UP_DIR, r["up_dir"]):
            raise Bad("line 1: up_dir")


def check_later(r, i):
    """Validate a line after line 1: a step line or a run line."""
    if not isinstance(r, dict):
        raise Bad("line %d is not an object" % i)
    if not full(AT, r.get("at")):
        raise Bad("line %d: at" % i)
    if "step" in r:
        if not set(r) <= {"step", "at", "guests_held", "rc"}:
            raise Bad("line %d: unknown key" % i)
        if r["step"] not in ALL_STEPS or r["step"] == "recorded":
            raise Bad("line %d: unknown step" % i)
        if "guests_held" in r and not isinstance(r["guests_held"], bool):
            raise Bad("line %d: guests_held" % i)
        if "rc" in r and (not isinstance(r["rc"], int) or isinstance(r["rc"], bool) or r["rc"] < 0):
            raise Bad("line %d: rc" % i)
    elif "run" in r:
        if set(r) != {"run", "at"}:
            raise Bad("line %d: unknown key" % i)
        x = r["run"]
        if (not isinstance(x, dict) or set(x) != {"pid", "start"} or not isinstance(x["pid"], int)
                or isinstance(x["pid"], bool) or x["pid"] <= 0 or not isinstance(x["start"], str)
                or not re.fullmatch(r"[A-Za-z0-9: ]{1,40}", x["start"])):
            raise Bad("line %d: run" % i)
    else:
        raise Bad("line %d is neither a step nor a run line" % i)


def read_all(f):
    """Every line of <f> parsed and validated; refuses a missing, unreadable or malformed file, one not owned by this
    user or readable by others, and one whose name (p-<id>.json) names another plan than its record."""
    try:
        fd = os.open(f, os.O_RDONLY | os.O_NOFOLLOW)
        st = os.fstat(fd)
        if st.st_uid != os.getuid() or st.st_mode & 0o077:
            os.close(fd)
            raise Bad("state file is not private to this user (owner or mode)")
        with os.fdopen(fd, "r", encoding="utf-8") as h:
            raw = h.read()
    except OSError as e:
        raise Bad("state file unreadable: %s" % type(e).__name__)
    except UnicodeDecodeError:
        raise Bad("state file is not UTF-8")
    if not raw.endswith("\n"):
        raise Bad("state file does not end with a newline (cut write)")
    lines = raw[:-1].split("\n")
    out = []
    for i, l in enumerate(lines, 1):
        try:
            r = json.loads(l)
        except ValueError:
            raise Bad("line %d is not JSON" % i)
        if i == 1:
            check_recorded(r)
            m = re.fullmatch(r"(p-[a-z0-9]{10,40})\.json", os.path.basename(f))
            if m and m.group(1) != r["plan"]:
                raise Bad("the state file's name names another plan than its record")
        else:
            check_later(r, i)
        out.append(r)
    return out


def append(f, obj):
    """Append one JSON line to an EXISTING state file and fsync it (never creates, never follows a link)."""
    read_all(f)  # refuse to append to a file that is not a valid state file
    data = (json.dumps(obj, separators=(",", ":"), ensure_ascii=True) + "\n").encode()
    try:
        fd = os.open(f, os.O_WRONLY | os.O_APPEND | os.O_NOFOLLOW)
    except OSError as e:
        raise Bad("state file cannot be opened for appending: %s" % type(e).__name__)
    try:
        write_all(fd, data)
        os.fsync(fd)
    finally:
        os.close(fd)


def write_all(fd, data):
    """os.write until every byte is written (a short write is otherwise silent)."""
    while data:
        n = os.write(fd, data)
        if n <= 0:
            raise Bad("short write to the state file")
        data = data[n:]


def fsync_dir(f):
    """fsync the folder holding <f>, so a newly created file's directory entry survives a power cut."""
    try:
        d = os.open(os.path.dirname(os.path.abspath(f)), os.O_RDONLY)
        try:
            os.fsync(d)
        finally:
            os.close(d)
    except OSError:
        pass  # best effort: the file itself is already fsynced


def cmd_init(f, js):
    """init <file> <json>: <json> holds every line-1 field but v, step and at (added here); guest names are cleaned.
    Creates <file> with O_EXCL and mode 600: a second init of the same file refuses ("exists")."""
    try:
        r = json.loads(js)
    except ValueError:
        raise Bad("init: the record is not JSON")
    if not isinstance(r, dict):
        raise Bad("init: the record is not an object")
    if isinstance(r.get("guests"), list):
        r["guests"] = [dict(e, name=clean_name(e.get("name"))) if isinstance(e, dict) else e for e in r["guests"]]
    rec = {"v": 1, "step": "recorded", "at": now_iso()}
    for k in ("job", "mode", "plan", "boot0", "xo_uuid", "agw_uuid", "ap_prior", "guests"):
        rec[k] = r.get(k)
    if r.get("job") == "firmware":
        for k in ("key", "component", "version", "pkg_name", "up_dir"):
            rec[k] = r.get(k)
    extra = set(r) - (REC_KEYS | FW_KEYS)
    if extra:
        raise Bad("init: unknown field")
    check_recorded(rec)
    data = (json.dumps(rec, separators=(",", ":"), ensure_ascii=True) + "\n").encode()
    try:
        fd = os.open(f, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    except FileExistsError:
        raise Bad("init: the state file already exists")
    except OSError as e:
        raise Bad("init: cannot create the state file: %s" % type(e).__name__)
    try:
        os.fchmod(fd, 0o600)  # whatever the umask
        write_all(fd, data)
        os.fsync(fd)
    finally:
        os.close(fd)
    fsync_dir(f)


def cmd_step(f, step, kvs):
    """step <file> <step> [k=v…]: only the step names above (not "recorded": that is line 1), and only the keys
    guests_held (0/1, stored as a bool) and rc (digits, stored as an int)."""
    if step not in ALL_STEPS or step == "recorded":
        raise Bad("step: unknown step name")
    rec = {"step": step, "at": now_iso()}
    for kv in kvs:
        k, sep, v = kv.partition("=")
        if not sep:
            raise Bad("step: an argument is not key=value")
        if k == "guests_held" and v in ("0", "1"):
            rec[k] = v == "1"
        elif k == "rc" and re.fullmatch(r"[0-9]{1,5}", v):
            rec[k] = int(v)
        else:
            raise Bad("step: unknown key or bad value")
    append(f, rec)


def cmd_run(f, pid):
    """run <file> <pid>: the process start time exactly as plans.ts processStart reads it (ps -o lstart= with LC_ALL=C
    and TZ=UTC, trimmed), so the broker can tell a live run from a reused pid."""
    if not re.fullmatch(r"[1-9][0-9]{0,9}", pid):
        raise Bad("run: pid")
    try:
        p = subprocess.run(["/bin/ps", "-o", "lstart=", "-p", pid], capture_output=True, text=True, timeout=5,
                           env={"LC_ALL": "C", "TZ": "UTC"})
    except Exception as e:
        raise Bad("run: ps failed: %s" % type(e).__name__)
    start = p.stdout.strip() if p.returncode == 0 else ""
    if not start:
        raise Bad("run: no such process")
    append(f, {"run": {"pid": int(pid), "start": start}, "at": now_iso()})


def epoch(at):
    return int(datetime.datetime.strptime(at, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=datetime.timezone.utc).timestamp())


def cmd_load(f):
    """load <file>: prints, in this order (every value already validated):
         LAST <step>            the last line that has a step ("recorded" when only line 1)
         JOB <job>  MODE <mode>  PLAN <plan id>  BOOT0 <boot id>  XO <uuid>  AGW <uuid|->  AP <on|off>
         GUEST <uuid> <name>    one per recorded guest, in recorded order (the name may hold spaces: it is the rest)
         FINAL 0|1              1 when the last step is a final state (done, failed, stopped, held_unhealthy)
         REACHED_DOWN 0|1       1 when any step from guests_down onwards (not a final state) is in the file
         HOSTOFF <epoch|->      the time of the LAST host_off step, seconds since 1970 UTC
         FW <key> <component> <version> <pkg_name|-> <up_dir|->   firmware only; the version may hold spaces, so a
                                reader anchors on the first two and the last two fields."""
    rows = read_all(f)
    r = rows[0]
    steps = [x for x in rows if "step" in x]
    last = steps[-1]["step"]
    out = ["LAST " + last, "JOB " + r["job"], "MODE " + r["mode"], "PLAN " + r["plan"], "BOOT0 " + r["boot0"],
           "XO " + r["xo_uuid"], "AGW " + (r["agw_uuid"] or "-"), "AP " + r["ap_prior"]]
    out += ["GUEST %s %s" % (g["uuid"], g["name"]) for g in r["guests"]]
    off = [x["at"] for x in steps if x["step"] == "host_off"]
    out += ["FINAL %d" % (last in FINALS), "REACHED_DOWN %d" % any(x["step"] in DOWN_OR_LATER for x in steps),
            "HOSTOFF " + (str(epoch(off[-1])) if off else "-")]
    if r["job"] == "firmware":
        out.append("FW %s %s %s %s %s" % (r["key"], r["component"], r["version"], r["pkg_name"] or "-", r["up_dir"] or "-"))
    print("\n".join(out))


def main(a):
    if len(a) == 3 and a[0] == "init":
        cmd_init(a[1], a[2])
    elif len(a) >= 3 and a[0] == "step":
        cmd_step(a[1], a[2], a[3:])
    elif len(a) == 3 and a[0] == "run":
        cmd_run(a[1], a[2])
    elif len(a) == 2 and a[0] == "load":
        cmd_load(a[1])
    else:
        raise Bad("usage: cycle-state.py init <file> <json> | step <file> <step> [k=v…] | run <file> <pid> | load <file>")


if __name__ == "__main__":
    try:
        main(sys.argv[1:])
    except Bad as e:
        print("ERROR " + str(e).replace("\n", " ")[:300])
        sys.exit(1)
    except Exception as e:  # never a traceback: one line, as the shell expects
        print("ERROR unexpected: " + type(e).__name__)
        sys.exit(1)
    sys.exit(0)
