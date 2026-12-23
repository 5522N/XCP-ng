#!/bin/zsh
# new-vm-seed-test.sh: the cloud-init seed that new-vm.sh writes for a sandbox, per distro. It runs new-vm.sh's OWN seed section (cut
# out between its "# 5. Seed." and "siso=seed-" lines) with made-up values in a scratch folder: no host, no Keychain, no network.
# usage: new-vm-seed-test.sh [folder]   (a folder: keep the rendered seeds there, to look at or to check with cloud-init's schema)
set -u
here=${0:A:h}
source $here/sbx-lib.sh
tmp=$(mktemp -d) || exit 1
trap '\rm -rf $tmp' EXIT
keep=${1:-}
fails=0
ok() { echo "PASS $1"; return 0; }
no() { echo "FAIL $1: ${2:-}"; fails=$((fails + 1)); return 0; }
has() { [[ $2 == *${~3}* ]] && ok $1 || no $1 "no match for: $3"; }
hasnt() { [[ $2 != *${~3}* ]] && ok $1 || no $1 "holds: $3"; }

# The section itself, without its EXIT trap (this test removes everything itself).
sed -n '/^# 5\. Seed\./,/^siso=seed-/p' $here/new-vm.sh | grep -vE '^(trap cleanup EXIT|siso=seed-.*)$' > $tmp/section.zsh
[[ $(wc -l < $tmp/section.zsh) -gt 60 ]] || { echo "FAIL the seed section was not found in new-vm.sh"; exit 1; }
render() {   # <distro>: the user-data
  (
    distro=$1 name=sbx-test sandbox=1 ipnet=sandbox owner=alpha gw= ousers= SITE_DOMAIN=example.test SITE_DNS1= SITE_DNS2= hash='$6$salt$hash'
    owf="write_files:
  - path: /etc/ssh/vmh000_principals/ops
    permissions: '0644'
    content: |
      sbx-$owner"
    K=$tmp/k SK=$tmp/sk tcache=$tmp SSH=(false)
    print "ssh-ed25519 AAAAadmin admin" > $K.pub; print "ssh-ed25519 AAAAsandbox sandbox" > $SK.pub
    : > $tmp/xe-gu.rpm; : > $tmp/xe-gu.tgz; : > $tmp/xe-ld.service
    die() { echo "DIED $*"; exit 1; }
    log() { :; }
    source $tmp/section.zsh
    \mkdir -p $tmp/out/$distro && \cp -f $seed/root/{user-data,network-config,meta-data} $tmp/out/$distro/
    \rm -rf $seed
  )
}
for d in rocky9 rocky10 arch ubuntu2404; do
  render $d
  u=$(<$tmp/out/$d/user-data) || { no "$d: rendered" ""; continue; }
  # Everything a machine reads must be YAML: Ruby is on every Mac and brings a parser.
  /usr/bin/ruby -ryaml -e 'd = YAML.load(File.read(ARGV[0])); exit(d["runcmd"].length == 3 && d["runcmd"].all? { |c| c.length == 3 && c[0] == "sh" } && d["users"][0]["name"] == "ops" ? 0 : 1)' $tmp/out/$d/user-data 2>$tmp/err &&
    ok "$d: valid YAML, user ops, three first-boot commands" || no "$d: valid YAML" "$(head -c 300 $tmp/err)"
  /usr/bin/ruby -ryaml -e 'YAML.load(File.read(ARGV[0]))["runcmd"].each_with_index { |c, i| File.write("#{ARGV[1]}.#{i}", c[2]) }' $tmp/out/$d/user-data $tmp/cmd.$d
  for i in 0 1 2; do sh -n $tmp/cmd.$d.$i 2>/dev/null || no "$d: first-boot command $i parses" "$(<$tmp/cmd.$d.$i)"; done
  has "$d: only the sandbox key, never the admin key" "$u" "AAAAsandbox"; hasnt "$d: no admin key" "$u" "AAAAadmin"
  has "$d: passwordless sudo, no password logins, no root over SSH" "$u" 'ssh_pwauth: false*disable_root: true*NOPASSWD:ALL'
  has "$d: the host key made on the Mac, no other" "$u" "ssh_deletekeys: true*ed25519_private*ed25519_public"
  has "$d: the upgrade's marker comes after a successful upgrade only" "$(<$tmp/cmd.$d.2)" "upgrade*&& touch /var/lib/vmh000-firstboot-upgrade.ok|*pacman -Su*&& touch /var/lib/vmh000-firstboot-upgrade.ok"
