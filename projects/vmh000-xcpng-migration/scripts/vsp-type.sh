#!/bin/zsh
# vsp-type.sh: type one line slowly into the Orca terminal that holds the iLO virtual serial port,
# one character at a time (the 115200-baud VSP drops/duplicates characters when a line is pasted).
# Does NOT press Enter; call `orca terminal send --terminal <T> --text $'\r'` after checking the echo.
# Usage: vsp-type.sh <terminal-handle> <text>
T=$1; text=$2
for (( i=1; i<=${#text}; i++ )); do
  orca terminal send --terminal $T --text "${text[i]}" --json >/dev/null
  sleep 0.08
done
