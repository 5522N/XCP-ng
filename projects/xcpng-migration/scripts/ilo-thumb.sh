#!/bin/zsh
# OBSOLETE: the iLO thumbnail endpoint returns 404 on this iLO, and the Keychain item below was replaced by secrets.sh ILO_ADMIN_PASSWORD (2026-11-29).
# ilo-thumb.sh: save the iLO 4 web UI's server-screen thumbnail (what the server's display shows)
# as a PNG, so the console can be seen without the full remote console.
# Usage: ilo-thumb.sh <out.png>
# Logs in to the iLO JSON API with the Keychain password (sent on stdin to curl, never printed),
# fetches /images/thumbnail.bmp, converts it with sips, and logs out. Prints only status lines.
set -u
source ${0:A:h}/site.sh || exit 1   # addresses and VM names from site.conf
out=${1:?usage: ilo-thumb.sh <out.png>}
ILO=https://$SITE_ILO
key=$(ILO_ADDR=$SITE_ILO python3 - <<'PY'
import json, os, subprocess, ssl, urllib.request
addr = os.environ["ILO_ADDR"]
pw = subprocess.run(["security","find-generic-password","-s",f"HPE iLO 4 vmh000 ({addr})","-a","Administrator","-w"],
                    capture_output=True, text=True).stdout.rstrip("\n")
ctx = ssl._create_unverified_context()
req = urllib.request.Request(f"https://{addr}/json/login_session",
      data=json.dumps({"method":"login","user_login":"Administrator","password":pw}).encode(),
      headers={"Content-Type":"application/json"})
print(json.load(urllib.request.urlopen(req, context=ctx, timeout=15)).get("session_key",""))
PY
)
[[ -n "$key" ]] || { echo "ilo-thumb: login failed"; exit 1; }
tmp=${out:r}.bmp
curl -sk --max-time 20 -b "sessionKey=$key" -o "$tmp" -w 'thumbnail: HTTP %{http_code}, %{size_download} bytes\n' "$ILO/images/thumbnail.bmp"
curl -sk --max-time 10 -b "sessionKey=$key" -H 'Content-Type: application/json' \
     -d "{\"method\":\"logout\",\"session_key\":\"$key\"}" "$ILO/json/login_session" >/dev/null
sips -s format png "$tmp" --out "$out" >/dev/null 2>&1 && sips -Z 1000 "$out" >/dev/null 2>&1 && echo "saved $out"