done
for d in rocky9 rocky10 arch; do
  u=$(<$tmp/out/$d/user-data)
  has "$d: ops is in wheel" "$u" "groups: \[wheel\]"; hasnt "$d: nothing of apt" "$u" "(apt|ubuntu|motd)"
done
u=$(<$tmp/out/ubuntu2404/user-data) c1=$(<$tmp/cmd.ubuntu2404.1) c2=$(<$tmp/cmd.ubuntu2404.2)
has "ubuntu: ops is in sudo (there is no wheel)" "$u" "groups: \[sudo\]"; hasnt "ubuntu: no wheel, dnf or pacman" "$u" "(wheel|dnf|pacman|/etc/yum)"
has "ubuntu: the guest tools from the host's own archive" "$(<$tmp/cmd.ubuntu2404.0)" "xe-gu.tgz*xe-linux-distribution.service"
/usr/bin/ruby -ryaml -e 'a = YAML.load(File.read(ARGV[0]))["apt"]; exit(a == {"primary"=>[{"arches"=>["default"],"uri"=>"https://archive.ubuntu.com/ubuntu"}],"security"=>[{"arches"=>["default"],"uri"=>"https://security.ubuntu.com/ubuntu"}]} ? 0 : 1)' $tmp/out/ubuntu2404/user-data &&
  ok "ubuntu: its two archives over HTTPS, no mirror" || no "ubuntu: its two archives over HTTPS, no mirror" ""
/usr/bin/ruby -ryaml -e 'w = YAML.load(File.read(ARGV[0]))["write_files"]; f = w.find { |x| x["path"] == "/etc/apt/apt.conf.d/99vmh000-build" }; exit(w.length == 2 && f && f["content"].lines.map(&:chomp).reject { |l| l.start_with?("//") } == ["APT::Periodic::Enable \"0\";"] ? 0 : 1)' $tmp/out/ubuntu2404/user-data &&
  ok "ubuntu: no automatic apt run while it is built, and no other apt setting" || no "ubuntu: no automatic apt run while it is built, and no other apt setting" ""
has "ubuntu: the upgrade waits for apt's lock by its own option" "$c2" "DPkg::Lock::Timeout=600*full-upgrade"
# The finished sandbox has apt's defaults again: the file goes before the baseline, and the build stops if it did not.
nv=$(<$here/new-vm.sh)
has "ubuntu: the build file is removed, and proved gone, before the baseline" "$nv" "rm -f /etc/apt/apt.conf.d/99vmh000-build && test ! -e /etc/apt/apt.conf.d/99vmh000-build*|| die*# 9. Remove the seed*xe vm-snapshot"
has "ubuntu: the news and ESM callers are off (their hosts are not allowed)" "$c1" "ENABLED=0*/etc/default/motd-news*motd-news.timer*apt-news.service*esm-cache.service"
hasnt "ubuntu: AppArmor and the kernel's settings are not touched" "$u" "([aA]pp[aA]rmor|sysctl|grub)"
has "ubuntu: a package list that cannot be read fails the upgrade" "$c2" "Error-Mode=any update && *full-upgrade && touch"
has "ubuntu: the upgrade asks nothing" "$c2" "DEBIAN_FRONTEND=noninteractive*NEEDRESTART_SUSPEND=1*force-confold"
# The door for long-lived VMs: refused with the reason before anything is asked of the host or the Keychain (stubs fail the test if called).
\mkdir -p $tmp/bin
for c in ssh scp security ping hdiutil; do print -l '#!/bin/sh' "echo $c >> $tmp/called; exit 1" > $tmp/bin/$c; chmod 755 $tmp/bin/$c; done
out=$(PATH=$tmp/bin:$PATH zsh $here/new-vm.sh ubuntu2404 lab-test 1 1 10 dhcp 2>&1); rc=$?
[[ $rc != 0 && ${out##*$'\n'} == "NEWVM_FAILED lab-test: ubuntu2404 is for sandboxes only: there is no monthly patching or inventory for Ubuntu" && ! -e $tmp/called ]] && ok "ubuntu: refused for a long-lived VM, with the reason" || no "ubuntu: refused for a long-lived VM, with the reason" "rc $rc: $out"
if [[ -n $keep ]]; then \mkdir -p $keep && \cp -Rf $tmp/out/. $keep/; fi
echo; (( fails == 0 )) && echo "all passed" || { echo "$fails FAILED"; exit 1; }
