#!/bin/zsh
# xo-node.sh: run one of the repository's xo-vm/*.mjs helpers on the XO VM (as xoadmin) from a fresh PRIVATE folder.
# Sourced by rotate-credential.sh, xo-dom0-trust.sh, xo-setup.sh and xo-backup.sh (after site.sh).
#
# Use:  xo_node <local .mjs file>      stdin goes to node (the JSON input, which can hold passwords and the agent
#                                      token); node's stdout comes back on stdout; the status is node's.
#
# Why (review note n3 on security finding F2, 2026-12-02): the helpers used to be copied to a fixed path,
# /tmp/xo-<name>.mjs. Another local account on the XO VM could create that file first (or a symlink there) and have
# its own code run with the agent token or root's password on stdin. Now each run makes its own directory with
# `mktemp -d` (mode 700, owned by xoadmin, unpredictable name), copies the helper into it, runs it from there and
# removes the directory. The name mktemp returns is checked against its usual shape before it is used.
# TLS: the helpers talk only to xo-server on localhost, whose certificate is XO's self-signed autoCert one, so
# NODE_TLS_REJECT_UNAUTHORIZED=0 is set for that node process only (unchanged from before).

xo_node() {
  emulate -L zsh
  local mjs=${1:?xo_node: which .mjs?} d name rc
  local -a ssh_xo=(ssh -o BatchMode=yes -o StrictHostKeyChecking=yes -o LogLevel=ERROR -i ~/.ssh/vmh000_xcpng_ed25519 xoadmin@$SITE_XO)
  name=${mjs:t}
  [[ $name =~ '^[a-z0-9-]+\.mjs$' ]] || { print -u2 "xo_node: unexpected helper name $name"; return 1; }
  # stdin of these two ssh calls is /dev/null: the caller's stdin (the JSON) belongs to node below.
  d=$("${ssh_xo[@]}" 'mktemp -d' < /dev/null) || { print -u2 "xo_node: could not make a private folder on the XO VM"; return 1; }
  [[ $d =~ '^/tmp/tmp\.[A-Za-z0-9]+$' ]] || { print -u2 "xo_node: unexpected folder name from mktemp on the XO VM"; return 1; }
  if ! scp -q -o BatchMode=yes -o StrictHostKeyChecking=yes -i ~/.ssh/vmh000_xcpng_ed25519 $mjs xoadmin@$SITE_XO:$d/$name; then
    "${ssh_xo[@]}" "rm -rf ${(qq)d}" < /dev/null
    print -u2 "xo_node: could not copy $name to the XO VM"; return 1
  fi
  "${ssh_xo[@]}" "NODE_TLS_REJECT_UNAUTHORIZED=0 NODE_NO_WARNINGS=1 node ${(qq)d}/${(qq)name}; rc=\$?; rm -rf ${(qq)d}; exit \$rc"
}
