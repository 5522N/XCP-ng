#!/bin/zsh
# ilo-bios-account.sh: the iLO account that writes the host's BIOS setting for the `host_bios` experiment (roadmap 2.2,
# docs/superpowers/specs/2026-12-13-host-bios-design.md, Ruling A). Only the job bios-apply.sh ever loads it. It exists so
# that the broker's Administrator credentials never touch a BIOS write, and so that a bug or a stolen password here still
# cannot reset the host or change a user.
#
# Usage: ilo-bios-account.sh create   HOST CHANGE (the owner's OK, once, at deploy): makes the iLO user vmh-bios with the
#                                     privileges listed in BIOS_PRIVS_ON below and no others. Generates the password (39
#                                     characters, the most iLO 4 accepts), stores ILO_BIOS_USER and ILO_BIOS_PASSWORD in the
#                                     Keychain, sends the new user to the iLO as Administrator (ILO_ADMIN_PASSWORD). Refuses
#                                     if the Keychain already holds a BIOS password (it never overwrites one). If the iLO
#                                     refuses the user, both new Keychain items are removed again.
#        ilo-bios-account.sh check    (a) AUTHORITATIVE: the Administrator account reads the vmh-bios account back and its
#                                     Oem.Hp.Privileges must be exactly BIOS_PRIVS_ON true and every other privilege false;
#                                     (b) the account logs in and reads Systems/1/Bios/ (HTTP 200); (c) the account writes
#                                     the CURRENT active ThermalConfig value back to Systems/1/bios/Settings/ (a no-op
#                                     write): it must succeed, which proves a BIOS settings PATCH works for this account
#                                     without changing the setting. ENFORCED: before that write it reads the PENDING value
#                                     (Systems/1/bios/Settings/) and refuses, writing nothing, unless pending ThermalConfig
#                                     is readable and equals the active one (a staged value would be overwritten otherwise).
#                                     Run it under the operation lock:
#                                     with-ops-lock.sh --maintenance "ilo-bios-account check" -- zsh ilo-bios-account.sh check
#        ilo-bios-account.sh remove   deletes the iLO user (as Administrator) and both Keychain items. Refuses unless the
#                                     account's name is exactly vmh-bios, both in the Keychain item and in the iLO's own
#                                     record, so a wrong or tampered item can never point it at another account.
#
# Deliberately NOT done: a "refused reset" or "refused user change" proof. No reset request is harmless if the iLO were to
# accept it (an accepted NMI or ForceRestart would crash the live host, an accepted privilege change would widen this
# account), so `check` makes no write that could do harm: its only write is the no-op BIOS PATCH above. The privilege
# read-back in (a), from the iLO's own account record, is the authority that Virtual Power and Reset and Administer User
# Accounts are off.
# Never prints a secret. Passwords reach curl only inside the config it reads on stdin (-K -).
#
# Test override (never set it for real use): ILO_REDFISH_CMD, a command used in place of `zsh ilo-redfish.sh` for every
# read, probe and delete (a stub script that answers like the iLO); it receives the same arguments and environment.
# create's POST goes to curl directly (the body holds the new password), so its test puts a stub `curl` first in PATH.
set -u
here=${0:A:h}
source $here/site.sh || exit 1
source $here/secrets.sh
redfish=(${(z)${ILO_REDFISH_CMD:-zsh $here/ilo-redfish.sh}})
py() { /usr/bin/python3 -I -c "$1" "${@:2}"; }   # every value goes in as an argument or the environment, never into the code
cmd=${1:-}
BIOS_USER_ITEM=ILO_BIOS_USER BIOS_PW_ITEM=ILO_BIOS_PASSWORD
BIOS_NAME=vmh-bios   # the account's name is not a secret; it is also what create stores as ILO_BIOS_USER

