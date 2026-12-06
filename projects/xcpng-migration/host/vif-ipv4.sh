#!/bin/bash
# vif-ipv4.sh: learn a VM's IPv4 address from its own traffic, on dom0, for a guest that has no guest agent yet (a VM
# just installed from an ISO: XAPI does not know its address until the agent is in). Sent over SSH as
#   ssh root@<SITE_DOM0> bash -s -- <domid> <seconds> < host/vif-ipv4.sh
# It listens on the VM's first network interface (vif<domid>.0) for ARP and IPv4 frames the guest SENDS (the
# interface carries only this one VM's traffic) and prints the first usable source address it sees.
# Output: "IPV4 <address>" or "IPV4_NONE" when nothing was seen in time. Read-only: it changes nothing.
set -u
domid=$1 secs=${2:-60}
case $domid in ''|*[!0-9]*) echo "IPV4_NONE bad domid"; exit 1 ;; esac
case $secs in ''|*[!0-9]*) echo "IPV4_NONE bad seconds"; exit 1 ;; esac
dev=vif$domid.0
[ -e /sys/class/net/$dev ] || { echo "IPV4_NONE no $dev"; exit 1; }
# Direction: what the guest sends arrives IN on its vif as dom0 sees it, hence -Q in (the guest's own frames only). ARP "Request who-has X tell Y" names the sender's own address Y; an IPv4 frame names it as its source.
# Placeholder sources are SKIPPED, not taken: a booting guest's first frames are its DHCP request from 0.0.0.0 and ARP
# probes "tell 0.0.0.0" (taking the first line and filtering it afterwards returned nothing within seconds, and the build
# typed the disk passphrase a second time into the unlocked desktop: ISO build test 2, 2026-12-06).
ip=$(timeout "$secs" tcpdump -l -n -Q in -i "$dev" -c 200 'arp or ip' 2>/dev/null |
  awk 'function ok(a) { return a ~ /^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$/ && a !~ /^0\.0\.0\.0$/ && a !~ /^169\.254\./ }
       /ARP, Request who-has/ { for (i=1;i<=NF;i++) if ($i=="tell") { a=$(i+1); sub(/,$/,"",a); if (ok(a)) { print a; exit } } }
       / IP / { for (i=1;i<=NF;i++) if ($i=="IP") { n=split($(i+1),p,"."); if (n>=4) { a=p[1]"."p[2]"."p[3]"."p[4]; if (ok(a)) { print a; exit } } } }')
if [ -n "$ip" ]; then echo "IPV4 $ip"; else echo "IPV4_NONE"; fi
