#!/bin/bash
# linux-record.sh: runs INSIDE the RHEL guest rhel-01 (as root, via `govc guest.run`), read-only.
# Records the state needed to make the guest boot and network correctly on XCP-ng:
# OS/kernel, network config (NetworkManager profiles, addresses, routes, DNS), whether VMware
# guest tools are present, whether the Xen PV drivers exist as modules and are in the initramfs,
# boot configuration and fstab. Prints a plain-text report to stdout.
echo "### release";      cat /etc/redhat-release; uname -r
echo "### addresses";    ip -br addr; ip route
echo "### dns";          grep -v '^#' /etc/resolv.conf
echo "### nm profiles";  nmcli -t -f NAME,UUID,TYPE,DEVICE,ACTIVE con show
for c in $(nmcli -t -f UUID,TYPE con show | awk -F: '$2=="802-3-ethernet"{print $1}'); do
  echo "--- profile $c"
  nmcli -t -f connection.id,connection.interface-name,802-3-ethernet.mac-address,ipv4.method,ipv4.addresses,ipv4.gateway,ipv4.dns,ipv6.method con show "$c"
done
echo "### keyfiles";     ls -l /etc/NetworkManager/system-connections/ /etc/sysconfig/network-scripts/ 2>/dev/null
echo "### vmware tools"; rpm -q open-vm-tools open-vm-tools-desktop 2>&1; systemctl is-active vmtoolsd 2>&1
echo "### xen modules";  for m in xen-blkfront xen-netfront ata_piix ata_generic; do printf '%s: ' $m; modinfo -n $m 2>&1; done
echo "### initramfs";    lsinitrd 2>/dev/null | grep -E 'xen-blkfront|xen-netfront|ata_piix|ata_generic|mptspi|mptscsih|mptbase' || echo "(none of those)"
echo "### dracut conf";  ls /etc/dracut.conf.d/; grep -h -v '^#' /etc/dracut.conf /etc/dracut.conf.d/*.conf 2>/dev/null | grep -v '^\s*$'
echo "### boot";         cat /proc/cmdline; ls /boot | grep -E 'vmlinuz|initramfs'; grubby --default-kernel 2>/dev/null
echo "### fstab";        grep -v '^#' /etc/fstab | grep -v '^\s*$'
echo "### disks";        lsblk -o NAME,SIZE,TYPE,FSTYPE,MOUNTPOINT
echo "### subscription"; subscription-manager status 2>&1 | grep -E 'Overall Status|Content Access' || echo "(n/a)"
