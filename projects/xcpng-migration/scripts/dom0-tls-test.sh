#!/bin/zsh
# dom0-tls-test.sh: offline tests for the dom0 TLS fixes (security findings F4 and F2, 2026-12-02). Touches no host,
# no Keychain and no network: ssh, scp, curl and `security` are stubs on PATH, secrets.sh is a stub that hands out
# fake values, site.conf is a fixture with documentation addresses, and a copy of xo-rotate.mjs runs against a fake
# xo-lib (its import rewritten in the copy) that simulates XO's server entry and records every call.
#
# What it checks:
#   dom0-pin.sh        refuses a missing, malformed or file-path pin; accepts one or two pins; computes a
#                      certificate's pin the way site.conf.example describes; matches against the list.
#   xapi-login-test.sh refuses before the Keychain without a pin; pins BOTH curl calls; on curl exit 90 sends no
#                      logout and says why.
#   xapi-import-raw.sh (F9) refuses before the Keychain without a pin; pins the upload to the same SITE_DOM0_PIN.
#   xo-rotate.mjs      the root password is stored only together with allowUnauthorized: false; the entry is never
#                      enabled unless it reads back verifying (an XO that drops the flag leaves it disabled); the
#                      "disable" phase takes only an unverified entry offline; a verified, connected entry is left
#                      alone; sign-in fallback for a fresh, held XO.
#   xo-dom0-trust.sh   the order check -> read dom0's certificate -> install -> disable entry -> restart -> verify
#                      entry; nothing is installed or restarted when dom0's certificate does not match the pin;
#                      nothing on dom0 is read and nothing restarted when the trust is already in place.
#   rotate-credential.sh XCPNG_ROOT_PASSWORD stops before any pending item or passwd when the pin is missing or XO
#                      cannot be made to verify dom0, and otherwise sends the new password only pinned / verified.
# Usage: zsh projects/xcpng-migration/scripts/dom0-tls-test.sh   (prints PASS/FAIL per check; exit 1 on any FAIL)
set -u
src=${0:A:h}                     # the real scripts/ folder
T=$(mktemp -d "${TMPDIR:-/tmp}/dom0-tls-test.XXXXXX") || exit 1
trap 'command rm -rf -- "$T"' EXIT
fails=0 n=0
ok()  { n=$((n+1)); print -r -- "PASS  $1"; }
bad() { n=$((n+1)); fails=$((fails+1)); print -r -- "FAIL  $1"; }
t()   { if eval "$2"; then ok "$1"; else bad "$1"; fi; }

# ---- fixture project: proj/scripts (copies + stubs), proj/xo-vm, proj/site.conf ----
P=$T/proj; mkdir -p $P/scripts $P/xo-vm $T/bin
for f in site.sh dom0-pin.sh xapi-login-test.sh xapi-import-raw.sh xo-dom0-trust.sh rotate-credential.sh xo-node.sh host-health.sh; do command cp $src/$f $P/scripts/; done
for f in xo-rotate.mjs xo-trust-dom0.sh; do command cp $src/../xo-vm/$f $P/xo-vm/; done
# A real certificate stands in for dom0's (made here, never a site value) and a second one for an impostor. Like
# dom0's own, they carry only a subjectAltName (no CA:TRUE, no keyUsage); a third one, made with openssl's default
# extensions (basicConstraints CA:TRUE), stands for a certificate that could act as a CA (review note n1).
OSSL=openssl
printf '[r]\ndistinguished_name=d\n[d]\n[leaf]\nsubjectAltName=IP:192.0.2.7\n[nsca]\nsubjectAltName=IP:192.0.2.7\nnsCertType=sslCA\n' > $T/leaf.cnf
for who in dom0 other; do
  $OSSL req -x509 -newkey rsa:2048 -nodes -keyout $T/$who.key -out $T/$who.pem -days 2 -subj "/CN=$who" \
    -config $T/leaf.cnf -extensions leaf >/dev/null 2>&1 || { print -u2 "cannot make a test certificate with openssl"; exit 1; }
done
$OSSL req -x509 -newkey rsa:2048 -nodes -keyout $T/ca.key -out $T/ca.pem -days 2 -subj "/CN=ca" >/dev/null 2>&1 &&
  $OSSL x509 -in $T/ca.pem -noout -text | grep -q 'CA:TRUE' || { print -u2 "cannot make a CA test certificate"; exit 1; }
