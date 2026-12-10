#!/bin/zsh
# site.sh: load this site's addresses and VM names from ../site.conf into SITE_* shell variables.
#
# Use (in a zsh script, BEFORE the first use of any SITE_* variable):
#     source ${0:A:h}/site.sh || exit 1
# (or `source $here/site.sh || exit 1` where the script already sets here=${0:A:h}).
#
# Why: since 2026-11-30 no script carries the site's addresses; site.conf (local only, git-ignored) is the one
# place they live, and site.conf.example (tracked) documents every key. See the comments there.
#
# Behaviour:
#   - The file is found from THIS file's location (scripts/../site.conf), never from the current directory, so
#     it works under launchd and the broker, which start scripts with a bare environment. SITE_CONF overrides
#     the path (used by tests).
#   - A SITE_* variable that is already set and non-empty in the environment wins over the file.
#   - It fails LOUDLY (message on stderr, status 1, nothing half-set is trusted) when the file is missing or
#     unreadable, a line is malformed, a required key is missing or empty, or an address is not four dotted
#     numbers. Callers must stop on that status: an empty address would otherwise give `root@` or `https:///`,
#     which fails late and confusingly.
#   - Variables are set global but not exported: every script that needs them sources this file itself.
#   - Values are plain data: the file is parsed line by line, never `source`d, so nothing in it is executed.

() {
  emulate -L zsh
  local f=${SITE_CONF:-$1/../site.conf} line k v
  local -A seen                                               # keys already read from the file (duplicates)
  if [[ ! -r $f ]]; then
    print -u2 "site.sh: $f not found or unreadable: copy site.conf.example to site.conf and fill it in"
    return 1
  fi
  while IFS= read -r line || [[ -n $line ]]; do
    [[ $line =~ '^[[:space:]]*(#|$)' ]] && continue          # comment or blank line
    if [[ ! $line =~ '^(SITE_[A-Z0-9_]+)=(.*)$' ]]; then
      print -u2 "site.sh: malformed line in $f (want SITE_NAME=value): ${line[1,60]}"
      return 1
    fi
    k=$match[1] v=$match[2]
    # A key given twice is refused (H16, 2026-12-01). This reader kept the FIRST value while the broker's reader
    # (broker/site.ts) keeps the LAST, so an edit that left the old line in place made the host scripts and the broker
    # aim at different machines without a word. Refusing makes the mistake visible instead.
    if (( ${+seen[$k]} )); then
      print -u2 "site.sh: $k appears more than once in $f: keep one line"
      return 1
    fi
    seen[$k]=1
    [[ $v == \"*\" && ${#v} -ge 2 ]] && v=${v[2,-2]}          # optional surrounding double quotes
    [[ -n ${(P)k-} ]] || typeset -g "$k=$v"                   # the environment wins
  done < $f

  # Required keys, and the shape each must have (a = full IPv4 address, p3 = three octets, p2 = two octets,
  # s = any non-empty text, m = a lower-case MAC address).
  local -A want=(SITE_DOM0 a SITE_XO a SITE_ILO a SITE_AGW a SITE_LAN_GW a SITE_DNS1 a SITE_DNS2 a
    SITE_LINUX_GUEST_ADDR a SITE_LAN_PREFIX p3 SITE_SBX_PREFIX p2 SITE_DOMAIN s SITE_GUESTS s SITE_LINUX_GUEST s
    SITE_WINDOWS_GUEST s SITE_HOST_NAME s)
  # Optional keys: checked only when present (render-site-template.sh fails if a template needs a missing one).
  # SITE_OWNER_USER (phase 10): the owner's own account on every non-sandbox VM (u = a Linux user name).
  # SITE_XO_UUID (phase 12): the xo VM's XAPI uuid (x = a lower-case uuid); the hardware monitor identifies XO by it alone.
  # SITE_MAC_LAN (phase 13): this Mac's wired LAN address; firmware-apply.sh serves the iLO image from it (and refuses
  # the ilo-uri method when it is unset or not assigned to one of the Mac's interfaces).
  local -A optional=(SITE_WORKSTATION a SITE_HOST_MAC m SITE_OWNER_USER u SITE_XO_UUID x SITE_MAC_LAN a)
  local o='(25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])' re shape
  for k in ${(k)want} ${(k)optional}; do
    v=${(P)k-}
    shape=${want[$k]-}
    if [[ -z $shape ]]; then [[ -z $v ]] && continue; shape=$optional[$k]; fi
    if [[ -z $v ]]; then print -u2 "site.sh: $k is missing or empty in $f"; return 1; fi
    case $shape in
      a)  re="^$o\\.$o\\.$o\\.$o\$" ;;
      p3) re="^$o\\.$o\\.$o\$" ;;
      p2) re="^$o\\.$o\$" ;;
      m)  re='^[0-9a-f]{2}(:[0-9a-f]{2}){5}$' ;;
      u)  re='^[a-z_][a-z0-9_-]{0,31}$' ;;
      x)  re='^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' ;;
      *)  re='.' ;;
    esac
    if [[ ! $v =~ $re ]]; then print -u2 "site.sh: $k in $f is not a valid value: $v"; return 1; fi
  done
  return 0
} ${${(%):-%x}:A:h}
