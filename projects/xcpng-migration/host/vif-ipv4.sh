#!/bin/bash
# vif-ipv4.sh: learn a VM's IPv4 address from its own traffic, on dom0, for a guest that has no guest agent yet (a VM
# just installed from an ISO: XAPI does not know its address until the agent is in). Sent over SSH as
#   ssh root@<SITE_DOM0> bash -s -- <domid> <seconds> < host/vif-ipv4.sh
# It listens on the VM's first network interface (vif<domid>.0) for ARP and IPv4 frames the guest SENDS (the
# interface carries only this one VM's traffic) and prints the first usable source address it sees.
# Output: "IPV4 <address>"; or "IPV4_NONE traffic" (frames, but no usable source address) / "IPV4_NONE quiet" (no frame). Read-only: it changes nothing.
set -u
domid=$1 secs=${2:-60}
case $domid in ''|*[!0-9]*) echo "IPV4_NONE bad domid"; exit 1 ;; esac
case $secs in ''|*[!0-9]*) echo "IPV4_NONE bad seconds"; exit 1 ;; esac
dev=vif$domid.0
[ -e /sys/class/net/$dev ] || { echo "IPV4_NONE no $dev"; exit 1; }
# Direction: what the guest sends arrives IN on its vif as dom0 sees it, hence -Q in (the guest's own frames only). ARP "Request who-has X tell Y" names the sender's own address Y; an IPv4 frame names it as its source.
# Placeholder sources are SKIPPED, not taken: a booting guest's first frames are its DHCP request from 0.0.0.0 and ARP
# probes "tell 0.0.0.0" (taking the first line and filtering it afterwards returned nothing within seconds, and the build
# typed the disk passphrase a second time into the unlocked desktop: ISO build test 2, 2026-12-06). The filter is now
# every frame (not only ARP and IPv4), so that the traffic/quiet verdict sees IPv6 too.
# Every frame seen is also kept in a temporary file, so that "no address" can tell a QUIET guest (still at a disk
# passphrase prompt: no network there) from one that IS sending (DHCP from 0.0.0.0, IPv6 ...), whose disk is open.
# iso-vm.sh types the passphrase again only after a quiet result: never into a running system.
seen=$(mktemp) || { echo "IPV4_NONE mktemp"; exit 1; }
trap 'rm -f "$seen"' EXIT
ip=$(timeout "$secs" tcpdump -l -n -Q in -i "$dev" -c 200 2>/dev/null | tee "$seen" |
  awk 'function ok(a) { return a ~ /^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$/ && a !~ /^0\.0\.0\.0$/ && a !~ /^169\.254\./ }
       /ARP, Request who-has/ { for (i=1;i<=NF;i++) if ($i=="tell") { a=$(i+1); sub(/,$/,"",a); if (ok(a)) { print a; exit } } }
       / IP / { for (i=1;i<=NF;i++) if ($i=="IP") { n=split($(i+1),p,"."); if (n>=4) { a=p[1]"."p[2]"."p[3]"."p[4]; if (ok(a)) { print a; exit } } } }')
if [ -n "$ip" ]; then echo "IPV4 $ip"
elif [ "$(grep -c '^[0-9]' "$seen")" -gt 0 ]; then echo "IPV4_NONE traffic"
else echo "IPV4_NONE quiet"; fi