pin_of() { $OSSL x509 -in $1 -noout -pubkey | $OSSL pkey -pubin -outform DER | $OSSL dgst -sha256 -binary | $OSSL base64 -A; }
# A leaf whose only CA marking is the legacy Netscape Cert Type "SSL CA" (re-review hardening 2).
$OSSL req -x509 -newkey rsa:2048 -nodes -keyout $T/nsca.key -out $T/nsca.pem -days 2 -subj "/CN=nsca" \
  -config $T/leaf.cnf -extensions nsca >/dev/null 2>&1 &&
  $OSSL x509 -in $T/nsca.pem -noout -text | grep -q 'SSL CA' && ! $OSSL x509 -in $T/nsca.pem -noout -text | grep -qE 'CA:TRUE|Certificate Sign' ||
  { print -u2 "cannot make a Netscape SSL CA test certificate"; exit 1; }
PIN="sha256//$(pin_of $T/dom0.pem)"; OTHER="sha256//$(pin_of $T/other.pem)"; CAPIN="sha256//$(pin_of $T/ca.pem)"
NSPIN="sha256//$(pin_of $T/nsca.pem)"
write_conf() {   # write_conf [extra line]
  print -r -- "SITE_HOST_NAME=host-01
SITE_DOM0=192.0.2.7
SITE_XO=192.0.2.8
SITE_ILO=192.0.2.3
SITE_AGW=192.0.2.9
SITE_LAN_PREFIX=192.0.2
SITE_LAN_GW=192.0.2.1
SITE_DNS1=192.0.2.1
SITE_DNS2=198.51.100.254
SITE_DOMAIN=lab.example
SITE_SBX_PREFIX=10.99
SITE_GUESTS=\"win-01 rhel-01\"
SITE_LINUX_GUEST=rhel-01
SITE_LINUX_GUEST_ADDR=192.0.2.17
SITE_WINDOWS_GUEST=win-01
${1-}" > $P/site.conf
}
LOG=$T/calls.log
# Stub secrets.sh: fake values, every load/put recorded (names only).
cat > $P/scripts/secrets.sh <<'EOF'
VMH_SERVICE=test-service; VMH_KEYCHAIN=/nonexistent.keychain
secret_load() { local n; for n in "$@"; do print -r -- "secret_load $n" >> $LOG; typeset -gx "$n=fake-$n"; done; }
secret_get()  { print -r -- "secret_get $1" >> $LOG; print -rn -- "fake-$1"; }
secret_put()  { cat >/dev/null; print -r -- "secret_put $1" >> $LOG; }
secret_new()  { print -rn -- fakenewvalue; }
EOF
# Stub xo-api.sh (only `check` reads it).
print -r -- 'print -rn -- "${FAKE_XOAPI-[]}"' > $P/scripts/xo-api.sh
# Stub curl: records whether it was pinned and to what; answers a XAPI login, or fails like a pin mismatch.
cat > $T/bin/curl <<'EOF'
#!/bin/zsh
body=$(cat); pin=none
for ((i=1; i<=$#; i++)); do [[ ${@[i]} == --pinnedpubkey ]] && pin=${@[i+1]}; done
m=other; [[ $body == *login_with_password* ]] && m=login; [[ $body == *session.logout* ]] && m=logout
print -r -- "curl $m pin=$pin" >> $LOG
(( ${FAKE_CURL_RC:-0} )) && exit $FAKE_CURL_RC
[[ $m == login ]] && print -r -- '{"result":"OpaqueRef:test"}'
exit 0
EOF
# Stub security (rotate-credential.sh's discard): never touches a real keychain.
print -r -- '#!/bin/zsh
print -r -- "security $1" >> $LOG' > $T/bin/security
# Stub scp: nothing to copy (the "remote" runs the fixture's own files).
print -r -- '#!/bin/zsh
exit 0' > $T/bin/scp
# Stub ssh: dispatches on what the real scripts send.
cat > $T/bin/ssh <<'EOF'
#!/bin/zsh
cmd=${@[-1]}
case $cmd in
  'mktemp -d')                       # xo-node.sh: the private folder on the XO VM
    print -r -- "ssh xo mktemp" >> $LOG; print /tmp/tmp.TestDir1 ;;
  *"sudo -n bash -s -- 'check'"*)
    cat >/dev/null; print -r -- "ssh xo check ${${cmd##*\'check\' \'}%\'}" >> $LOG
    # The fake XO VM holds the certificate pinned at install time (file installed-pin); the check passes only for
    # exactly the pin it is asked about, as xo-trust-dom0.sh's pin_in does for one value.
    if [[ -e $FAKE_DIR/trusted && $cmd == *"$(cat $FAKE_DIR/installed-pin 2>/dev/null)"* ]]; then print TRUST_OK; ok=1
    else print "TRUST_MISSING no /etc/xo-server/dom0-ca.pem or another certificate"; ok=0; fi
    print "HOLD ${FAKE_HOLD:-no}"; (( ok )) && exit 0 || exit 3 ;;
  *"sudo -n bash -s -- 'install'"*)
    cat >/dev/null; print -r -- "ssh xo install" >> $LOG; touch $FAKE_DIR/installed
    p=${cmd#*\'install\' \'*\' \'}; print -r -- "${p%%\'*}" > $FAKE_DIR/installed-pin; print INSTALLED ;;
  *"sudo -n bash -s -- 'restart'"*)
    cat >/dev/null; print -r -- "ssh xo restart" >> $LOG
    # The restart activates an installed trust, and xo-server reconnects every enabled entry with its CURRENT flag.
    [[ -e $FAKE_DIR/installed ]] && touch $FAKE_DIR/trusted
    node -e '
      const fs = require("fs"); const f = process.env.FAKE_XO_STATE; const st = JSON.parse(fs.readFileSync(f, "utf8"))
      for (const s of st.servers) if (s.enabled !== false) {
        if (s.allowUnauthorized) { s.status = "connected"; fs.appendFileSync(process.env.LOG, "xo LOGIN_UNVERIFIED at restart\n") }
        else s.status = fs.existsSync(process.env.FAKE_DIR + "/trusted") ? "connected" : "disconnected"
      }
      fs.writeFileSync(f, JSON.stringify(st))'
    print RESTARTED ;;
  *'openssl x509 -in /etc/xensource/xapi-ssl.pem'*)
    print -r -- "ssh dom0 read-cert" >> $LOG; cat ${FAKE_DOM0_CERT:?} ;;
  *passwd*)
    cat >/dev/null; print -r -- "ssh dom0 passwd" >> $LOG ;;
  *"node '/tmp/tmp.TestDir1'/'xo-rotate.mjs'; rc=\$?; rm -rf '/tmp/tmp.TestDir1'"*)
    print -r -- "ssh xo xo-rotate" >> $LOG
    node $FAKE_ROTATE ;;
  *) print -r -- "ssh UNEXPECTED $cmd" >> $LOG; exit 99 ;;
