#!/bin/zsh
# Run only by hand, one at a time, never in parallel with other Keychain users (securityd crash 2026-12-13).
# memory-ctl-stubtest.sh: stub tests for memory-ctl.sh (roadmap 3.3, Task 2). Nothing live: a stub broker (node, on a random
# loopback port, BROKER_URL) that records every request, and a scratch Keychain (VMH_KEYCHAIN) holding stub tokens. The real
# Keychain and the live broker (8471) are never touched; the run refuses to start unless both scratch settings are in force.
# Run: zsh projects/xcpng-migration/scripts/memory-ctl-stubtest.sh   (MEMORY_CTL_SCRIPT overrides the script under test)
set -u
here=${0:A:h}
script=${MEMORY_CTL_SCRIPT:-$here/memory-ctl.sh}
work=$(mktemp -d /tmp/memory-ctl-stubtest.XXXXXX) || exit 1
stub_pid=""
kc=$work/scratch.keychain-db
kc_pass="vmh000-scratch-$$"   # known password of the SCRATCH keychain only (never a real secret)
# The user's Keychain search list before the scratch keychain exists: `security create-keychain` adds a new keychain to the
# search list, so the list is put back at once (the scratch keychain is only ever named by path, through VMH_KEYCHAIN).
saved_list=("${(@f)$(security list-keychains -d user 2>/dev/null | sed -e 's/^[[:space:]]*"//' -e 's/"[[:space:]]*$//')}")
# EXIT trap at the top level: delete the scratch keychain (security delete-keychain, never rm of the .keychain-db alone),
# put the search list back, then remove the scratch folder.
trap '[[ -n $stub_pid ]] && kill $stub_pid 2>/dev/null; security delete-keychain $kc >/dev/null 2>&1; (( ${#saved_list} )) && security list-keychains -d user -s "${saved_list[@]}" >/dev/null 2>&1; /bin/rm -rf $work' EXIT
# Known password, unlocked, and NO automatic lock (no timeout, no lock on sleep): a locked scratch keychain is what makes
# macOS ask for its password. Nothing in this test ever locks it.
security create-keychain -p "$kc_pass" $kc >/dev/null 2>&1 \
  && { (( ${#saved_list} == 0 )) || security list-keychains -d user -s "${saved_list[@]}" >/dev/null 2>&1; } \
  && security unlock-keychain -p "$kc_pass" $kc >/dev/null 2>&1 \
  && security set-keychain-settings $kc >/dev/null 2>&1 \
  || { echo "cannot make the scratch Keychain"; exit 1; }
# Never on the search list, never the default.
security list-keychains -d user 2>/dev/null | grep -qF -- "${work:t}" && { echo "REFUSED: the scratch Keychain is on the search list"; exit 1; }
security default-keychain -d user 2>/dev/null | grep -qF -- "${work:t}" && { echo "REFUSED: the scratch Keychain is the default"; exit 1; }
export VMH_KEYCHAIN=$kc
unset BROKER_TOKEN
source $here/secrets.sh
[[ $VMH_KEYCHAIN == $work/* ]] || { echo "REFUSED: scratch Keychain not in force"; exit 1; }
# Stub tokens (scratch only): the admin one and the ordinary one, both in the scratch Keychain.
admin_tok=$(LC_ALL=C tr -dc 'A-Za-z0-9' < /dev/urandom 2>/dev/null | head -c 40)
read_tok=$(LC_ALL=C tr -dc 'A-Za-z0-9' < /dev/urandom 2>/dev/null | head -c 40)
# Delete before every put: secrets.sh's add-generic-password -U must only ever CREATE an item (an update with -T changes the
# access list and makes macOS ask for the keychain's password).
put() { security delete-generic-password -s $VMH_SERVICE -a $1 $VMH_KEYCHAIN >/dev/null 2>&1; secret_put $1; }
print -rn -- $admin_tok | put BROKER_ADMIN_TOKEN || { echo "cannot store the stub admin token"; exit 1; }
print -rn -- $read_tok | put BROKER_TOKEN || { echo "cannot store the stub read token"; exit 1; }

# ---- the stub broker: records { method, url, auth, origin, body } per request; answers like the real routes ----
cat > $work/stub.mjs <<'STUBEOF'
import { createServer } from "node:http";
import { appendFileSync, writeFileSync } from "node:fs";
import { readFileSync } from "node:fs";
// The stub tokens come from a mode-600 file, never argv (fix round 1, I1: argv is in every process listing).
const [log, portFile, tokFile] = process.argv.slice(2);
const [admin, read] = readFileSync(tokFile, "utf8").split("\n");
const entry = { id: "m7", kind: "entry", author: "claude-code", at: "2026-12-13T10:00:00.000Z", match: { duty: "health", pattern: "disk nearly full" },
  title: "Stub lesson\u001b[2J with an escape", cause: "Stub cause.", fix: "Stub fix.", plans: [], refs: ["2026-12-13 10:00"] };
const server = createServer((req, res) => {
  let body = "";
  req.on("data", (c) => { body += c; });
  req.on("end", () => {
    const auth = String(req.headers.authorization ?? "");
    appendFileSync(log, JSON.stringify({ method: req.method, url: req.url, auth: auth === `Bearer ${admin}` ? "admin" : auth === `Bearer ${read}` ? "read" : auth ? "other" : "none", origin: req.headers.origin ?? null, body }) + "\n");
    const send = (s, j, delay = 0) => setTimeout(() => { res.writeHead(s, { "content-type": "application/json" }); res.end(JSON.stringify(j)); }, delay);
    const u = new URL(req.url, "http://stub");
    if (u.pathname.startsWith("/v1/admin/")) {
      if (auth !== `Bearer ${admin}`) return send(auth === `Bearer ${read}` ? 403 : 401, { error: "refused" });
      let b = {}; try { b = JSON.parse(body); } catch {}
      if (b.title === "conflict please") return send(409, { error: "draft d1 is already open for this fingerprint", reason: "fingerprint_open" });
      // Final review I1: the broker refuses a Claude Code supersede or retract of an OWNER entry (here: m2).
      if (b.target === "m2" && (u.pathname.endsWith("/supersede") || u.pathname.endsWith("/retract"))) return send(409, { error: "m2 was confirmed by the owner: file a draft for the owner instead", reason: "owner_entry" });
      const id = { "/v1/admin/memory/add": "m7", "/v1/admin/memory/supersede": "m8", "/v1/admin/memory/retract": "m9", "/v1/admin/memory/draft": "d3" }[u.pathname];
      return id ? send(201, { id }, u.pathname.endsWith("/add") ? 1500 : 0) : send(404, { error: "no" });
    }
    if (u.pathname === "/v1/memory" && auth === `Bearer ${read}`) {
      if (u.searchParams.has("history")) return send(200, { history: u.searchParams.get("history") === "m7" ? [entry, { ...entry, id: "m8", kind: "supersede", target: "m7", title: "Better" }] : [] });
      return send(200, { current: [entry], drafts_open: 2 });
    }
    send(401, { error: "missing or wrong bearer token" });
  });
});
server.listen(0, "127.0.0.1", () => writeFileSync(portFile, String(server.address().port)));
STUBEOF
log=$work/requests.jsonl
: > $log
( umask 077; print -r -- "$admin_tok"$'\n'"$read_tok" > $work/tokens )
node $work/stub.mjs $log $work/port $work/tokens &
stub_pid=$!
for i in {1..50}; do [[ -s $work/port ]] && break; sleep 0.1; done
[[ -s $work/port ]] || { echo "the stub broker did not start"; exit 1; }
export BROKER_URL=http://127.0.0.1:$(<$work/port)
[[ $BROKER_URL != *:8471 && $BROKER_URL != *:8470 ]] || { echo "REFUSED: the stub took a live port"; exit 1; }

pass=0 fail=0
# memory-ctl scratch folders that existed before this run (sorted, one per line).
scratch_before=$(command ls -A ${TMPDIR:-/tmp} 2>/dev/null | grep '^memory-ctl\.' | sort)
ok()  { pass=$((pass+1)); print "PASS  $1"; return 0; }
bad() { fail=$((fail+1)); print "FAIL  $1"; [[ -n ${2:-} ]] && print -r -- "      $2"; return 0; }
out="" rc=0
run() { out=$("$@" 2>&1); rc=$?; }
nreq() { wc -l < $log | tr -d ' '; }
# The last request's field (node reads the log; prints the field's JSON text).
last() { node -e 'const l = require("fs").readFileSync(process.argv[1], "utf8").trim().split("\n").pop(); const r = JSON.parse(l); const v = process.argv[2].split(".").reduce((o, k) => o?.[k], r.body && process.argv[2].startsWith("body.") ? { ...r, body: JSON.parse(r.body) } : r); console.log(typeof v === "string" ? v : JSON.stringify(v));' $log $1; }
# The output never holds either stub token.
clean() { [[ $1 != *$admin_tok* && $1 != *$read_tok* ]]; }

good=$work/good.json
cat > $good <<'EOF'
{ "match": { "duty": "health", "pattern": "disk nearly full" }, "title": "Stub lesson", "cause": "The disk filled up.", "fix": "Grew the disk.", "plans": [], "refs": ["2026-12-13 10:00"], "author": "owner" }
EOF

zsh -n $script && ok "memory-ctl.sh parses (zsh -n)" || bad "memory-ctl.sh does not parse"
run zsh $script
[[ $rc == 2 && $out == usage:* ]] && ok "no argument: usage, exit 2" || bad "usage" "rc=$rc out=${out[1,200]}"
BROKER_URL=http://192.0.2.10:8471 run zsh $script add $good
[[ $rc == 1 && $out == "REFUSED: BROKER_URL must be"* && $(nreq) == 0 ]] && ok "a BROKER_URL off the loopback is refused before anything is read or sent" || bad "non-loopback URL" "rc=$rc out=${out[1,200]}"

# ===== add: ADDED m7; the token only through -K - (never in a process's arguments or environment) =====
zsh $script add $good > $work/add.out 2>&1 &
add_pid=$!
# Poll (at most 5 s) until the add's curl is running (the stub holds its answer 1.5 s), then capture every process's
# arguments and environment while it runs.
procs=""
for i in {1..50}; do
  # "[c]url" (fix round 2, N2): the bracket keeps grep's own command line from matching its pattern.
  if ps -axww -o command 2>/dev/null | grep -q "[c]url -s.*/v1/admin/memory/add"; then
    procs=$(ps -axww -o command 2>/dev/null; ps -E -axww -o command 2>/dev/null); break
  fi
  sleep 0.1
done
wait $add_pid; rc=$?
out=$(<$work/add.out)
[[ $rc == 0 && $out == "ADDED m7" ]] && ok "add prints ADDED m7 (exit 0)" || bad "add" "rc=$rc out=${out[1,200]}"
[[ $procs == *"curl -s"*"/v1/admin/memory/add"* ]] && ok "the request was caught running (curl in the process list)" || bad "the request was not caught running" "$(print -r -- $procs | grep -c curl) curl lines"
[[ $procs != *$admin_tok* ]] && ok "while the request ran, no process's arguments or environment held the admin token" || bad "the admin token was visible in the process list"
[[ $(last auth) == admin && $(last method) == POST && $(last url) == /v1/admin/memory/add && $(last origin) == null ]] && ok "the request went to /v1/admin/memory/add with the admin token, and no Origin header" || bad "add request" "$(tail -1 $log | cut -c1-200)"
[[ $(last body.title) == "Stub lesson" && $(last body) != *author* && $(last body.refs) == '["2026-12-13 10:00"]' ]] && ok "the body carries the content only (an author field in the file is not sent)" || bad "add body" "$(last body)"
clean "$out" && ok "add never prints a token" || bad "add printed a token"

# ===== refused locally: over the limits, a URL ref, not JSON; nothing is sent =====
n0=$(nreq)
node -e 'const c = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); c.title = "t".repeat(101); require("fs").writeFileSync(process.argv[2], JSON.stringify(c));' $good $work/long.json
run zsh $script add $work/long.json
[[ $rc == 1 && $out == "REFUSED: title is 101 characters"* ]] && ok "a title over 100 characters is refused locally" || bad "long title" "rc=$rc out=${out[1,200]}"
node -e 'const c = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); c.cause = "c".repeat(1001); require("fs").writeFileSync(process.argv[2], JSON.stringify(c));' $good $work/cause.json
run zsh $script add $work/cause.json
[[ $rc == 1 && $out == "REFUSED: cause is 1001 characters"* ]] && ok "a cause over 1,000 characters is refused locally" || bad "long cause" "rc=$rc out=${out[1,200]}"
node -e 'const c = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); c.refs = ["https://example.com/x"]; require("fs").writeFileSync(process.argv[2], JSON.stringify(c));' $good $work/url.json
run zsh $script add $work/url.json
[[ $rc == 1 && $out == "REFUSED: a ref must be"* ]] && ok "a URL in refs is refused locally" || bad "url ref" "rc=$rc out=${out[1,200]}"
print -r -- "{not json" > $work/bad.json
run zsh $script add $work/bad.json
[[ $rc == 1 && $out == "REFUSED: the content is not JSON" ]] && ok "content that is not JSON is refused locally" || bad "bad json" "rc=$rc out=${out[1,200]}"
[[ $(nreq) == $n0 ]] && ok "nothing refused locally reached the broker" || bad "a refused body was sent" "$(nreq) vs $n0"

# ===== supersede, retract, draft (from stdin), a broker refusal =====
run zsh $script supersede m7 $good
[[ $rc == 0 && $out == "SUPERSEDED m7 BY m8" && $(last body.target) == m7 && $(last url) == /v1/admin/memory/supersede ]] && ok "supersede prints SUPERSEDED m7 BY m8 and sends the target" || bad "supersede" "rc=$rc out=${out[1,200]}"
run zsh $script retract m7 "proved wrong"
[[ $rc == 0 && $out == "RETRACTED m7 (m9)" && $(last body) == '{"target":"m7","reason":"proved wrong"}' ]] && ok "retract prints RETRACTED m7 (m9) and sends only target and reason" || bad "retract" "rc=$rc out=${out[1,200]} $(last body)"
run zsh -c "zsh ${(qq)script} draft - < ${(qq)good}"
[[ $rc == 0 && $out == "DRAFTED d3"* && $(last url) == /v1/admin/memory/draft && $(last auth) == admin ]] && ok "draft reads stdin and prints DRAFTED d3" || bad "draft" "rc=$rc out=${out[1,200]}"
node -e 'const c = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); c.title = "conflict please"; require("fs").writeFileSync(process.argv[2], JSON.stringify(c));' $good $work/conflict.json
run zsh $script draft $work/conflict.json
[[ $rc == 1 && $out == "REFUSED: HTTP 409: draft d1 is already open for this fingerprint" ]] && ok "a broker refusal is one REFUSED line with its HTTP status" || bad "broker refusal" "rc=$rc out=${out[1,200]}"
# Final review I1: a supersede or retract of an owner entry is one REFUSED line naming the entry (exit 1).
run zsh $script supersede m2 $good
[[ $rc == 1 && $out == "REFUSED: HTTP 409: m2 was confirmed by the owner: file a draft for the owner instead" ]] && ok "a supersede of an owner entry is one REFUSED line (file a draft instead)" || bad "owner supersede" "rc=$rc out=${out[1,200]}"
run zsh $script retract m2 "Claude Code thinks it is wrong"
[[ $rc == 1 && $out == "REFUSED: HTTP 409: m2 was confirmed by the owner: file a draft for the owner instead" ]] && ok "a retract of an owner entry is one REFUSED line" || bad "owner retract" "rc=$rc out=${out[1,200]}"
# Final fix wave M10: a pattern with free-standing digits gets ONE warning line (stderr) and is still written.
node -e 'const c = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); c.match = { duty: "hardware", pattern: "temp:27-PCI 4*" }; require("fs").writeFileSync(process.argv[2], JSON.stringify(c));' $good $work/digits.json
n0=$(nreq)
run zsh $script add $work/digits.json
[[ $rc == 0 && ${#${(f)out}} == 2 && ${${(f)out}[1]} == "WARNING: match.pattern holds free-standing digits (27, 4);"* && ${${(f)out}[2]} == "ADDED m7" && $(( $(nreq) - n0 )) == 1 ]] && ok "a pattern with free-standing digits warns in one line and is still written" || bad "digit warning" "rc=$rc out=${out[1,300]}"
node -e 'const c = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); c.match = { duty: "health", pattern: "HTTP 401 from sda1 on guest-a1" }; require("fs").writeFileSync(process.argv[2], JSON.stringify(c));' $good $work/nodigits.json
run zsh $script add $work/nodigits.json
[[ $rc == 0 && $out == "ADDED m7" ]] && ok "digits that alert text keeps (after HTTP, inside a name) give no warning" || bad "no warning expected" "rc=$rc out=${out[1,200]}"
run zsh $script supersede 7 $good
[[ $rc == 1 && $out == "REFUSED: an entry id looks like m<n>" ]] && ok "a malformed entry id is refused" || bad "bad id" "rc=$rc out=${out[1,200]}"

# ===== reads use the ordinary token =====
run zsh $script list
[[ $rc == 0 && $out == *"m7"*"Stub lesson"*"with an escape"* && $out == *"drafts waiting for the owner: 2"* && $(last auth) == read && $(last url) == /v1/memory ]] && ok "list reads /v1/memory with BROKER_TOKEN (not the admin token) and prints one line per entry" || bad "list" "rc=$rc out=${out[1,300]}"
[[ $out != *$'\e'* ]] && ok "list flattens control characters" || bad "list printed an escape character"
run zsh $script show m7
[[ $rc == 0 && $out == *"m8"*"(target m7)"* && $out == *"cause: Stub cause."* && $(last url) == "/v1/memory?history=m7" && $(last auth) == read ]] && ok "show reads the entry's chain (?history=) and prints each line with its cause" || bad "show" "rc=$rc out=${out[1,300]}"
clean "$out" && ok "reads never print a token" || bad "a read printed a token"

# ===== no admin token in the Keychain: nothing sent =====
security delete-generic-password -s $VMH_SERVICE -a BROKER_ADMIN_TOKEN $VMH_KEYCHAIN >/dev/null 2>&1
n0=$(nreq)
run zsh $script add $good
[[ $rc == 1 && $out == "FAILED: BROKER_ADMIN_TOKEN is not in the Keychain"* && $(nreq) == $n0 ]] && ok "with no admin token the write fails before anything is sent" || bad "no admin token" "rc=$rc out=${out[1,200]}"

# ===== export (roadmap 3.3, Task 6): a read with the ordinary token, a local file, no admin token needed =====
# The admin token was deleted above, so every export check below also proves that export needs none of it.
lessons=$work/lessons-out/lessons.md
n0=$(nreq)
MEMORY_LESSONS_FILE=$lessons run zsh $script export
[[ $rc == 0 && $out == "EXPORTED 1 entry to $lessons" ]] && ok "export prints EXPORTED 1 entry to the target (exit 0) with the admin token missing" || bad "export" "rc=$rc out=${out[1,200]}"
[[ $(( $(nreq) - n0 )) == 1 && $(last auth) == read && $(last method) == GET && $(last url) == /v1/memory ]] && ok "export made exactly one request: GET /v1/memory with the ordinary token" || bad "export request" "$(tail -1 $log | cut -c1-200)"
[[ $(/usr/bin/stat -f %Lp $lessons) == 600 && $(/usr/bin/stat -f %Lp ${lessons:h}) == 700 ]] && ok "lessons.md is mode 600 in a folder of mode 700" || bad "lessons.md modes"
lesson_text=$(cat $lessons)
[[ $lesson_text == *"## m7 Stub lesson"*"with an escape"* && $lesson_text == *"> Stub cause."* && $lesson_text != *$'\e'* ]] && ok "lessons.md holds the entry as a ## m7 block, cause quoted, no escape character" || bad "lessons.md content" "$lesson_text"
clean "$lesson_text" && ok "lessons.md holds no token" || bad "lessons.md holds a token"
repo_root=${here:h:h:h}
MEMORY_LESSONS_FILE=$repo_root/projects/xcpng-migration/t6-export-scratch/lessons.md run zsh $script export
[[ $rc == 1 && $out == "REFUSED: the lessons file must not be inside the repository" && ! -e $repo_root/projects/xcpng-migration/t6-export-scratch ]] && ok "export refuses a target inside the repository and creates nothing there" || bad "export inside the repository" "rc=$rc out=${out[1,200]}"
# Final fix wave M11: a crash of memory-lessons.ts (non-zero exit, nothing on stdout) is still one FAILED line.
print -r -- '#!/bin/zsh'$'\n''[[ $* == *memory-lessons.ts* ]] && exit 3'$'\n''exec node "$@"' > $work/crashnode
chmod 700 $work/crashnode
MEMORY_NODE=$work/crashnode MEMORY_LESSONS_FILE=$lessons run zsh $script export
[[ $rc == 3 && $out == "FAILED: lessons export crashed" ]] && ok "a crashed export prints FAILED: lessons export crashed (its exit code kept)" || bad "export crash" "rc=$rc out=${out[1,200]}"
run zsh $script export extra
[[ $rc == 2 && $out == "usage: memory-ctl.sh export" ]] && ok "export takes no argument" || bad "export usage" "rc=$rc out=${out[1,200]}"

# ===== static: the token reaches curl only by -K - =====
grep -v '^[[:space:]]*#' $script | grep -q -- 'find-generic-password.*-w' && bad "the script runs a value-printing Keychain read" || ok "no value-printing Keychain read in the script (secrets.sh only)"
grep -Eq 'curl [^|]*-K -' $script && ! grep -v '^[[:space:]]*#' $script | grep -Eq 'curl [^|]*(Bearer|-H .Authorization)' && ok "curl gets the token from -K - only (no Authorization on its command line)" || bad "curl takes the token another way"
grep -q 'typeset +x' $script && ok "a loaded token is taken out of the environment (typeset +x)" || bad "the token stays exported"
# Only folders this run created count (fix round 1: an earlier aborted run's leftovers are not this run's fault).
left=$(comm -13 <(print -r -- $scratch_before) <(command ls -A ${TMPDIR:-/tmp} 2>/dev/null | grep '^memory-ctl\.' | sort))
[[ -z $left ]] && ok "no scratch folder of this run is left behind" || bad "scratch folders left" "$left"
# Fix round 1 (I3): the script under test holds no raw zero-width, bidi-override, isolate or BOM character (Trojan Source).
/usr/bin/python3 -I -c 'import sys; d = open(sys.argv[1], encoding="utf-8").read(); sys.exit(1 if any(0x200b <= ord(c) <= 0x200f or 0x202a <= ord(c) <= 0x202e or 0x2066 <= ord(c) <= 0x2069 or ord(c) == 0xfeff for c in d) else 0)' $script \
  && ok "memory-ctl.sh holds no raw invisible or bidi characters" || bad "memory-ctl.sh holds raw invisible or bidi characters"

print "memory-ctl-stubtest: $pass passed, $fail failed"
(( fail == 0 ))
