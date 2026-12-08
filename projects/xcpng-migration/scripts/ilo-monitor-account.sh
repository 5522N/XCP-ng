#!/bin/zsh
# ilo-monitor-account.sh: the iLO account the broker's hardware monitor reads with (phase 12). It may LOG IN and nothing
# else: no remote console, no user or iLO configuration, no virtual media, and above all no virtual power and reset
# (the broker's NMI / ForceRestart / power-button actions use the Administrator account's credentials, which only the
# broker's own code path holds). A read-only account means a bug or a stolen monitor password cannot reset the host.
#
# Usage: ilo-monitor-account.sh create   HOST CHANGE (the owner's OK each time; Task 10 of the phase 12 plan): makes the iLO
#                                        user vmh-monitor with LoginPriv only. Generates the password (39 characters, the most
#                                        iLO 4 accepts), stores ILO_MONITOR_USER and ILO_MONITOR_PASSWORD in the Keychain, sends
#                                        the new user to the iLO as Administrator (ILO_ADMIN_PASSWORD). Refuses if the Keychain
#                                        already holds a monitor password (it never overwrites one). If the iLO refuses the
#                                        user, both new Keychain items are removed again.
#        ilo-monitor-account.sh check    read-only apart from one refused write: (a) AUTHORITATIVE: the Administrator account
#                                        reads the monitor account back and its Oem.Hp.Privileges must be LoginPriv true and
#                                        every other privilege false; (b) the monitor logs in and reads Systems/1/ (HTTP 200);
#                                        (c) a harmless write probe AS the monitor user, PATCH Systems/1/ {"IndicatorLED":"Lit"},
#                                        must be refused (HTTP 400 or 403). If it is accepted the LED is put back as it was
#                                        (as Administrator), the script prints DANGER and exits 1. It NEVER sends a
#                                        ComputerSystem.Reset (an accepted NMI would crash the live host).
# Never prints a secret. Passwords reach curl only inside the config it reads on stdin (-K -).
#
# Test override (never set it for real use): ILO_REDFISH_CMD, a command used in place of `zsh ilo-redfish.sh` for every
# read and probe in `check` (a stub script that answers like the iLO); it receives the same arguments and environment.
set -u
here=${0:A:h}
source $here/site.sh || exit 1
source $here/secrets.sh
redfish=(${(z)${ILO_REDFISH_CMD:-zsh $here/ilo-redfish.sh}})
py() { /usr/bin/python3 -I -c "$1" "${@:2}"; }   # every value goes in as an argument or the environment, never into the code
cmd=${1:-}
MON_USER_ITEM=ILO_MONITOR_USER MON_PW_ITEM=ILO_MONITOR_PASSWORD
MON_NAME=vmh-monitor   # the account's name is not a secret; it is also what create stores as ILO_MONITOR_USER

