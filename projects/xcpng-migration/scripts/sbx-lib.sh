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