esac
EOF
chmod +x $T/bin/*
# The copy of xo-rotate.mjs imports the fake xo-lib below instead of the XO checkout's, and waits 5 ms instead of
# seconds; both lines must exist exactly once (a reworded line fails the run rather than testing the real XO).
/usr/bin/python3 -I - $P/xo-vm/xo-rotate.mjs $T/fake-xo-lib.mjs <<'PYEOF' || { print -u2 "cannot prepare the xo-rotate.mjs copy"; exit 1; }
import sys
p, lib = sys.argv[1:3]; s = open(p).read()
for a, b in [("'/opt/xo/xen-orchestra/packages/xo-lib/dist/index.js'", repr(lib)),
             ("setTimeout(r, ms)", "setTimeout(r, 5)")]:
    assert s.count(a) == 1, a
    s = s.replace(a, b)
open(p, "w").write(s)
PYEOF
# Fake xo-lib: one class, state in FAKE_XO_STATE, every call appended to LOG (no password values).
cat > $T/fake-xo-lib.mjs <<'EOF'
import fs from 'node:fs'
const f = process.env.FAKE_XO_STATE, L = process.env.LOG
const load = () => JSON.parse(fs.readFileSync(f, 'utf8')), save = s => fs.writeFileSync(f, JSON.stringify(s))
const log = m => fs.appendFileSync(L, `xo ${m}\n`)
export default class Xo {
  async open() {}
  async close() {}
  async signIn(c) {
    const st = load()
    if (c.token ? c.token === st.token : (c.email === st.ownerEmail && c.password === st.ownerPassword && st.ownerExists)) return
    log('signIn REFUSED'); throw new Error('invalid credentials')
  }
  async call(method, p = {}) {
    const st = load(), s = st.servers.find(x => x.id === p.id)
    switch (method) {
      case 'server.getAll': return st.servers.map(x => ({ ...x }))
      // As xo-server's disconnectXenServer: an entry already disabled AND disconnected is refused.
      case 'server.disable':
        if (s.status === 'disconnected' && s.enabled === false) throw new Error('incorrect state: expected connected')
        log('server.disable'); s.enabled = false; s.status = 'disconnected'; break
      case 'server.set': {
        if (s.status !== 'disconnected') throw new Error('this entry require disconnecting the server to update it')
        log(`server.set allowUnauthorized=${p.allowUnauthorized} password=${p.password !== undefined ? 'yes' : 'no'}`)
        if (p.allowUnauthorized !== undefined && !st.dropFlag) s.allowUnauthorized = p.allowUnauthorized
        if (p.password !== undefined) s.passwordSet = true
        break
      }
      // As xo-server's connectXenServer: only from "disconnected", enabled is set first, and the call waits for the
      // connection, so a refused TLS handshake makes server.enable itself fail.
      case 'server.enable':
        if (s.status !== 'disconnected') throw new Error('incorrect state: expected disconnected')
        s.enabled = true
        if (s.allowUnauthorized) { s.status = 'connected'; log('server.enable LOGIN_UNVERIFIED') }
        else if (st.trusted || fs.existsSync(process.env.FAKE_DIR + '/trusted')) { s.status = 'connected'; log('server.enable LOGIN_VERIFIED') }
        else { s.status = 'disconnected'; log('server.enable TLS_REFUSED'); save(st); throw new Error('self-signed certificate') }
        break
      default: throw new Error(`fake: ${method} not simulated`)
    }
    save(st)
  }
}
EOF
export LOG FAKE_DIR=$T/fake FAKE_XO_STATE=$T/xo-state.json FAKE_ROTATE=$P/xo-vm/xo-rotate.mjs
export FAKE_DOM0_CERT=$T/dom0.pem PATH=$T/bin:$PATH NODE_NO_WARNINGS=1
reset() {   # reset <allowUnauthorized> <status> [enabled] [extra JSON fields]: fresh call log and XO state
  : > $LOG; command rm -rf -- $FAKE_DIR; mkdir -p $FAKE_DIR
  print -r -- "{\"token\":\"fake-XO_AGENT_TOKEN\",\"ownerEmail\":\"fake-XO_ADMIN_EMAIL\",\"ownerPassword\":\"fake-XO_ADMIN_PASSWORD\",\"ownerExists\":true,
    \"servers\":[{\"id\":\"s1\",\"host\":\"192.0.2.7\",\"allowUnauthorized\":$1,\"status\":\"$2\",\"enabled\":${3:-true}}]${4:+,$4}}" > $FAKE_XO_STATE
}
calls() { grep -vE '^(secret_|ssh xo mktemp)' $LOG | sed 's/^ssh xo check .*/ssh xo check/' | tr '\n' '|'; }
rot() { node $P/xo-vm/xo-rotate.mjs; }