# THE PRIVILEGE SET, in this one place (iLO 4 Oem.Hp.Privileges names). `check` (a) proves it live at deploy, and fails on
# any privilege outside BIOS_PRIVS_ON that is not false. Why each one is on or off:
#   LoginPriv                 ON   the account must log in at all.
#   iLOConfigPriv             ON   RESIDUAL EXPOSURE, accepted knowingly by the owner: on iLO 4 this privilege can change the
#                                  iLO's network and security settings, reset the iLO itself and update iLO firmware; it
#                                  cannot reset or power the host and cannot manage users. iLO 4 has no separate host-BIOS privilege (controller ruling, 2026-12-13); "Configure iLO
#                                  Settings" is the least that lets a BIOS settings PATCH succeed. Proven live by check (c).
#   VirtualPowerAndResetPriv  OFF  ALWAYS: it is what lets a caller reset or power the host (Ruling A); only the hardware
#                                  monitor's own Administrator path may, and only in act mode.
#   UserConfigPriv            OFF  ALWAYS: it would let this account change users and its own privileges (Ruling A).
#   RemoteConsolePriv         OFF  no console is needed.
#   VirtualMediaPriv          OFF  no media is needed.
BIOS_PRIVS_ON=(LoginPriv iLOConfigPriv)
BIOS_PRIVS_ALL=(LoginPriv RemoteConsolePriv UserConfigPriv VirtualMediaPriv VirtualPowerAndResetPriv iLOConfigPriv)

# A control character in anything printed from the iLO would break the one-line rule: replace them.
oneline() { print -rn -- "$1" | tr -c '[:print:]' '?' | head -c 300; }