case $cmd in
  create)
    source $here/ilo-pin.sh || exit 1     # sets ILO_PIN; refuses before anything is generated or sent
    # Never overwrite an existing monitor password: it may be the live one. (secret_load exports into this shell only.)
    if secret_load $MON_PW_ITEM >/dev/null 2>&1; then echo "REFUSED: the Keychain already holds $MON_PW_ITEM (remove the account and the item first); nothing changed"; exit 1; fi
    secret_load ILO_ADMIN_PASSWORD || exit 1
    LC_ALL=C tr -dc 'A-Za-z0-9' < /dev/urandom | head -c 39 | secret_put $MON_PW_ITEM || exit 1
    print -rn -- $MON_NAME | secret_put $MON_USER_ITEM || { security delete-generic-password -s $VMH_SERVICE -a $MON_PW_ITEM $VMH_KEYCHAIN >/dev/null 2>&1; exit 1; }
    secret_load $MON_PW_ITEM || exit 1
    # The request body (it carries the new password) is built here and handed to curl inside its stdin config, next to the
    # Administrator credentials. Python reads the password from the environment; the config line escapes \ and ".
    body=$(py '
import json, os
b = {"UserName": "vmh-monitor", "Password": os.environ["ILO_MONITOR_PASSWORD"],
     "Oem": {"Hp": {"LoginName": "vmh-monitor", "Privileges": {"LoginPriv": True, "RemoteConsolePriv": False, "UserConfigPriv": False,
             "VirtualMediaPriv": False, "VirtualPowerAndResetPriv": False, "iLOConfigPriv": False}}}}
print("data = \"" + json.dumps(b).replace("\\", "\\\\").replace("\"", "\\\"") + "\"")')
    code=$({ print -r -- "user = \"Administrator:$ILO_ADMIN_PASSWORD\""; print -r -- "$body"; } |
      curl -sk --max-time 30 --pinnedpubkey "$ILO_PIN" -K - -X POST -H 'Content-Type: application/json' \
           -o /dev/null -w '%{http_code}' https://$SITE_ILO/redfish/v1/AccountService/Accounts/)
    rc=$?; unset body
    if [[ $code != 20* ]]; then
      for n in $MON_PW_ITEM $MON_USER_ITEM; do security delete-generic-password -s $VMH_SERVICE -a $n $VMH_KEYCHAIN >/dev/null 2>&1; done
      ilo_pin_explain $rc
      [[ $code == 000 ]] && echo "NO REPLY from the iLO: the account may exist on the iLO; check its user list before rerunning create (a rerun would fail on the name)."
      echo "FAILED: the iLO answered HTTP $code; the new Keychain items were removed again"; exit 1
    fi
    echo "CREATED the monitor account (HTTP $code); Keychain items $MON_USER_ITEM and $MON_PW_ITEM stored. Run: ilo-monitor-account.sh check"
    ;;
  check)
    secret_load $MON_USER_ITEM $MON_PW_ITEM >/dev/null || { echo "FAILED: the Keychain has no monitor account ($MON_USER_ITEM / $MON_PW_ITEM); run create first"; exit 1; }
    # (a) The Administrator account reads the monitor account's privileges back (authoritative).
    list=$($redfish AccountService/Accounts/) || { echo "FAILED: the account list could not be read as Administrator"; exit 1; }
    rels=$(print -r -- "$list" | py '
import json, re, sys
try: d = json.load(sys.stdin)
except Exception: sys.exit(1)
for m in d.get("Members", []) if isinstance(d, dict) else []:
    h = str(m.get("@odata.id") or m.get("links", {}).get("self", {}).get("href", "")) if isinstance(m, dict) else ""
    h = re.sub(r"^/redfish/v1/", "", h)
    if re.fullmatch(r"AccountService/Accounts/[0-9]+/?", h): print(h if h.endswith("/") else h + "/")') || { echo "FAILED: the account list is not readable JSON"; exit 1; }
    verdict="" found=0
    for rel in ${(f)rels}; do
      acct=$($redfish $rel) || continue
      v=$(print -r -- "$acct" | py '
import json, os, sys
try: a = json.load(sys.stdin)
except Exception: sys.exit(3)
if not isinstance(a, dict) or a.get("UserName") != os.environ["ILO_MONITOR_USER"]: sys.exit(3)
p = ((a.get("Oem") or {}).get("Hp") or {}).get("Privileges")
if not isinstance(p, dict) or not p: print("no Oem.Hp.Privileges on the account"); sys.exit(1)
extra = sorted(k for k, x in p.items() if k != "LoginPriv" and x is not False)
if p.get("LoginPriv") is not True: print("LoginPriv is not true"); sys.exit(1)
if extra: print("privileges that are not false: " + ", ".join(extra)); sys.exit(1)
print("LoginPriv true, " + str(len(p) - 1) + " other privileges all false")')
      rc=$?
      [[ $rc == 3 ]] && continue
      found=1; verdict=$v
      if (( rc != 0 )); then echo "FAILED (a): the monitor account is too powerful or unreadable: $verdict"; exit 1; fi
      break
    done
    (( found )) || { echo "FAILED (a): no iLO account carries the monitor user name from the Keychain"; exit 1; }
    echo "OK (a) privileges read back as Administrator: $verdict"
    # (b) The monitor logs in and reads the system.
    code=$(ILO_USER_ITEM=$MON_USER_ITEM ILO_PW_ITEM=$MON_PW_ITEM $redfish Systems/1/ -o /dev/null -w '%{http_code}')
    [[ $code == 200 ]] || { echo "FAILED (b): the monitor's read of Systems/1/ answered HTTP $code (expected 200)"; exit 1; }
    echo "OK (b) the monitor reads Systems/1/ (HTTP 200)"
    # (c) A harmless write as the monitor must be refused. The LED's current state is read first, so that an accepted write
    # can be put back exactly. Never a Reset action here: an accepted NMI would crash the live host.
    led=$($redfish Systems/1/ | py 'import json,sys
try: v = json.load(sys.stdin).get("IndicatorLED")
except Exception: v = None
print(v if v in ("Off", "Lit", "Blinking") else "")')
    code=$(ILO_USER_ITEM=$MON_USER_ITEM ILO_PW_ITEM=$MON_PW_ITEM $redfish Systems/1/ -X PATCH -H 'Content-Type: application/json' -d '{"IndicatorLED":"Lit"}' -o /dev/null -w '%{http_code}')
    case $code in
      400|403) echo "OK (c) a write as the monitor was refused (HTTP $code)" ;;
      2*)
        rcode=$($redfish Systems/1/ -X PATCH -H 'Content-Type: application/json' -d "{\"IndicatorLED\":\"${led:-Off}\"}" -o /dev/null -w '%{http_code}')
        if [[ $rcode == 20* ]]; then ledmsg="the LED was put back to ${led:-Off} (HTTP $rcode)"
        else ledmsg="the LED could NOT be put back (HTTP ${rcode:-none}): it is now Lit, set it to ${led:-Off} by hand"; fi
        echo "DANGER: the iLO ACCEPTED a write from the monitor account (HTTP $code); $ledmsg. The account can change things: remove it and check its privileges in the iLO now."
        exit 1 ;;
      *) echo "FAILED (c): the write probe answered HTTP $code (expected 400 or 403); the privilege read in (a) still says: $verdict"; exit 1 ;;
    esac
    echo "CHECK PASSED"
    ;;
  *) echo "usage: ilo-monitor-account.sh create|check (see the header)"; exit 2 ;;
esac
