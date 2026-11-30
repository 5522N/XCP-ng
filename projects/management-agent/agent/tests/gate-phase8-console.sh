#!/bin/zsh
# gate-phase8-console.sh: phase 8 live test (PHASE8.md), first run 2026-11-30 from the session scratch folder as console_test.sh.
# Changes real VMs on vmh000 (the test VM p5-test-arch, removed 2026-11-30: rebuild it, or edit the VM name, first).
# Console STOP/RELEASE test through a real console session (one-time login code). The cookie jar is deleted at the end.
set -u
source ${0:A:h}/../../../xcpng-migration/scripts/site.sh || exit 1   # SITE_LINUX_GUEST: the non-sandbox VM it tries to stop
source ${0:A:h}/../../../xcpng-migration/scripts/secrets.sh
secret_load AGENT_API_TOKEN >/dev/null || exit 1
J=$(mktemp ${TMPDIR:-/tmp}/vmh000-console-jar.XXXXXX)
trap 'rm -f $J' EXIT
u=$(curl -s -X POST -H "Authorization: Bearer $AGENT_API_TOKEN" http://localhost:8470/api/ui/login-code | /usr/bin/python3 -I -c 'import json,sys; print(json.load(sys.stdin)["url"])')
curl -s -o /dev/null -c $J -b $J "http://localhost:8470$u"
H=(-s -b $J -H "x-requested-with: vmh000-ui" -H "content-type: application/json")
echo "== stop $SITE_LINUX_GUEST (non-sandbox: must wait for Touch ID)"
r=$(curl "${H[@]}" -X POST -d '{"reason":"console test: must wait for Touch ID"}' http://localhost:8470/api/vms/$SITE_LINUX_GUEST/contain)
print -r -- "$r" | /usr/bin/python3 -I -c 'import json,sys; p=json.load(sys.stdin).get("plan",{}); print(p.get("id"), p.get("status"), p.get("summary"))'
id=$(print -r -- "$r" | /usr/bin/python3 -I -c 'import json,sys; print(json.load(sys.stdin)["plan"]["id"])')
curl "${H[@]}" -X POST -d '{"reason":"console test done (denied by Claude Code)"}' http://localhost:8470/api/approvals/$id/deny | /usr/bin/python3 -I -c 'import json,sys; p=json.load(sys.stdin)["plan"]; print("denied:", p["status"])'
echo "== release sbx-iso-b-01 (always Touch ID): left waiting for the owner"
curl "${H[@]}" -X POST -d '{"reason":"phase 8 test: the guard paused it for probing on purpose; release it"}' http://localhost:8470/api/vms/sbx-iso-b-01/release | /usr/bin/python3 -I -c 'import json,sys; p=json.load(sys.stdin).get("plan",{}); print(p.get("id"), p.get("status"), p.get("summary"))'
echo "== stop xo without a session cookie (must be refused)"
curl -s -o /dev/null -w "%{http_code}\n" -X POST -H "x-requested-with: vmh000-ui" -d '{"reason":"no session"}' http://localhost:8470/api/vms/xo/contain