# ---- dom0-pin.sh ----
pinchk() { ( SITE_DOM0_PIN=$1 source $P/scripts/dom0-pin.sh 2>/dev/null ) }
t "pin: missing is refused"            '! pinchk ""'
t "pin: malformed is refused"          '! pinchk "sha256//short="'
t "pin: a file path is refused"        '! pinchk "/etc/passwd"'
t "pin: one value is accepted"         'pinchk "$PIN"'
t "pin: two values are accepted"       'pinchk "$OTHER;$PIN"'
t "pin: trailing junk is refused"      '! pinchk "$PIN;"'
got=$( SITE_DOM0_PIN=$PIN; source $P/scripts/dom0-pin.sh; dom0_pin_of_pem < $T/dom0.pem )
t "pin: dom0_pin_of_pem gives the site.conf.example pin" '[[ $got == $PIN ]]'
t "pin: dom0_pin_of_pem refuses a non-certificate" '! ( SITE_DOM0_PIN=$PIN; source $P/scripts/dom0-pin.sh; print junk | dom0_pin_of_pem >/dev/null )'
t "pin: matches one of two"            '( SITE_DOM0_PIN="$OTHER;$PIN"; source $P/scripts/dom0-pin.sh; dom0_pin_matches $PIN )'
t "pin: no match for another key"      '! ( SITE_DOM0_PIN=$PIN; source $P/scripts/dom0-pin.sh; dom0_pin_matches $OTHER )'

