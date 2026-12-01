#!/bin/zsh
# OBSOLETE since 2026-11-29: ESXi was removed from vmh000 and the .env it read no longer exists. Kept as a record.
# It refuses to start unless VMH000_RUN_OBSOLETE=1 is set (fix pass 2026-12-01, E125 / H21); this check runs before anything else.
[[ ${VMH000_RUN_OBSOLETE-} == 1 ]] || { print -u2 "${0:t}: OBSOLETE (ESXi era, kept as a record); refusing to run. Set VMH000_RUN_OBSOLETE=1 only if you know why."; exit 2; }
# gv.sh: run govc against the ESXi host vmh000 with credentials loaded from the project's .env,
# so no password ever appears on a command line, in a log or in tool output.
#
# Usage: gv.sh <host|win|linux> <govc subcommand and args...>
#   host  : ESXi API login only (power, vm.info, ...)
#   win   : also sets the guest login for the Windows guest (guest.run / guest.start / guest.ps)
#   linux : also sets the guest login for the RHEL guest
#
# govc reads GOVC_URL/GOVC_USERNAME/GOVC_PASSWORD/GOVC_GUEST_LOGIN from the environment; they are
# exported only into this process. Never add `set -x` here: it would echo the values.
set -u
here=${0:A:h}
envfile=$here/../.env
[[ -r $envfile ]] || { echo "gv.sh: cannot read $envfile" >&2; exit 2; }
set -a; source $envfile; set +a

mode=${1:-}; shift
[[ -n "${ESXI_ROOT_PASSWORD:-}" ]] || { echo "gv.sh: ESXI_ROOT_PASSWORD is empty in .env" >&2; exit 2; }
export GOVC_URL="https://${ESXI_HOST}/sdk" GOVC_USERNAME="$ESXI_ROOT_USER" GOVC_PASSWORD="$ESXI_ROOT_PASSWORD" GOVC_INSECURE=1
case $mode in
  host)  ;;
  win)   [[ -n "${WIN_GUEST_USER:-}" && -n "${WIN_GUEST_PASSWORD:-}" ]] || { echo "gv.sh: Windows guest login empty in .env" >&2; exit 2; }
         export GOVC_GUEST_LOGIN="${WIN_GUEST_USER}:${WIN_GUEST_PASSWORD}" ;;
  linux) [[ -n "${LINUX_GUEST_USER:-}" && -n "${LINUX_GUEST_PASSWORD:-}" ]] || { echo "gv.sh: Linux guest login empty in .env" >&2; exit 2; }
         export GOVC_GUEST_LOGIN="${LINUX_GUEST_USER}:${LINUX_GUEST_PASSWORD}" ;;
  *)     echo "usage: gv.sh <host|win|linux> <govc args...>" >&2; exit 2 ;;
esac
# Drop the raw values from this shell's variables before running govc (govc keeps its exported copies).
unset ESXI_ROOT_PASSWORD WIN_GUEST_PASSWORD LINUX_GUEST_PASSWORD LINUX_GUEST_SUDO_PASSWORD XCPNG_ROOT_PASSWORD XO_ADMIN_PASSWORD XO_AGENT_PASSWORD
exec govc "$@"
