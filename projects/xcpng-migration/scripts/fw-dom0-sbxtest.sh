#!/bin/zsh
# fw-dom0-sbxtest.sh <sandbox>: runs host/fw-dom0.sh's real subcommands in one of YOUR disposable sandboxes (sbx, a
# Rocky VM on its own network), the way firmware-apply.sh drives them on dom0, against locally signed test RPMs:
# mkdir, prepare (good signature; unsigned; signed by a key rpm does not trust; signed by a trusted key that is not the
# pinned one), install with smart component exit 1 and 2 and a hang past the limit, cleanup (refused while the
# flasher still runs), bootid and ctrl-version (no ssacli in a sandbox: must refuse).
# It never touches dom0, the iLO or any other VM. The sandbox is left in place (destroying it is the owner's decision).
# Output from the sandbox is untrusted data: it is only matched against the fixed result lines, never acted on.
# Limit: the sandbox's rpm (Rocky) is newer than dom0's (rpm 4.11 era), so rpm -K's wording differs; both forms are
# accepted by fw-dom0.sh, but dom0's own form is proven only by the first live run.
# Usage: zsh fw-dom0-sbxtest.sh <sandbox-name>      (PASS/FAIL per check; exit status = number of failures)
set -u
sb=${1:?usage: fw-dom0-sbxtest.sh <sandbox-name>}
[[ $sb =~ '^[a-z0-9][a-z0-9-]{0,40}$' ]] || { print -r -- "bad sandbox name"; exit 2; }
here=${0:A:h}
fails=0 n=0
ok()  { n=$((n+1)); print -r -- "PASS  $1"; return 0; }
bad() { n=$((n+1)); fails=$((fails+1)); print -r -- "FAIL  $1"; return 0; }
clean() { local s="$*"; print -r -- "${${s//[^[:print:]]/ }[1,300]}"; }   # sandbox text, made printable and short

# Push the two scripts in a folder of their own (sbx push copies to ~/work/<folder name> in the sandbox).
t=$(mktemp -d "${TMPDIR:-/tmp}/fwdom0-sbx.XXXXXX") || exit 1
trap 'command rm -rf -- $t' EXIT
d=$t/fwdom0test
mkdir -p $d
command cp -f $here/../host/fw-dom0.sh $here/fw-dom0-sbxtest-setup.sh $d/
sbx push $sb $d >/dev/null 2>&1 || { print -r -- "FAIL  sbx push to $sb"; exit 1; }
R='~/work/fwdom0test'
# fw <args…>: run fw-dom0.sh as root in the sandbox, as firmware-apply.sh runs it on dom0 (arguments single-quoted)
fw() { local a=() x; for x in "$@"; do a+="'$x'"; done; sbx exec $sb -- "sudo bash $R/fw-dom0.sh ${a[*]}" 2>&1; }
sx() { sbx exec $sb -- "$1" 2>&1; }