# ---- xapi-login-test.sh (F4) ----
write_conf
: > $LOG; out=$(zsh $P/scripts/xapi-login-test.sh 2>&1); rc=$?
t "login test: no pin -> refused (exit 1)" '(( rc == 1 )) && [[ $out == *SITE_DOM0_PIN* ]]'
t "login test: no pin -> Keychain not read, nothing sent" '! grep -q . $LOG'
write_conf "SITE_DOM0_PIN=$PIN"
: > $LOG; out=$(zsh $P/scripts/xapi-login-test.sh 2>&1); rc=$?
t "login test: OK with the pin" '(( rc == 0 )) && [[ $out == *OK* ]]'
t "login test: login and logout both pinned" '[[ $(calls) == "curl login pin=$PIN|curl logout pin=$PIN|" ]]'
: > $LOG; out=$(FAKE_CURL_RC=90 zsh $P/scripts/xapi-login-test.sh 2>&1); rc=$?
t "login test: pin mismatch (curl 90) -> FAILED, explained" '(( rc == 1 )) && [[ $out == *"exit 90"* && $out == *FAILED* ]]'
t "login test: pin mismatch -> no logout call" '[[ $(calls) == "curl login pin=$PIN|" ]]'

# ---- xapi-import-raw.sh (F9, on the same pin) ----
print -r -- img > $T/disk.raw
write_conf
: > $LOG; out=$(zsh $P/scripts/xapi-import-raw.sh vdi-1 $T/disk.raw 2>&1); rc=$?
t "import: no pin -> refused before the Keychain, nothing sent" '(( rc == 1 )) && [[ -z $(cat $LOG) ]]'
write_conf "SITE_DOM0_PIN=$PIN"
: > $LOG; out=$(zsh $P/scripts/xapi-import-raw.sh vdi-1 $T/disk.raw 2>&1); rc=$?
t "import: upload pinned to SITE_DOM0_PIN, no SSH needed" '(( rc == 0 )) && [[ $(calls) == "curl other pin=$PIN|" ]]'
: > $LOG; out=$(FAKE_CURL_RC=90 zsh $P/scripts/xapi-import-raw.sh vdi-1 $T/disk.raw 2>&1); rc=$?
t "import: pin mismatch -> exit 90, explained" '(( rc == 90 )) && [[ $out == *"exit 90"* ]]'

# ---- xo-rotate.mjs against the fake XO (F2) ----
reset true connected
out=$(print -r -- '{"token":"fake-XO_AGENT_TOKEN","users":[],"server":{"host":"192.0.2.7","newPassword":"np"}}' | FAKE_DIR=$FAKE_DIR rot); rc=$?
# No trust in xo-server: the verified login fails at TLS, so the run must FAIL without any unverified login.
t "rotate: without xo-server trust the reconnect fails closed, password stored only with the flag off" \
  '(( rc == 1 )) && [[ $(calls) == "xo server.disable|xo server.set allowUnauthorized=false password=yes|xo server.enable TLS_REFUSED|" ]]'
reset true connected; touch $FAKE_DIR/trusted
out=$(print -r -- '{"token":"fake-XO_AGENT_TOKEN","users":[],"server":{"host":"192.0.2.7","newPassword":"np"}}' | rot); rc=$?
t "rotate: with trust -> OK, verified login only" \
  '(( rc == 0 )) && [[ $(calls) == "xo server.disable|xo server.set allowUnauthorized=false password=yes|xo server.enable LOGIN_VERIFIED|" ]]'
reset true connected true '"dropFlag":true'; touch $FAKE_DIR/trusted
out=$(print -r -- '{"token":"fake-XO_AGENT_TOKEN","users":[],"server":{"host":"192.0.2.7","newPassword":"np"}}' | rot); rc=$?
t "rotate: XO drops the flag -> FAILED, entry left disabled, never enabled" \
  '(( rc == 1 )) && [[ $out == *"left DISABLED"* && $(calls) != *server.enable* ]]'
