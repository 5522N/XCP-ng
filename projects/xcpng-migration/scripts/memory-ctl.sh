#!/bin/zsh
# memory-ctl.sh: Claude Code's (and the owner's) command for the broker's incident memory (roadmap 3.3, Task 2; design
# docs/superpowers/specs/2026-12-13-incident-memory-design.md, "Claude Code writes").
#
#   zsh projects/xcpng-migration/scripts/memory-ctl.sh add <file.json|->              # a live entry, author claude-code
#   zsh projects/xcpng-migration/scripts/memory-ctl.sh supersede <m-id> <file.json|-> # replace a CURRENT entry
#   zsh projects/xcpng-migration/scripts/memory-ctl.sh retract <m-id> "<reason>"      # retract a CURRENT entry
#   zsh projects/xcpng-migration/scripts/memory-ctl.sh draft <file.json|->            # a draft for the owner's Touch ID
#   zsh projects/xcpng-migration/scripts/memory-ctl.sh list                           # the current entries, one line each
#   zsh projects/xcpng-migration/scripts/memory-ctl.sh show <m-id>                    # one entry's whole chain
#   zsh projects/xcpng-migration/scripts/memory-ctl.sh export                         # the current entries as lessons.md (local)
#
# The JSON file holds one entry's content: { "match": { "fingerprints": [..] | "duty": "..", "pattern": "..", "subject"?: ".." },
# "title", "cause", "fix", "plans": [p-…], "refs": [..] } (a supersede may add "reason"; a draft may add "kind" supersede|retract,
# "target" and "reason"). It is checked HERE first with the broker's own validator (broker/memory.ts validate: limits, one-line
# title, ref shapes, no URLs; plan ids are checked by the broker), so a body over the limits never leaves the Mac.
#
# Credentials (AGENTS.md non-negotiable 2): writes use the Mac-only admin token BROKER_ADMIN_TOKEN, reads the ordinary
# BROKER_TOKEN; each is loaded through secrets.sh secret_load, taken out of the environment again at once (no child process
# inherits it), and reaches curl only as a config file on its standard input (-K -): never an argument (ps shows those), never
# a file. The request body goes from a mode-600 scratch file that is removed on exit. BROKER_URL must name the loopback (the
# admin token never leaves the Mac). Overrides for the stub test only: BROKER_URL, VMH_KEYCHAIN (secrets.sh), MEMORY_NODE.
# export (roadmap 3.3, Task 6): reads GET /v1/memory with the ordinary token (never the admin token: it works while the admin routes
# cannot be reached, only writes need them) and hands the answer to memory-lessons.ts, which writes ~/.local/share/vmh000-xcpng/
# memory/lessons.md (mode 600, folder 700; MEMORY_LESSONS_FILE overrides the path for tests) and refuses any path inside the repository.
# Every message is one line: ADDED / SUPERSEDED / RETRACTED / DRAFTED / REFUSED / FAILED (list and show print the entries), and at
# most one WARNING line before it (final fix wave M10: a match pattern with free-standing digits; the write still goes ahead).
# A supersede or retract of an entry the OWNER confirmed is refused by the broker (409, final review I1): it prints as one
# REFUSED line naming the entry; file a draft for the owner instead (memory-ctl.sh draft, with "kind" and "target").
set -u
setopt pipefail
here=${0:A:h}
memory_ts=$here/../../management-agent/broker/memory.ts
BROKER=${BROKER_URL:-http://127.0.0.1:8471}
node_bin=${MEMORY_NODE:-$(command -v node)}
[[ -n $node_bin && -x $node_bin ]] || { print -r -- "FAILED: node not found (MEMORY_NODE or PATH)"; exit 1; }
# The admin token goes only to the broker on this Mac: a loopback URL with a port and nothing else.
[[ $BROKER =~ '^http://(127\.0\.0\.1|localhost):[0-9]{1,5}$' ]] || { print -r -- "REFUSED: BROKER_URL must be http://127.0.0.1:<port> or http://localhost:<port>"; exit 1; }

work=$(mktemp -d "${TMPDIR:-/tmp}/memory-ctl.XXXXXX") || { print -r -- "FAILED: no scratch folder"; exit 1; }
chmod 700 $work
trap '/bin/rm -rf $work' EXIT
body=$work/body.json

# load_token NAME: the named Keychain item into this shell only (secret_load exports it; typeset +x takes the export away, so
# curl, node and every other child start without it). BROKER_TOKEN may come from the caller's environment (as hardware-ctl.sh).
load_token() {
  if [[ $1 == BROKER_TOKEN && -n ${BROKER_TOKEN:-} ]]; then typeset +x BROKER_TOKEN; return 0; fi
  source $here/secrets.sh && secret_load $1 >/dev/null 2>&1 || { print -r -- "FAILED: $1 is not in the Keychain${2:+ ($2)}"; return 1; }
  typeset +x $1
}

# call METHOD PATH TOKEN_NAME [BODY_FILE]: the broker's answer in $work/answer, the HTTP status in $http. The token reaches curl
# as `header = "Authorization: Bearer …"` on standard input (-K -).
http=""
call() {
  local method=$1 rel=$2 tokname=$3 file=${4:-}
  local -a extra
  [[ -n $file ]] && extra=(-H 'content-type: application/json' --data-binary @$file)
  http=$({ print -r -- "header = \"Authorization: Bearer ${(P)tokname}\""; } | curl -s --max-time 20 -K - -X $method $extra -o $work/answer -w '%{http_code}' "$BROKER$rel")
  [[ $? == 0 && -n $http && $http != 000 ]] || { print -r -- "FAILED: the broker at $BROKER did not answer"; return 1; }
}

# Node: build and check a request body (argv: mode, memory.ts, output file, target, reason; content JSON on stdin for the modes
# that carry content). Prints OK, or REFUSED: <why> (one line). The validator is the broker's own (no store is touched:
# createMemory makes no file until something is written, and validate writes nothing).
prep_js='
const fs = await import("node:fs"); const os = await import("node:os"); const path = await import("node:path");
const [mode, memoryTs, out, target, reason] = process.argv.slice(1);
const { createMemory } = await import(memoryTs);
const say = (t) => { console.log(String(t).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").slice(0, 300)); };
let c = null;
if (mode !== "retract") {
  try { c = JSON.parse(fs.readFileSync(0, "utf8")); } catch { say("REFUSED: the content is not JSON"); process.exit(1); }
  if (!c || typeof c !== "object" || Array.isArray(c)) { say("REFUSED: the content must be a JSON object"); process.exit(1); }
}
const kind = mode === "draft" ? (c.kind ?? "entry") : mode === "add" ? "entry" : mode;
const store = createMemory(path.join(os.tmpdir(), "memory-ctl-validate-never-written"), { now: () => new Date(), scrub: (t) => t, planExists: () => true });
if (kind !== "retract") { const v = store.validate(c); if (!v.ok) { say(`REFUSED: ${v.why}`); process.exit(1); } }
// Final fix wave M10: the agent matches a pattern against alert text after ledger.ts normaliseAlert, which folds every
// free-standing number to <n> (a digit run not right after a letter, nor after - _ @ that follows a letter or digit, nor after
// HTTP, exit, status, code, errno or signal). Digits like that in a pattern can then never match: warn on stderr (one line;
// the write still goes ahead, since the pattern is valid), so the author can write * in their place.
const pat = c && c.match && typeof c.match.pattern === "string" ? c.match.pattern : "";
const loose = [];
for (const m of pat.matchAll(/\d+(?:\.\d+)*/g)) {
  const i = m.index, p1 = pat[i - 1] ?? "", p2 = pat[i - 2] ?? "";
  if (/[A-Za-z]/.test(p1) || (/[-_@]/.test(p1) && /[A-Za-z0-9]/.test(p2))) continue;
  if (/\b(?:HTTP|exit|status|code|errno|signal)[ =:]$/i.test(pat.slice(Math.max(0, i - 8), i))) continue;
  loose.push(m[0]);
}
if (loose.length) process.stderr.write(`WARNING: match.pattern holds free-standing digits (${loose.slice(0, 5).join(", ").replace(/[^0-9., ]/g, "")}); alert text folds them to <n> before matching, so this pattern may never match: write * in their place\n`);
const pick = (x) => ({ match: x.match, title: x.title, cause: x.cause, fix: x.fix, plans: x.plans ?? [], refs: x.refs ?? [] });
let b;
if (mode === "add") b = pick(c);
else if (mode === "supersede") b = { ...pick(c), target, ...(c.reason !== undefined ? { reason: c.reason } : {}) };
else if (mode === "retract") b = { target, reason };
else {
  if (kind !== "entry" && kind !== "supersede" && kind !== "retract") { say("REFUSED: kind must be entry, supersede or retract"); process.exit(1); }
  b = kind === "retract" ? { kind, target: c.target, reason: c.reason } : { ...pick(c), ...(kind !== "entry" ? { kind, target: c.target } : {}), ...(c.reason !== undefined ? { reason: c.reason } : {}) };
}
fs.writeFileSync(out, JSON.stringify(b), { mode: 0o600 });
say("OK");
'
# Node: one line from the broker's answer (argv: verb, answer file, http status, target). Never prints a token (none is in it).
answer_js='
const fs = await import("node:fs");
const [verb, file, http, target] = process.argv.slice(1);
const flat = (t, n) => String(t ?? "").replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]+/g, " ").slice(0, n);
let j = null; try { j = JSON.parse(fs.readFileSync(file, "utf8")); } catch { j = null; }
if (http !== "201" || !j || typeof j.id !== "string" || !/^[md][1-9][0-9]*$/.test(j.id)) {
  console.log(`REFUSED: HTTP ${flat(http, 3)}: ${flat(j?.error ?? "no readable answer", 300)}`); process.exit(1);
}
const id = j.id;
console.log(verb === "add" ? `ADDED ${id}` : verb === "supersede" ? `SUPERSEDED ${target} BY ${id}` : verb === "retract" ? `RETRACTED ${target} (${id})`
  : `DRAFTED ${id} (the owner confirms or dismisses it on the broker page: /approve/memory)`);
'
# Node: list or show from GET /v1/memory (argv: mode, answer file, http status). Text is flattened to one line per field.
read_js='
const fs = await import("node:fs");
const [mode, file, http] = process.argv.slice(1);
const flat = (t, n) => String(t ?? "").replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]+/g, " ").replace(/ {2,}/g, " ").trim().slice(0, n);
let j = null; try { j = JSON.parse(fs.readFileSync(file, "utf8")); } catch { j = null; }
if (http !== "200" || !j) { console.log(`FAILED: HTTP ${flat(http, 3)}: ${flat(j?.error ?? "no readable answer", 300)}`); process.exit(1); }
const head = (e) => `${flat(e.id, 12)}  ${flat(e.kind, 9).padEnd(9)} ${flat(e.author, 11).padEnd(11)} ${flat(e.at, 10)}  ${flat(e.title, 100)}`;
if (mode === "list") {
  for (const e of Array.isArray(j.current) ? j.current : []) console.log(head(e));
  console.log(`current entries: ${Array.isArray(j.current) ? j.current.length : 0}; drafts waiting for the owner: ${Number.isInteger(j.drafts_open) ? j.drafts_open : "unknown"}`);
} else {
  const h = Array.isArray(j.history) ? j.history : [];
  if (!h.length) { console.log("FAILED: no such entry"); process.exit(1); }
  for (const e of h) {
    console.log(head(e) + (e.target ? `  (target ${flat(e.target, 12)})` : ""));
    const m = e.match ?? {};
    console.log(`  match: ${[m.fingerprints?.length ? `fingerprints ${m.fingerprints.map((f) => flat(f, 16)).join(",")}` : "", m.duty ? `duty ${flat(m.duty, 40)}` : "", m.pattern ? `pattern "${flat(m.pattern, 200)}"` : "", m.subject ? `subject ${flat(m.subject, 64)}` : ""].filter(Boolean).join("; ")}`);
    console.log(`  cause: ${flat(e.cause, 1000)}`);
    if (e.fix) console.log(`  fix: ${flat(e.fix, 1000)}`);
    if (e.plans?.length) console.log(`  plans: ${e.plans.map((p) => flat(p, 44)).join(", ")}`);
    if (e.refs?.length) console.log(`  refs: ${e.refs.map((r) => flat(r, 120)).join(", ")}`);
    if (e.reason) console.log(`  reason: ${flat(e.reason, 300)}`);
  }
}
'

