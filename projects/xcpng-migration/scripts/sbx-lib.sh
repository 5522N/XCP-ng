# sbx-lib.sh: zsh functions shared by new-vm.sh, sandbox-op.sh, sbx-vif-lock.sh and sbx-hostkey-repin.sh (security
# findings F17 and F22, 2026-12-02). Source it (`source $here/sbx-lib.sh`); it defines functions only and changes
# nothing. sbx-lib-test.sh tests the pure ones with test values.
#
# Two records live in XAPI for every sandbox built since 2026-12-02 (and for older ones once sbx-vif-lock.sh and
# sbx-hostkey-repin.sh have run):
#   - its VIF is LOCKED to its MAC and one IPv4 address (locking-mode=locked, ipv4-allowed=<address>), and agent-gw's
#     DHCP hands that MAC exactly that address (agent-gw-setup.sh reads the lock back from XAPI);
#   - its SSH host key (ed25519) was made on the Mac and put in through cloud-init, and its public half is the VM tag
#     hostkey-ed25519:<base64 key blob>. The broker reports it (host_key) and the agent pins it under sbx-<uuid>,
#     instead of trusting whatever key answers first (the old trust-on-first-use scan).

# The tag prefix the host key is recorded under (the broker reads the same prefix: broker.ts sandboxHostKey).
SBX_HOSTKEY_TAG=hostkey-ed25519:

# hostkey_blob_ok <blob>: is it the base64 blob of ONE ed25519 public key? The blob is 51 bytes: the length-prefixed
# name "ssh-ed25519" and the length-prefixed 32-byte key, so its base64 is always "AAAAC3NzaC1lZDI1NTE5AAAAI" and 43
# more characters (no padding). Anything else (another key type, a truncated or padded value, spaces, a second key)
# is refused, so a tag or a scan can never smuggle more than one plain key into a known_hosts line.
hostkey_blob_ok() {
	[[ $1 =~ '^AAAAC3NzaC1lZDI1NTE5AAAAI[A-Za-z0-9+/]{43}$' ]]
}

# hostkey_new <dir> <comment>: make a new ed25519 host key pair in <dir> (ssh_host_ed25519_key and .pub, no
# passphrase) and print the public key's blob. The private half never leaves <dir> except inside the cloud-init seed,
# which new-vm.sh deletes after first boot (it already holds the console password hash). Returns 1 on any failure.
hostkey_new() {
	local d=$1 c=$2 blob
	ssh-keygen -q -t ed25519 -N '' -C "$c" -f $d/ssh_host_ed25519_key </dev/null >/dev/null 2>&1 || return 1
	blob=$(awk '$1=="ssh-ed25519"{print $2; exit}' $d/ssh_host_ed25519_key.pub)
	hostkey_blob_ok "$blob" || return 1
	print -r -- $blob
}

# sbx_pick_ip <prefix> <used address>...: the first address <prefix>100 to <prefix>199 (<prefix> is the owner's subnet
# with its trailing dot, e.g. 10.99.3.) that is not among the used ones, or return 1 when the range is full.
# The range is the jump user's permitopen range on agent-gw (.100-.199), so the agent can always reach the address.
# The caller passes every address it knows to be taken: the ipv4-allowed of every VIF on the network (snapshots
# included), the addresses the network's VMs report, and the addresses in agent-gw's lease file (dnsmasq refuses to
# hand a reserved address to a new MAC while another MAC still holds a lease on it).
sbx_pick_ip() {
	local pre=$1 i; shift
	local used=" $* "
	for i in {100..199}; do
		[[ $used == *" $pre$i "* ]] || { print -r -- "$pre$i"; return 0; }
	done
	return 1
}