reset false connected
out=$(print -r -- '{"token":"fake-XO_AGENT_TOKEN","users":[],"server":{"host":"192.0.2.7"}}' | rot); rc=$?
t "verify: verified + connected entry is left alone" '(( rc == 0 )) && [[ -z $(calls) ]]'
reset true connected
out=$(print -r -- '{"token":"fake-XO_AGENT_TOKEN","users":[],"server":{"host":"192.0.2.7","phase":"disable"}}' | rot); rc=$?
t "disable: unverified entry is taken offline" '(( rc == 0 )) && [[ $out == *DISABLED_BY_US* && $(calls) == "xo server.disable|" ]]'
reset false connected
out=$(print -r -- '{"token":"fake-XO_AGENT_TOKEN","users":[],"server":{"host":"192.0.2.7","phase":"disable"}}' | rot); rc=$?
t "disable: verified entry stays connected" '(( rc == 0 )) && [[ -z $(calls) ]]'
reset false disconnected false; touch $FAKE_DIR/trusted
out=$(print -r -- '{"token":"fake-XO_AGENT_TOKEN","users":[],"server":{"host":"192.0.2.7"}}' | rot); rc=$?
t "verify: an entry the owner disabled stays disabled" '(( rc == 0 )) && [[ $(calls) != *server.enable* ]]'
out=$(print -r -- '{"token":"fake-XO_AGENT_TOKEN","users":[],"server":{"host":"192.0.2.7","reenable":true}}' | rot); rc=$?
t "verify: reenable brings back an entry the disable phase took offline" '(( rc == 0 )) && [[ $(calls) == *"server.enable LOGIN_VERIFIED"* ]]'
reset true connected true '"ownerExists":false'
out=$(print -r -- '{"auth":[{"email":"fake-XO_ADMIN_EMAIL","password":"fake-XO_ADMIN_PASSWORD"}],"users":[],"server":{"host":"192.0.2.7","phase":"disable","allowNoSignIn":true}}' | rot); rc=$?
t "fresh XO: no owner sign-in is accepted only with allowNoSignIn" '(( rc == 0 )) && [[ $out == *"no owner sign-in"* ]]'
out=$(print -r -- '{"auth":[{"email":"fake-XO_ADMIN_EMAIL","password":"fake-XO_ADMIN_PASSWORD"}],"users":[],"server":{"host":"192.0.2.7","phase":"disable"}}' | rot); rc=$?
t "fresh XO: without allowNoSignIn a refused sign-in fails" '(( rc == 1 ))'

# ---- xo-dom0-trust.sh ensure (F2 order) ----
write_conf "SITE_DOM0_PIN=$PIN"
reset true connected
out=$(zsh $P/scripts/xo-dom0-trust.sh ensure 2>&1); rc=$?
t "ensure: first run order is check, read cert, install, disable, restart, verify" \
  '(( rc == 0 )) && [[ $(calls) == "ssh xo check|ssh dom0 read-cert|ssh xo install|ssh xo xo-rotate|xo server.disable|ssh xo restart|ssh xo xo-rotate|xo server.set allowUnauthorized=false password=no|xo server.enable LOGIN_VERIFIED|" ]]'
t "ensure: never an unverified login (not even at the restart)" '[[ $(calls) != *LOGIN_UNVERIFIED* ]]'
: > $LOG
out=$(zsh $P/scripts/xo-dom0-trust.sh ensure 2>&1); rc=$?
t "ensure: second run changes nothing and does not read dom0" '(( rc == 0 )) && [[ $(calls) == "ssh xo check|ssh xo xo-rotate|" ]]'
reset true connected
out=$(FAKE_DOM0_CERT=$T/other.pem zsh $P/scripts/xo-dom0-trust.sh ensure 2>&1); rc=$?
t "ensure: dom0 certificate not matching the pin -> nothing installed or restarted" \
  '(( rc == 1 )) && [[ $(calls) == "ssh xo check|ssh dom0 read-cert|" ]]'
write_conf
reset true connected
out=$(zsh $P/scripts/xo-dom0-trust.sh ensure 2>&1); rc=$?
t "ensure: no SITE_DOM0_PIN -> refused before any remote call" '(( rc == 1 )) && [[ -z $(calls) ]]'
write_conf "SITE_DOM0_PIN=$PIN"
reset true connected true '"ownerExists":false'
out=$(FAKE_HOLD=yes zsh $P/scripts/xo-dom0-trust.sh ensure-setup 2>&1); rc=$?
t "ensure-setup: fresh held XO -> trust installed, restart, no entry touched" \
  '(( rc == 0 )) && [[ $(calls) == *"ssh xo restart"* && $(calls) != *server.* ]]'