# write VERB ADMIN_PATH [TARGET] [REASON] [CONTENT_SOURCE]: prepare and check the body, then send it with the admin token.
write() {
  local verb=$1 rel=$2 target=${3:-} reason=${4:-} src=${5:-} line
  if [[ $verb == retract ]]; then
    line=$($node_bin --input-type=module -e $prep_js retract $memory_ts $body "$target" "$reason" </dev/null)
  elif [[ $src == - ]]; then
    line=$($node_bin --input-type=module -e $prep_js $verb $memory_ts $body "$target" "")
  else
    [[ -f $src ]] || { print -r -- "REFUSED: no file $src"; return 1; }
    line=$($node_bin --input-type=module -e $prep_js $verb $memory_ts $body "$target" "" <$src)
  fi
  [[ $line == OK ]] || { print -r -- "${line:-FAILED: the content could not be checked}"; return 1; }
  load_token BROKER_ADMIN_TOKEN "scripts/memory-admin-token.sh create, with the owner's OK" || return 1
  call POST $rel BROKER_ADMIN_TOKEN $body || return 1
  $node_bin --input-type=module -e $answer_js $verb $work/answer "$http" "$target"
}

id_ok() { [[ ${1:-} =~ '^m[1-9][0-9]{0,8}$' ]] || { print -r -- "REFUSED: an entry id looks like m<n>"; return 1; }; }

