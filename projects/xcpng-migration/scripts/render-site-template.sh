#!/bin/zsh
# render-site-template.sh: fill a tracked template's @SITE_NAME@ placeholders with this site's values from
# site.conf (through site.sh), and write the result to a file or stdout.
#
# Usage: render-site-template.sh <template> [<output file>]
#
# Templates that use it (2026-11-30; they held literal addresses and the host's MAC before):
#   ../installer/vmh000-answerfile.template.xml   (render-answerfile.sh calls this first)
#   ../sdcard/EFI/xenserver/grub.cfg              (the SD card's installer/recovery menu, written by hand once)
#   ../xo-vm/cidata/{meta-data,user-data,network-config}   (the xo VM's NoCloud seed, used once)
#
# Every @SITE_NAME@ is replaced by the value of SITE_NAME. It FAILS (exit 1, nothing written) if a placeholder
# names a key that site.conf does not set (for example the optional SITE_WORKSTATION), so a half-filled
# template never leaves this script. Bytes outside the placeholders are copied unchanged, trailing newline
# included. Values are inserted as plain text (zsh string replacement, no sed, no eval).
set -u
here=${0:A:h}
source $here/site.sh || exit 1
src=${1:?usage: render-site-template.sh <template> [<output file>]}
out=${2:-}
[[ -r $src ]] || { print -u2 "render-site-template.sh: cannot read $src"; exit 1; }

# Read the whole file, keeping trailing newlines ($(...) would strip them, so append a sentinel and remove it).
content=$(cat -- $src; print -n x) || exit 1
content=${content%x}

# Every placeholder the template uses must be set; collect the missing ones before replacing anything.
missing=() rest=$content
while [[ $rest =~ '@(SITE_[A-Z0-9_]+)@' ]]; do
  [[ -n ${(P)match[1]-} ]] || missing+=($match[1])
  rest=${rest#*@$match[1]@}
done
if (( $#missing )); then
  print -u2 "render-site-template.sh: $src needs ${(j:, :)${(@u)missing}}, not set in site.conf"
  exit 1
fi
for k in ${(k)parameters[(I)SITE_*]}; do
  [[ $k == SITE_CONF ]] && continue
  content=${content//@$k@/${(P)k}}
done

if [[ -n $out ]]; then print -rn -- "$content" > $out || exit 1
else print -rn -- "$content"; fi
