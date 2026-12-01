#!/bin/zsh
# vm-contain.sh: EMERGENCY containment of one VM on vmh000, and its release (projects/management-agent/PHASE8.md, 8c).
#
# Usage: vm-contain.sh pause    <vm-name> <reason>   freeze it NOW (xe vm-pause: CPU, disk and network stop; memory
#                                                    kept as evidence); if pausing fails, force it off
#        vm-contain.sh shutdown <vm-name> <reason>   force it off now (xe vm-shutdown force=true); a paused VM is forced
#                                                    off AS IT IS, never unpaused first (only if XAPI refuses that is it
#                                                    unpaused and forced off, and paused again should that fail too)
#        vm-contain.sh release  <vm-name> <reason>   undo: unpause it (or start it, if it was forced off), untag
#
# Contained VMs are tagged `contained` and carry other-config:contained = "<when> <action> <reason>"; while tagged,
# the broker lets nothing automatic touch them (no runbook, no policy reset, no start), and only the owner releases
# them (Touch ID plan, or this script by hand).
# It deliberately does NOT take the operation lock: an emergency stop must never wait behind a patch run or build.
# The xo VM is refused for pause/shutdown here unless VMC_ALLOW_XO=1 (the owner's own call: the broker, backups and
# Xen Orchestra stop with it); the control domain is always refused.
# The owner's own emergency stop on the Mac: zsh scripts/vm-contain.sh pause <vm> "why"
# Output: last line CONTAIN_OK <action> <vm> <uuid> <power-state>, or CONTAIN_FAILED <vm>: <why>.
set -u
op=${1:?usage: vm-contain.sh pause|shutdown|release <vm-name> <reason>}
vm=${2:?usage: vm-contain.sh pause|shutdown|release <vm-name> <reason>}
reason=${3:-no reason given}
die() { echo "CONTAIN_FAILED $vm: $*"; exit 1; }
[[ $op == pause || $op == shutdown || $op == release ]] || die "unknown action $op"
# Names: anything printable without "/" (restored VMs have brackets and spaces); passed as an argument, never code.
[[ $vm != */* && $vm != *[[:cntrl:]]* && ${#vm} -le 200 ]] || die "bad VM name"
reason=${${reason//[[:cntrl:]]/ }[1,200]}
[[ $op != release && $vm == xo && ${VMC_ALLOW_XO:-0} != 1 ]] && die "xo is never contained automatically (set VMC_ALLOW_XO=1 to do it by hand)"
source ${0:A:h}/site.sh || exit 1
SSH=(ssh -o BatchMode=yes -o ConnectTimeout=10 -i ~/.ssh/vmh000_xcpng_ed25519 root@$SITE_DOM0)
# ssh joins its arguments into ONE remote command line, so each is quoted for the remote shell: a reason with
# parentheses broke the first live guard containment (2026-11-30 15:41).
out=$("${SSH[@]}" bash -s -- ${(qq)op} ${(qq)vm} ${(qq)reason} <<'DOM0' 2>&1 | grep -v '^\*\*'
set -u
op=$1 name=$2 reason=$3
u=$(xe vm-list name-label="$name" is-a-snapshot=false is-control-domain=false --minimal)
[ -n "$u" ] || { echo "FAIL no VM called $name"; exit 1; }
case $u in *,*) echo "FAIL more than one VM is called $name"; exit 1 ;; esac
st=$(xe vm-param-get uuid=$u param-name=power-state)
now=$(date -u +%Y-%m-%dT%H:%M:%SZ)
case $op in
  pause)
    if [ "$st" = running ]; then
      if xe vm-pause uuid=$u; then act=paused; else xe vm-shutdown uuid=$u force=true && act="forced-off (pause failed)" || { echo "FAIL could not pause or force off"; exit 1; }; fi
    elif [ "$st" = paused ]; then act="already paused"
    else act="already $st"; fi ;;
  shutdown)
    if [ "$st" = halted ]; then act="already halted"; else
      # A paused (contained) VM is forced off directly (E132, 2026-12-01): unpausing it first let it run again between
      # the two calls, which is what containment exists to prevent, and left it RUNNING if the forced shutdown then
      # failed. XAPI probably accepts a hard shutdown of a paused VM (not tested on the host), so the unpause is now
      # only the fallback, and a failed fallback pauses the VM again before reporting.
      if xe vm-shutdown uuid=$u force=true; then act=forced-off
      elif [ "$st" = paused ]; then
        if xe vm-unpause uuid=$u && xe vm-shutdown uuid=$u force=true; then act="forced-off (after unpause)"
        else xe vm-pause uuid=$u 2>/dev/null; echo "FAIL could not force off (power state now $(xe vm-param-get uuid=$u param-name=power-state))"; exit 1; fi
      else echo "FAIL could not force off"; exit 1; fi
    fi ;;
  release)
    case ",$(xe vm-param-get uuid=$u param-name=tags | tr -d ' ')," in *,contained,*) ;; *) echo "FAIL $name is not contained"; exit 1 ;; esac
    if [ "$st" = paused ]; then xe vm-unpause uuid=$u || { echo "FAIL unpause"; exit 1; }; act=unpaused
    elif [ "$st" = halted ]; then xe vm-start uuid=$u || { echo "FAIL start"; exit 1; }; act=started
    else act="was $st"; fi
    xe vm-param-remove uuid=$u param-name=tags param-key=contained 2>/dev/null
    xe vm-param-remove uuid=$u param-name=other-config param-key=contained 2>/dev/null
    xe vm-param-set uuid=$u other-config:contained-last="$now released ($act): $reason"
    echo "OK release $u $(xe vm-param-get uuid=$u param-name=power-state) $act"; exit 0 ;;
esac
xe vm-param-add uuid=$u param-name=tags param-key=contained 2>/dev/null
xe vm-param-set uuid=$u other-config:contained="$now $act: $reason"
echo "OK $op $u $(xe vm-param-get uuid=$u param-name=power-state) $act"
DOM0
)
print -r -- "$out" | sed 's/^/  dom0: /'
last=${out##*$'\n'}
[[ $last == OK* ]] || die "${last#FAIL }"
read -r _ action uuid state _ <<< "$last"
echo "$(date +%T) $vm: $action done (${last#OK * * * }), power state $state"
echo "CONTAIN_OK $action $vm $uuid $state"