case ${1:-} in
  add)
    [[ $# == 2 ]] || { print -r -- "usage: memory-ctl.sh add <file.json|->"; exit 2; }
    write add /v1/admin/memory/add "" "" "$2"; exit $? ;;
  supersede)
    [[ $# == 3 ]] || { print -r -- "usage: memory-ctl.sh supersede <m-id> <file.json|->"; exit 2; }
    id_ok $2 || exit 1
    write supersede /v1/admin/memory/supersede "$2" "" "$3"; exit $? ;;
  retract)
    [[ $# == 3 && -n $3 ]] || { print -r -- "usage: memory-ctl.sh retract <m-id> \"<reason>\""; exit 2; }
    id_ok $2 || exit 1
    write retract /v1/admin/memory/retract "$2" "$3"; exit $? ;;
  draft)
    [[ $# == 2 ]] || { print -r -- "usage: memory-ctl.sh draft <file.json|->"; exit 2; }
    write draft /v1/admin/memory/draft "" "" "$2"; exit $? ;;
  list)
    load_token BROKER_TOKEN || exit 1
    call GET /v1/memory BROKER_TOKEN || exit 1
    $node_bin --input-type=module -e $read_js list $work/answer "$http"; exit $? ;;
  show)
    [[ $# == 2 ]] || { print -r -- "usage: memory-ctl.sh show <m-id>"; exit 2; }
    id_ok $2 || exit 1
    load_token BROKER_TOKEN || exit 1
    call GET "/v1/memory?history=$2" BROKER_TOKEN || exit 1
    $node_bin --input-type=module -e $read_js show $work/answer "$http"; exit $? ;;
  export)
    [[ $# == 1 ]] || { print -r -- "usage: memory-ctl.sh export"; exit 2; }
    load_token BROKER_TOKEN || exit 1
    call GET /v1/memory BROKER_TOKEN || exit 1
    # stderr dropped: node only warns about the module type there; every result is one line on stdout. Final fix wave M11: a
    # crash (non-zero exit with nothing on stdout) still prints one line, never silence.
    out=$($node_bin $here/memory-lessons.ts $work/answer "$http" 2>/dev/null); rc=$?
    if [[ -n $out ]]; then print -r -- "$out"; elif (( rc != 0 )); then print -r -- "FAILED: lessons export crashed"; fi
    exit $rc ;;
  *)
    print -r -- "usage: memory-ctl.sh add|supersede|retract|draft|list|show|export …"
    exit 2 ;;
esac