reset true connected true '"ownerExists":false'
out=$(FAKE_HOLD=no zsh $P/scripts/xo-dom0-trust.sh ensure-setup 2>&1); rc=$?
t "ensure-setup: owner cannot sign in and no hold -> no restart" '(( rc == 1 )) && [[ $(calls) != *"ssh xo restart"* ]]'
reset false connected; touch $FAKE_DIR/trusted
out=$(FAKE_XOAPI='[{"host":"192.0.2.7","allowUnauthorized":false,"status":"connected"}]' zsh $P/scripts/xo-dom0-trust.sh check 2>&1); rc=$?
t "check: trusted and verifying -> exit 0" '(( rc == 0 ))'
out=$(FAKE_XOAPI='[{"host":"192.0.2.7","allowUnauthorized":true,"status":"connected"}]' zsh $P/scripts/xo-dom0-trust.sh check 2>&1); rc=$?
t "check: entry not verifying -> exit 1" '(( rc == 1 )) && [[ $out == *"DOES NOT verify"* ]]'

# ---- review O2 / n1 / n2 on xo-dom0-trust.sh ----
reset false connected; touch $FAKE_DIR/trusted; print -r -- "$PIN" > $FAKE_DIR/installed-pin
out=$(FAKE_XOAPI='[{"host":"192.0.2.7","status":"connected"}]' zsh $P/scripts/xo-dom0-trust.sh check 2>&1); rc=$?
t "check (O2): allowUnauthorized missing from XO's answer -> unknown, exit 1" '(( rc == 1 )) && [[ $out == *"unknown"* ]]'
write_conf "SITE_DOM0_PIN=$CAPIN"
reset true connected
out=$(FAKE_DOM0_CERT=$T/ca.pem zsh $P/scripts/xo-dom0-trust.sh ensure 2>&1); rc=$?
t "ensure (n1): a dom0 certificate that could act as a CA is refused before install" \
  '(( rc == 1 )) && [[ $out == *"act as a CA"* && $(calls) != *"ssh xo install"* ]]'
write_conf "SITE_DOM0_PIN=$NSPIN"
reset true connected
out=$(FAKE_DOM0_CERT=$T/nsca.pem zsh $P/scripts/xo-dom0-trust.sh ensure 2>&1); rc=$?
t "ensure (re-review): a Netscape 'SSL CA' certificate is refused before install" \
  '(( rc == 1 )) && [[ $out == *"act as a CA"* && $(calls) != *"ssh xo install"* ]]'
# The XO-side is_ca, taken from xo-trust-dom0.sh itself and run in bash against each test certificate.
isca() { bash -c "$(sed -n '/^is_ca() {/,/^}/p' $P/xo-vm/xo-trust-dom0.sh)"$'\n'"is_ca $1"; }
t "xo-trust-dom0.sh is_ca: CA:TRUE, SSL CA refused; dom0-like leaf accepted" \
  'isca $T/ca.pem && isca $T/nsca.pem && ! isca $T/dom0.pem'
write_conf "SITE_DOM0_PIN=$PIN"
reset true connected; touch $FAKE_DIR/trusted; print -r -- "$PIN" > $FAKE_DIR/installed-pin
write_conf "SITE_DOM0_PIN=$PIN;$OTHER"
: > $LOG
out=$(FAKE_DOM0_CERT=$T/other.pem zsh $P/scripts/xo-dom0-trust.sh ensure 2>&1); rc=$?
t "ensure (n2): two pins, dom0 now shows the NEW certificate -> XO checked against it and re-installed" \
  '(( rc == 0 )) && [[ $(grep "^ssh xo check" $LOG | head -1) == "ssh xo check $OTHER" && $(calls) == *"ssh xo install"* && $(cat $FAKE_DIR/installed-pin) == $OTHER ]]'
: > $LOG
out=$(FAKE_DOM0_CERT=$T/other.pem zsh $P/scripts/xo-dom0-trust.sh ensure 2>&1); rc=$?
t "ensure (n2): two pins, XO already holds dom0's current certificate -> nothing installed" \
  '(( rc == 0 )) && [[ $(calls) != *"ssh xo install"* ]]'
write_conf "SITE_DOM0_PIN=$PIN"
: > $LOG
out=$(zsh $P/scripts/xo-dom0-trust.sh check 2>&1)
t "check (n2): one pin -> dom0 is not contacted" '[[ $(calls) != *"ssh dom0"* ]]'

