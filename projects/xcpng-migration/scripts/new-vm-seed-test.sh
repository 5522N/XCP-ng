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
/usr/bin/ruby -ryaml -e 'w = YAML.load(File.read(ARGV[0]))["write_files"]; f = w.find { |x| x["path"] == "/etc/apt/apt.conf.d/99vmh000-sandbox" }; exit(w.length == 2 && f && f["content"].lines.map(&:chomp).reject { |l| l.start_with?("//") } == ["APT::Periodic::Enable \"0\";"] ? 0 : 1)' $tmp/out/ubuntu2404/user-data &&
  ok "ubuntu: automatic apt runs are off, and no other apt setting" || no "ubuntu: automatic apt runs are off, and no other apt setting" ""
has "ubuntu: the upgrade waits for dpkg's lock by its own option" "$c2" "DPkg::Lock::Timeout=600*full-upgrade"
# Off in the finished sandbox too (owner's decision, 2026-12-23): asked of apt itself before the baseline, and nothing removes the file.
nv=$(<$here/new-vm.sh)
has "ubuntu: apt itself says that automatic runs are off, before the baseline" "$nv" "apt-config shell AutoAptEnable APT::Periodic::Enable*|| die*# 9. Remove the seed*xe vm-snapshot"
hasnt "ubuntu: nothing takes that setting away again" "$nv" "rm -f /etc/apt/apt.conf.d"
has "ubuntu: the news and ESM callers are off (their hosts are not allowed)" "$c1" "ENABLED=0*/etc/default/motd-news*motd-news.timer*apt-news.service*esm-cache.service"
hasnt "ubuntu: AppArmor and the kernel's settings are not touched" "$u" "([aA]pp[aA]rmor|sysctl|grub)"
has "ubuntu: a package list that cannot be read fails the upgrade" "$c2" "Error-Mode=any update && *full-upgrade && touch"
has "ubuntu: the upgrade asks nothing" "$c2" "DEBIAN_FRONTEND=noninteractive*NEEDRESTART_SUSPEND=1*force-confold"
# The door for long-lived VMs: refused with the reason before anything is asked of the host or the Keychain (stubs fail the test if called).
\mkdir -p $tmp/bin
for c in ssh scp security ping hdiutil; do print -l '#!/bin/sh' "echo $c >> $tmp/called; exit 1" > $tmp/bin/$c; chmod 755 $tmp/bin/$c; done
out=$(PATH=$tmp/bin:$PATH zsh $here/new-vm.sh ubuntu2404 lab-test 1 1 10 dhcp 2>&1); rc=$?
[[ $rc != 0 && ${out##*$'\n'} == "NEWVM_FAILED lab-test: ubuntu2404 is for sandboxes only: there is no monthly patching or inventory for Ubuntu" && ! -e $tmp/called ]] && ok "ubuntu: refused for a long-lived VM, with the reason" || no "ubuntu: refused for a long-lived VM, with the reason" "rc $rc: $out"
# The answer of `ready` is its last line: a warning from Node before it must not refuse every owner's build (review of 2026-12-23, M6).
grep '^if (( sandbox )); then ready=' $here/new-vm.sh > $tmp/ready.zsh
print -l "print -u2 '(node:1) Warning: on stderr'" 'print -r -- "$SAY"; exit $prc' > $tmp/prof.zsh   # (SAY: its output)
rdy() { ( sandbox=1 distro=rocky10 PROF=(env "SAY=$1" prc=$prc zsh $tmp/prof.zsh); die() { echo "DIED $*"; exit 1; }; source $tmp/ready.zsh; echo WENT_ON ) 2>/dev/null; }
prc=0; o=$(rdy "(node:1) Warning: x"$'\n'DISTRO_READY); [[ $o == WENT_ON ]] && ok "ready: a warning before the answer is no refusal" || no "ready: a warning before the answer is no refusal" $o
prc=1; o=$(rdy "x sandboxes are not available"); [[ $o == "DIED x sandboxes are not available" ]] && ok "ready: a refusal keeps its reason" || no "ready: a refusal keeps its reason" $o
prc=1; o=$(rdy DISTRO_READY); [[ $o == DIED* ]] && ok "ready: a failed command is a refusal whatever it printed" || no "ready: a failed command is a refusal whatever it printed" $o
prc=0; o=$(rdy ""); [[ $o == "DIED "* ]] && ok "ready: no answer is a refusal" || no "ready: no answer is a refusal" $o

# The default template name fits new-vm.sh's rule for a VM name, for every profile and distro (review of 2026-12-23, I3).
for p in $(/usr/bin/ruby -rjson -e 'puts JSON.parse(File.read(ARGV[0]))["profiles"].keys' $here/../sandbox-profiles.json) a-profile-with-a-long-name; do
  for d in rocky9 rocky10 arch ubuntu2404; do
    n=$(sbx_template_name $p $d 2612232159 2>/dev/null)
    [[ $n =~ '^tpl-[a-z0-9-]{1,27}[a-z0-9]$' && $n =~ '^[a-z][a-z0-9-]{1,30}[a-z0-9]$' && $n == *-2612232159 ]] || no "template name for $p on $d fits" "'$n' (${#n})"
  done
done
[[ $(sbx_template_name harness ubuntu2404 2612232159 2>/dev/null) == tpl-harness-ubu2404-2612232159 && $(sbx_template_name dev rocky10 2612232159 2>/dev/null) == tpl-dev-rocky10-2612232159 ]] &&
  ok "template names: shortened for Ubuntu, as before for the others" || no "template names: shortened for Ubuntu, as before for the others" ""
has "template names: the builder uses that function" "$(<$here/sbx-template.sh)" 'SBX_TEMPLATE_NAME:-?\(sbx_template_name ?profile ?distro '
if [[ -n $keep ]]; then \mkdir -p $keep && \cp -Rf $tmp/out/. $keep/; fi
echo; (( fails == 0 )) && echo "all passed" || { echo "$fails FAILED"; exit 1; }