# sbx_lock_state_ok <locking-mode> <ipv4-allowed> <address>: is a VIF locked to exactly that one address?
# (xe prints a set as "a; b"; the spaces are removed by the caller or here.)
sbx_lock_state_ok() {
	[[ $1 == locked && ${2// /} == $3 && $3 =~ '^[0-9]{1,3}(\.[0-9]{1,3}){3}$' ]]
}

# sbx_reservations <sandbox-prefix> <owner>/<device>/<mac>... < HOST lines: the DHCP reservations agent-gw-setup.sh
# sends to agent-gw (F17/F22, 2026-12-02), decided from what dom0 reported. Arguments: SITE_SBX_PREFIX, then agent-gw's
# owner-network NICs as "<owner>/<device>/<mac>" (device d serves <prefix>.(d-1).0/24). Standard input: lines
# "HOST <owner>/<mac>/<locking-mode>/<ipv4-allowed, '+'-joined>", one per VM VIF on an owner network (snapshots left
# out). Prints one line per decision:
#   RES <mac>,<address>   a VIF locked to exactly one address in its owner subnet's .100-.199 gets that reservation;
#   WARN <text>           any other VIF gets NO lease (dnsmasq serves only reserved MACs), and is named;
#   DIE <text>            a malformed line, or one address locked to two VIFs: the caller must stop.
# XAPI is the only record: the reservation is the lock's own ipv4-allowed, so the address dnsmasq hands out and the one
# the VIF may send from can never differ.
sbx_reservations() {
	local sbx=$1; shift
	local -a nets=("$@")
	local l e o rest m lk a d x pre hips=" "
	while IFS= read -r l; do
		[[ $l == HOST\ * ]] || continue
		e=${l#HOST }; o=${e%%/*}; rest=${e#*/}; m=${rest%%/*}; rest=${rest#*/}; lk=${rest%%/*}; a=${rest#*/}
		if [[ ! ( $o =~ '^[a-z][a-z0-9-]{0,30}$' && $m =~ '^[0-9a-f]{2}(:[0-9a-f]{2}){5}$' && $lk =~ '^[a-z_]+$' && $a =~ '^[0-9.+]*$' ) ]]; then
			print -r -- "DIE unexpected VIF line '$l'"; return 1
		fi
		d=; for x in $nets; do [[ ${x%%/*} == $o ]] && { d=${${x#*/}%%/*}; break; }; done
		if [[ -z $d ]]; then print -r -- "WARN a VIF ($m) is on agents-$o, which agent-gw does not serve: no lease"; continue; fi
		pre="$sbx.$((d - 1))."
		# (Four plain numbers, the last 100-199 with no leading zero: <100-199> alone also matches "0150".)
		if [[ $lk == locked && $a =~ '^[0-9]{1,3}(\.[0-9]{1,3}){3}$' && $a == ${pre}<100-199> && ${a##*.} != 0* ]]; then
			[[ $hips == *" $a "* ]] && { print -r -- "DIE address $a is locked to two VIFs on agents-$o: fix the locks first (sbx-vif-lock.sh status)"; return 1; }
			hips+="$a "; print -r -- "RES $m,$a"
		else
			print -r -- "WARN VIF $m on agents-$o is not locked to one address in ${pre}100-199 (locking-mode $lk, ipv4-allowed '${a//+/ }'): it gets NO DHCP lease; lock it with sbx-vif-lock.sh"
		fi
	done
	return 0
}

# sbx_spoof_verdict <agent-gw lines> <drop count before> <drop count after>: the spoof check of the isolation gate
# (agent/tests/gate-phase7-isolation.sh) and of sbx-lock-verify.sh, on a LOCKED sandbox (F17/F22, 2026-12-02).
# A frame sent under another source address (or MAC) must die in dom0's virtual switch: agent-gw must log NOTHING from
# it, and the switch's priority-4000 drop flow for the sender's VIF (host/vif-drop-count.sh) must have grown, which
# also proves frames really left the guest (so "nothing logged" is not just "nothing sent"). Prints one line saying
# why; returns 0 only when both hold. (The counter also counts other dropped frames, IPv6 for instance: a rise shows
# that the switch dropped SOMETHING from this VIF during the test, which together with zero agent-gw lines is the claim.)
sbx_spoof_verdict() {
	local lines=$1 before=$2 after=$3
	[[ $lines == <-> && $before == <-> && $after == <-> ]] || { print -r -- "unreadable counts (agent-gw lines '$lines', drop count '$before' -> '$after')"; return 1; }
	(( lines == 0 )) || { print -r -- "agent-gw logged $lines line(s) from the spoofed source: the frames got past the VIF lock"; return 1; }
	(( after > before )) || { print -r -- "the switch's drop count did not grow ($before -> $after): no spoofed frame left the guest, so the test proves nothing"; return 1; }
	print -r -- "dropped in the switch: drop count $before -> $after, 0 lines at agent-gw"
}

# sbx_template_name <profile> <distro> <yymmddHHMM>: a sandbox template's default name. new-vm.sh allows 32 characters: the profile is cut
# to 8 and Ubuntu's key shortened, so every profile and distro fits (new-vm-seed-test.sh tries them all).
sbx_template_name() { print -r -- "tpl-${1[1,8]}-${2/ubuntu/ubu}-$3"; }

# sbx_remote_cmd <arg>...: the ONE remote command line `bash -s -- <args>` for `ssh host "$(sbx_remote_cmd …)" < script`,
# each argument quoted for the remote shell (review of 2026-12-02). ssh does not pass an argument list: it joins its
# arguments with spaces into one line that the remote shell parses again, so an unquoted ';' (as in a lease list
# "mac,ip;mac,ip") ended the command there and ran the rest as root commands on dom0. ${(qq)} single-quotes each value,
# so the remote script receives exactly the arguments given. sbx-lock-test.sh runs it through `sh -c` (as ssh would).
sbx_remote_cmd() {
	local out="bash -s --" a
	for a in "$@"; do out+=" ${(qq)a}"; done
	print -r -- "$out"
}