# bios_rel_of_account: print the account-list path (AccountService/Accounts/N/) of the iLO record whose UserName is exactly
# $1, read as Administrator; exit 1 = none found, 2 = list unreadable.
bios_rel_of_account() {
  local list rels rel acct
  list=$($redfish AccountService/Accounts/) || return 2
  rels=$(print -r -- "$list" | py '
import json, re, sys
try: d = json.load(sys.stdin)
except Exception: sys.exit(1)
for m in d.get("Members", []) if isinstance(d, dict) else []:
    h = str(m.get("@odata.id") or m.get("links", {}).get("self", {}).get("href", "")) if isinstance(m, dict) else ""
    h = re.sub(r"^/redfish/v1/", "", h)
    if re.fullmatch(r"AccountService/Accounts/[0-9]+/?", h): print(h if h.endswith("/") else h + "/")') || return 2
  for rel in ${(f)rels}; do
    acct=$($redfish $rel) || continue
    if print -r -- "$acct" | py '
import json, sys
try: a = json.load(sys.stdin)
except Exception: sys.exit(3)
sys.exit(0 if isinstance(a, dict) and a.get("UserName") == sys.argv[1] else 3)' "$1"; then
      print -r -- $rel; return 0
    fi
  done
  return 1
}

case $cmd in
  create)
    source $here/ilo-pin.sh || exit 1     # sets ILO_PIN; refuses before anything is generated or sent
    # Never overwrite an existing BIOS password: it may be the live one. (secret_load exports into this shell only.)
    if secret_load $BIOS_PW_ITEM >/dev/null 2>&1; then echo "REFUSED: the Keychain already holds $BIOS_PW_ITEM (remove the account and the item first); nothing changed"; exit 1; fi
    secret_load ILO_ADMIN_PASSWORD || exit 1
    LC_ALL=C tr -dc 'A-Za-z0-9' < /dev/urandom | head -c 39 | secret_put $BIOS_PW_ITEM || exit 1
    print -rn -- $BIOS_NAME | secret_put $BIOS_USER_ITEM || { security delete-generic-password -s $VMH_SERVICE -a $BIOS_PW_ITEM $VMH_KEYCHAIN >/dev/null 2>&1; exit 1; }
    secret_load $BIOS_PW_ITEM || { for n in $BIOS_PW_ITEM $BIOS_USER_ITEM; do security delete-generic-password -s $VMH_SERVICE -a $n $VMH_KEYCHAIN >/dev/null 2>&1; done; exit 1; }
    # The request body (it carries the new password) is built here and handed to curl inside its stdin config, next to the
    # Administrator credentials. Python reads the password and the privilege lists from the environment; the config line
    # escapes \ and ".
    body=$(BIOS_NAME=$BIOS_NAME BIOS_ON="$BIOS_PRIVS_ON" BIOS_ALL="$BIOS_PRIVS_ALL" py '
import json, os
on = os.environ["BIOS_ON"].split()
privs = {k: (k in on) for k in os.environ["BIOS_ALL"].split()}
n = os.environ["BIOS_NAME"]
b = {"UserName": n, "Password": os.environ["ILO_BIOS_PASSWORD"], "Oem": {"Hp": {"LoginName": n, "Privileges": privs}}}
print("data = \"" + json.dumps(b).replace("\\", "\\\\").replace("\"", "\\\"") + "\"")')
    code=$({ print -r -- "user = \"Administrator:$ILO_ADMIN_PASSWORD\""; print -r -- "$body"; } |
      curl -sk --max-time 30 --pinnedpubkey "$ILO_PIN" -K - -X POST -H 'Content-Type: application/json' \
           -o /dev/null -w '%{http_code}' https://$SITE_ILO/redfish/v1/AccountService/Accounts/)
    rc=$?; unset body
    if [[ $code != 20* ]]; then
      for n in $BIOS_PW_ITEM $BIOS_USER_ITEM; do security delete-generic-password -s $VMH_SERVICE -a $n $VMH_KEYCHAIN >/dev/null 2>&1; done
      ilo_pin_explain $rc
      [[ $code == 000 ]] && echo "NO REPLY from the iLO: the account may exist on the iLO; check its user list before rerunning create (a rerun would fail on the name)."
      echo "FAILED: the iLO answered HTTP $code; the new Keychain items were removed again"; exit 1
    fi
    echo "CREATED the BIOS account (HTTP $code); Keychain items $BIOS_USER_ITEM and $BIOS_PW_ITEM stored. Run: ilo-bios-account.sh check"
    ;;
  check)
    secret_load $BIOS_USER_ITEM $BIOS_PW_ITEM >/dev/null || { echo "FAILED: the Keychain has no BIOS account ($BIOS_USER_ITEM / $BIOS_PW_ITEM); run create first"; exit 1; }
    # (a) The Administrator account reads the BIOS account's privileges back (authoritative).
    rel=$(bios_rel_of_account $ILO_BIOS_USER); rc=$?
    (( rc == 2 )) && { echo "FAILED (a): the account list could not be read as Administrator"; exit 1; }
    (( rc == 0 )) || { echo "FAILED (a): no iLO account carries the BIOS user name from the Keychain"; exit 1; }
    acct=$($redfish $rel) || { echo "FAILED (a): the BIOS account record could not be read"; exit 1; }
    verdict=$(print -r -- "$acct" | BIOS_ON="$BIOS_PRIVS_ON" BIOS_ALL="$BIOS_PRIVS_ALL" py '
import json, os, sys
try: a = json.load(sys.stdin)
except Exception: print("account record is not readable JSON"); sys.exit(1)
p = ((a.get("Oem") or {}).get("Hp") or {}).get("Privileges") if isinstance(a, dict) else None
if not isinstance(p, dict) or not p: print("no Oem.Hp.Privileges on the account"); sys.exit(1)
on = set(os.environ["BIOS_ON"].split()); allp = set(os.environ["BIOS_ALL"].split())
missing = sorted(k for k in on if p.get(k) is not True)
extra = sorted(k for k in set(p) | allp if k not in on and p.get(k) is not False)
if missing: print("privileges that are not true: " + ", ".join(missing)); sys.exit(1)
if extra: print("privileges that are not false: " + ", ".join(extra)); sys.exit(1)
print(", ".join(sorted(on)) + " true, " + str(len(p) - len(on)) + " other privileges all false")') \
      || { echo "FAILED (a): the BIOS account is not exactly the intended set: $(oneline "$verdict")"; exit 1; }
    echo "OK (a) privileges read back as Administrator: $(oneline "$verdict")"
    # (b) The account logs in and reads the BIOS object.
    code=$(ILO_USER_ITEM=$BIOS_USER_ITEM ILO_PW_ITEM=$BIOS_PW_ITEM $redfish Systems/1/Bios/ -o /dev/null -w '%{http_code}')
    [[ $code == 200 ]] || { echo "FAILED (b): the BIOS account's read of Systems/1/Bios/ answered HTTP $code (expected 200)"; exit 1; }
    echo "OK (b) the account reads Systems/1/Bios/ (HTTP 200)"
    # (c) A no-op BIOS write: the current active ThermalConfig written back as pending. It must be accepted.
    cur=$(ILO_USER_ITEM=$BIOS_USER_ITEM ILO_PW_ITEM=$BIOS_PW_ITEM $redfish Systems/1/Bios/ | py '
import json, re, sys
try: v = json.load(sys.stdin).get("ThermalConfig")
except Exception: v = None
print(v if isinstance(v, str) and re.fullmatch(r"[A-Za-z0-9]{1,40}", v) else "")')
    [[ -n $cur ]] || { echo "FAILED (c): Systems/1/Bios/ shows no usable ThermalConfig value, so the no-op write cannot be tried"; exit 1; }
    # Never overwrite a staged value: the PENDING ThermalConfig must be readable and equal the active one before any write.
    pend=$(ILO_USER_ITEM=$BIOS_USER_ITEM ILO_PW_ITEM=$BIOS_PW_ITEM $redfish Systems/1/bios/Settings/ | py '
import json, re, sys
try: v = json.load(sys.stdin).get("ThermalConfig")
except Exception: v = None
print(v if isinstance(v, str) and re.fullmatch(r"[A-Za-z0-9]{1,40}", v) else "")')
    [[ -n $pend ]] || { echo "FAILED (c): the pending ThermalConfig (Systems/1/bios/Settings/) is not readable; nothing was written"; exit 1; }
    [[ $pend == $cur ]] || { echo "FAILED (c): a pending ThermalConfig ($pend) differs from the active one ($cur); a change is staged, nothing was written"; exit 1; }
    patch=$(CUR=$cur py 'import json, os; print(json.dumps({"ThermalConfig": os.environ["CUR"]}))')
    code=$(ILO_USER_ITEM=$BIOS_USER_ITEM ILO_PW_ITEM=$BIOS_PW_ITEM $redfish Systems/1/bios/Settings/ -X PATCH -H 'Content-Type: application/json' -d "$patch" -o /dev/null -w '%{http_code}')
    [[ $code == 20* ]] || { echo "FAILED (c): the no-op BIOS write (ThermalConfig unchanged at $cur) answered HTTP $code (expected 2xx); the account cannot write BIOS settings"; exit 1; }
    echo "OK (c) the account wrote the current ThermalConfig ($cur) back to Systems/1/bios/Settings/ (HTTP $code); nothing changed"
    echo "CHECK PASSED"
    ;;
  remove)
    # The Keychain item names the account to delete. A missing item means the intended name; a present item must be it.
    named=$BIOS_NAME
    if secret_load $BIOS_USER_ITEM >/dev/null 2>&1; then named=$ILO_BIOS_USER; fi
    [[ $named == $BIOS_NAME ]] || { echo "REFUSED: $BIOS_USER_ITEM does not hold exactly $BIOS_NAME; nothing changed"; exit 1; }
    rel=$(bios_rel_of_account $BIOS_NAME); rc=$?
    (( rc == 2 )) && { echo "FAILED: the account list could not be read as Administrator; nothing changed"; exit 1; }
    (( rc == 0 )) || { echo "REFUSED: no iLO account is named exactly $BIOS_NAME; nothing changed (Keychain items kept)"; exit 1; }
    code=$($redfish $rel -X DELETE -o /dev/null -w '%{http_code}')
    [[ $code == 20* ]] || { echo "FAILED: the iLO answered HTTP $code to the delete; Keychain items kept"; exit 1; }
    for n in $BIOS_PW_ITEM $BIOS_USER_ITEM; do security delete-generic-password -s $VMH_SERVICE -a $n $VMH_KEYCHAIN >/dev/null 2>&1; done
    echo "REMOVED the iLO account $BIOS_NAME (HTTP $code) and its Keychain items"
    ;;
  *) echo "usage: ilo-bios-account.sh create|check|remove (see the header)"; exit 2 ;;
esac