o=$(sx "sudo bash $R/fw-dom0-sbxtest-setup.sh")
kg=${${(M)${(f)o}:#KEYID_GOOD *}#KEYID_GOOD } ko=${${(M)${(f)o}:#KEYID_OTHER *}#KEYID_OTHER } rp=${${(M)${(f)o}:#RPMS *}#RPMS }
[[ $kg =~ '^[0-9a-f]{16}$' && $ko =~ '^[0-9a-f]{16}$' && $rp == /root/fwtest/out ]] && ok "fixtures built (keys, signed and unsigned RPMs)" ||
  { bad "fixture setup: $(clean $o)"; print -r -- "0/$n passed"; exit 1; }
SC=/usr/lib/x86_64-linux-gnu/firmware-fwtest-9.99-1.1
F=firmware-fwtest-9.99-1.1.noarch.rpm

# newdir: fw-dom0.sh mkdir; sets $up
newdir() { local l=$(fw mkdir | grep -m1 -E '^(DIR|ERROR) '); up=${l#DIR }; [[ $up =~ '^/tmp/fwapply\.[A-Za-z0-9]+$' ]]; }
# put <fixture>: the fixture RPM into the upload folder under the catalogue's file name (as scp does)
put() { sx "sudo install -m 600 $rp/$1.rpm $up/$F" >/dev/null; }
first() { print -r -- "$1" | grep -m1 -E "^($2)( |\$)"; }   # the first result line (a word alone, or a word and a value)

o=$(fw bootid); l=$(first "$o" 'BOOTID|ERROR')
[[ $l =~ '^BOOTID [0-9a-f-]{36}$' ]] && ok "bootid: BOOTID <id>" || bad "bootid: $(clean $o)"
# The delivery firmware-apply.sh uses on dom0: the script on ssh's standard input, arguments quoted.
o=$(sbx exec $sb -- "sudo bash -s -- 'bootid'" < $here/../host/fw-dom0.sh 2>&1); l=$(first "$o" 'BOOTID|ERROR')
[[ $l =~ '^BOOTID [0-9a-f-]{36}$' ]] && ok "the script sent on stdin (bash -s --), as on dom0: BOOTID" || bad "stdin delivery: $(clean $o)"
o=$(fw ctrl-version); l=$(first "$o" 'VERSION|ERROR')
[[ $l == "ERROR ssacli gave no firmware version" ]] && ok "ctrl-version without ssacli: ERROR" || bad "ctrl-version: $(clean $o)"
newdir && ok "mkdir: DIR /tmp/fwapply.*" || bad "mkdir: $(clean $up)"
o=$(sx "sudo stat -c %a $up"); [[ $o == 700 ]] && ok "mkdir: folder mode 700" || bad "mkdir mode: $(clean $o)"

# prepare: refusals
put unsigned; o=$(fw prepare $up/$F $kg); l=$(first "$o" 'PREPARED|ERROR')
[[ $l == ERROR* ]] && ok "prepare unsigned: refused ($(clean ${l[1,90]}))" || bad "prepare unsigned: $(clean $o)"
put other; o=$(fw prepare $up/$F $kg); l=$(first "$o" 'PREPARED|ERROR')
[[ $l == ERROR* ]] && ok "prepare signed by an untrusted key: refused ($(clean ${l[1,90]}))" || bad "prepare untrusted key: $(clean $o)"
# Trust the other key too: rpm -K now passes, so only the pinned key id can refuse it.
sx "sudo rpm --import $rp/other.pub" >/dev/null
o=$(fw prepare $up/$F $kg); l=$(first "$o" 'PREPARED|ERROR')
[[ $l == "ERROR the package is not signed by the pinned key"* ]] && ok "prepare signed by a trusted but unpinned key: refused by key id" || bad "prepare unpinned key: $(clean $o)"
o=$(fw prepare $up/$F $ko); l=$(first "$o" 'PREPARED|ERROR')
[[ $l == "PREPARED firmware-fwtest $SC" ]] && ok "prepare with that key pinned: accepted (the key id check is what decided)" || bad "prepare other pinned: $(clean $o)"
sx "sudo rpm -e --noscripts firmware-fwtest; for p in \$(rpm -q gpg-pubkey --qf '%{NAME}-%{VERSION}-%{RELEASE} %{SUMMARY}\n' | awk '/fwtest-other/{print \$1}'); do sudo rpm -e \$p; done" >/dev/null
o=$(fw prepare $up/x.rpm $kg); [[ $(first "$o" 'PREPARED|ERROR') == ERROR* ]] && ok "prepare of a path outside the rule: refused" || bad "prepare bad path: $(clean $o)"

# prepare good, twice (the second removes the earlier copy first), then install rc 1
put good; o=$(fw prepare $up/$F $kg); l=$(first "$o" 'PREPARED|ERROR')
[[ $l == "PREPARED firmware-fwtest $SC" ]] && ok "prepare good: PREPARED name folder (folder from the RPM's file list)" || bad "prepare good: $(clean $o)"
o=$(fw prepare $up/$F $kg); l=$(first "$o" 'PREPARED|ERROR')
[[ $l == "PREPARED firmware-fwtest $SC" ]] && ok "prepare again over an installed copy: PREPARED" || bad "prepare again: $(clean $o)"
o=$(sx "rpm -q firmware-fwtest; test -x $SC/setup && echo SETUP_X"); [[ $o == *firmware-fwtest-9.99-1.1* && $o == *SETUP_X* ]] && ok "package installed, setup executable" || bad "installed: $(clean $o)"
sx "echo 1 | sudo tee /etc/fwtest-mode" >/dev/null
o=$(fw install $SC $up 30); l=$(first "$o" 'RC|ERROR')
[[ $l == "RC 1" ]] && ok "install, setup exit 1: RC 1" || bad "install rc1: $(clean $o)"
[[ $o == *"LOG fwtest setup ran with: -s"* ]] && ok "install: setup ran with -s; its log tail came back as LOG lines" || bad "install log: $(clean $o)"
o=$(fw install $SC $up 30); [[ $(first "$o" 'RC|ERROR') == "ERROR this upload folder has already run an install" ]] && ok "install twice in one folder: refused" || bad "install twice: $(clean $o)"
o=$(fw cleanup firmware-fwtest $up); l=$(first "$o" 'CLEANED|ERROR')
o2=$(sx "rpm -q firmware-fwtest >/dev/null 2>&1 && echo STILL; test -e $up && echo DIRLEFT; test -e $SC && echo SCLEFT; true")
[[ $l == CLEANED && -z ${o2//[[:space:]]/} ]] && ok "cleanup: CLEANED, package, upload folder and component folder gone" || bad "cleanup: $(clean $o $o2)"

# rc 2
newdir; put good; fw prepare $up/$F $kg >/dev/null
sx "echo 2 | sudo tee /etc/fwtest-mode" >/dev/null
o=$(fw install $SC $up 30); [[ $(first "$o" 'RC|ERROR') == "RC 2" ]] && ok "install, setup exit 2: RC 2" || bad "install rc2: $(clean $o)"
o=$(fw cleanup firmware-fwtest $up); [[ $(first "$o" 'CLEANED|ERROR') == CLEANED ]] && ok "cleanup after rc 2" || bad "cleanup rc2: $(clean $o)"

# a hang past the limit: RC timeout; the flasher is NOT killed; cleanup refuses while it runs, works after it ends
newdir; put good; fw prepare $up/$F $kg >/dev/null
sx "echo hang | sudo tee /etc/fwtest-mode" >/dev/null
s0=$SECONDS
o=$(fw install $SC $up 6); l=$(first "$o" 'RC|ERROR')
(( SECONDS - s0 < 20 )) && [[ $l == "RC timeout" ]] && ok "install, setup hangs: RC timeout after the limit (not after setup's 25 s)" || bad "install hang: $(clean $o) after $((SECONDS - s0)) s"
o=$(sx "pgrep -f '[s]etup -s' >/dev/null && echo ALIVE; true"); [[ $o == *ALIVE* ]] && ok "the flasher is left running" || bad "flasher killed: $(clean $o)"
o=$(fw cleanup firmware-fwtest $up); l=$(first "$o" 'CLEANED|ERROR')
o2=$(sx "rpm -q firmware-fwtest >/dev/null 2>&1 && echo STILL; true")
[[ $l == "ERROR the flasher is still running: nothing removed" && $o2 == *STILL* ]] && ok "cleanup while the flasher runs: refused, package kept" || bad "cleanup during hang: $(clean $o $o2)"
sx "for i in \$(seq 1 40); do test -e $up/rc && break; sleep 1; done; cat $up/rc" >/dev/null
o=$(fw cleanup firmware-fwtest $up); [[ $(first "$o" 'CLEANED|ERROR') == CLEANED ]] && ok "cleanup after the flasher ended: CLEANED" || bad "cleanup after hang: $(clean $o)"

# leave the sandbox tidy (it stays for the owner to destroy)
sx "sudo rm -f /etc/fwtest-mode; sudo rpm -e --noscripts firmware-fwtest >/dev/null 2>&1; true" >/dev/null
print -r -- "$((n-fails))/$n passed"
exit $fails