# ---- host-health.sh: XO verifies dom0 certificate (review O1(b), O2) ----
hh() { FAKE_XOAPI=$1 HOST_HEALTH_PREFLIGHT=${2-} zsh $P/scripts/host-health.sh 2>/dev/null | grep 'XO verifies dom0 certificate'; }
t "health: allowUnauthorized false -> PASS"          '[[ $(hh "[{\"status\":\"connected\",\"allowUnauthorized\":false}]") == PASS* ]]'
t "health: allowUnauthorized true -> FAIL (alerts)"   '[[ $(hh "[{\"status\":\"connected\",\"allowUnauthorized\":true}]") == FAIL* ]]'
t "health: field missing -> FAIL, not PASS (O2)"      '[[ $(hh "[{\"status\":\"connected\"}]") == FAIL* ]]'
t "health: in the patch preflight true is INFO only"  '[[ $(hh "[{\"status\":\"connected\",\"allowUnauthorized\":true}]" 1) == INFO*NOT\ VERIFYING* ]]'
t "health: XO did not answer -> INFO not checked"     '[[ $(hh "") == INFO*"not checked"* ]]'
t "patch-monthly.sh runs host-health.sh with HOST_HEALTH_PREFLIGHT=1" 'grep -q "HOST_HEALTH_PREFLIGHT=1 zsh \$here/host-health.sh" $src/patch-monthly.sh'

# ---- xo-node.sh (review note n3): helpers run from a private mktemp folder, never a fixed /tmp path ----
: > $LOG
out=$(print -r -- '{"token":"fake-XO_AGENT_TOKEN","users":[],"server":{"host":"192.0.2.7"}}' | ( source $P/scripts/site.sh; source $P/scripts/xo-node.sh; xo_node $P/xo-vm/xo-rotate.mjs ) 2>&1); rc=$?
t "xo-node: mktemp first, then the run from that folder (removed in the same command)" \
  '[[ $(grep -cE "^ssh xo (mktemp|xo-rotate)" $LOG) == 2 && $(head -1 $LOG) == "ssh xo mktemp" ]]'
t "xo-node: no fixed /tmp/xo-*.mjs path left in the scripts (comments aside)" '! grep -hv "^[[:space:]]*#" $src/xo-node.sh $src/rotate-credential.sh $src/xo-dom0-trust.sh $src/xo-setup.sh $src/xo-backup.sh | grep -q "/tmp/xo-"'

# ---- rotate-credential.sh XCPNG_ROOT_PASSWORD (F4 + F2) ----
write_conf
reset true connected
out=$(zsh $P/scripts/rotate-credential.sh XCPNG_ROOT_PASSWORD 2>&1); rc=$?
t "rotation: no pin -> stops before any pending item or passwd" '(( rc == 1 )) && ! grep -q secret_put $LOG && [[ $(calls) != *passwd* ]]'
write_conf "SITE_DOM0_PIN=$PIN"
reset true connected
out=$(FAKE_DOM0_CERT=$T/other.pem zsh $P/scripts/rotate-credential.sh XCPNG_ROOT_PASSWORD 2>&1); rc=$?
t "rotation: XO cannot be made to verify dom0 -> stops before any pending item or passwd" \
  '(( rc == 1 )) && ! grep -q secret_put $LOG && [[ $(calls) != *passwd* ]]'
reset true connected
out=$(zsh $P/scripts/rotate-credential.sh XCPNG_ROOT_PASSWORD 2>&1); rc=$?
t "rotation: full run OK (trust, pend, passwd, pinned proof, XO verified, promote)" \
  '(( rc == 0 )) && [[ $(calls) == *"ssh xo restart"*"ssh dom0 passwd|curl login pin=$PIN|curl logout pin=$PIN|ssh xo xo-rotate|xo server.disable|xo server.set allowUnauthorized=false password=yes|xo server.enable LOGIN_VERIFIED|"* ]] && grep -q "secret_put XCPNG_ROOT_PASSWORD$" $LOG'
t "rotation: no unverified login anywhere" '[[ $(calls) != *LOGIN_UNVERIFIED* ]]'

print -r -- "$((n-fails))/$n passed"
(( fails == 0 )) && print DOM0_TLS_TEST_PASS || { print DOM0_TLS_TEST_FAIL; exit 1; }
