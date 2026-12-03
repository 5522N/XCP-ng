#!/bin/zsh
# verify-llm-isolation.sh: test the F23 controls from where an attacker would stand. Read-only: it sends only harmless
# requests (versions, model lists), and every management call it sends must be REFUSED. Run as the owner after the
# deploy steps:
#   zsh projects/management-agent/llm/verify-llm-isolation.sh [--other-account]
# PASS/FAIL per check; exit 1 on any FAIL. --other-account adds probes as `nobody` and as the proxy's own account
# (asks for sudo).
#
# What it proves (each is the effect itself, not a configuration read):
#   1. the owner's own programs cannot connect to the agent's Ollama (127.0.0.1:11436): pf refuses all but the proxy;
#   2. the token proxy on 127.0.0.1:11435 refuses calls without a token (401) and serves the admin token;
#   3. from INSIDE the agent container: Ollama's port cannot be reached directly (host.docker.internal:11436) nor through
#      Docker Desktop's HTTP proxy (http.docker.internal:3128, GET and CONNECT, which DID reach host loopback services
#      on 2026-12-02); the proxy refuses /api/create without a token (401) and WITH the agent's own token (403), and
#      serves /v1/models with it (200). The container's token is read inside the container and never printed;
#   4. the agent's Ollama uses its own model store (OLLAMA_MODELS is not the everyday ~/.ollama/models);
#   5. (--other-account) the account nobody cannot connect to Ollama; the proxy's account can (the positive control).
#   Ollama's runner ports (random, one per loaded model: the listening ports of the agent Ollama's process tree other
#   than 11436) are probed too and, when reachable from the container, listed as ACCEPTED RESIDUAL (owner's decision on
#   review finding B4, 2026-12-03). Such a line is neither a PASS nor a FAIL and does not change the exit code; every
#   other check still fails closed, and 11436 reachable is always a FAIL.
set -u
here=${0:A:h}
fails=0
ok()  { print "PASS  $1"; }
bad() { print "FAIL  $1"; (( fails++ )); }
code() { /usr/bin/curl -s -o /dev/null -m 5 -w '%{http_code}' "$@" 2>/dev/null; }

c=$(code http://127.0.0.1:11435/v1/models)
if [[ $c != 401 ]]; then
  # Safety: until the proxy is in place, 127.0.0.1:11435 may still be the unauthenticated Ollama itself, and the probes
  # below send /api/create there (harmless to the proxy, NOT to a bare Ollama). Stop here.
  bad "the proxy answered $c without a token (expected 401): it is not in place, so no management probe is sent"
  print -- "---"; print "$fails check(s) FAILED"; exit 1
fi
ok "the proxy refuses a call without the token (401)"
c=$(code -X POST -d '{}' http://127.0.0.1:11435/api/create); [[ $c == 401 ]] && ok "the proxy refuses /api/create without the token (401)" || bad "/api/create without a token answered $c"
c=$(code http://127.0.0.1:11436/api/version); [[ $c == 000 ]] && ok "the owner's own programs cannot connect to the agent's Ollama (pf)" || bad "the owner reached the agent's Ollama directly (HTTP $c): the pf anchor is not in force"

# The admin token (Keychain) through the proxy: loaded by secret_load, handed to curl as a config file (never printed).
source $here/../../xcpng-migration/scripts/secrets.sh
if secret_load AGENT_LLM_ADMIN_TOKEN 2>/dev/null; then
  c=$(code -K <(print -r -- "header = \"Authorization: Bearer $AGENT_LLM_ADMIN_TOKEN\"") http://127.0.0.1:11435/api/tags)
  unset AGENT_LLM_ADMIN_TOKEN
  [[ $c == 200 ]] && ok "the admin token reaches the agent's Ollama through the proxy (/api/tags 200)" || bad "the admin token through the proxy answered $c (Ollama moved to 11436? digests current?)"
else
  bad "no AGENT_LLM_ADMIN_TOKEN in the Keychain"
fi

# Review (2026-12-02): a POSITIVE CONTROL first. Docker Desktop's HTTP proxy must be able to CONNECT to the proxy's own
# port (127.0.0.1:11435) from inside the container; only then do "unreachable" answers for Ollama's ports mean pf, and
# not a broken route. The same program then CONNECTs to every port the agent's Ollama tree listens on (11436 and its
# runners' random ports, found below with lsof on this Mac: the runners are children of the agent instance's `ollama
# serve`, itself a child of ollama-guarded.sh). It prints one status per port, "unreachable" when the CONNECT failed.
cprobe='const http = require("http");
const c = (p) => new Promise((res) => { const r = http.request({ host: "http.docker.internal", port: 3128, method: "CONNECT", path: "127.0.0.1:" + p, timeout: 5000 });
 r.on("connect", (x, s) => { s.destroy(); res(String(x.statusCode)); }); r.on("response", (x) => res(String(x.statusCode)));
 r.on("error", () => res("unreachable")); r.on("timeout", () => { r.destroy(); res("unreachable"); }); r.end(); });
(async () => { const out = []; for (const p of process.argv.slice(1)) out.push(await c(p)); console.log(out.join(" ")); })();'
gpid=$(launchctl print gui/$(id -u)/local.vmh000.agent-llm 2>/dev/null | /usr/bin/awk '/^\tpid =/ { print $3; exit }')
tree=() kids=()
[[ $gpid == <-> ]] && { tree=($gpid); kids=($gpid); while (( ${#kids} )); do next=(); for k in $kids; do next+=(${(f)"$(/usr/bin/pgrep -P $k)"}); done; tree+=($next); kids=($next); done; }
ports=()
(( ${#tree} )) && ports=(${(f)"$(/usr/sbin/lsof -nP -a -p ${(j:,:)tree} -iTCP -sTCP:LISTEN 2>/dev/null | /usr/bin/awk 'NR > 1 { n = split($9, a, ":"); print a[n] }' | /usr/bin/sort -u)"})
runners=(${ports:#11436})
pc=($(docker exec vmh000-agent node -e "$cprobe" 11435 ${ports} 2>/dev/null))
if [[ ${pc[1]-} == 200 ]]; then
  ok "positive control: Docker's HTTP proxy CONNECTs from the container to the LLM proxy's port 11435 (so 'unreachable' below means refused)"
  (( ${#ports} )) || bad "found no listening port of the agent's Ollama tree (is local.vmh000.agent-llm running?)"
  (( ${#ports} && ! ${ports[(Ie)11436]} )) && bad "the agent Ollama's process tree does not listen on 11436 (ports: ${ports[*]})"
  (( ${#pc} == ${#ports} + 1 )) || bad "the container's probe answered ${#pc} value(s) for $(( ${#ports} + 1 )) port(s): ${pc[*]}"
  (( ${#runners} )) || print "NOTE  no runner is listening (no model loaded): load one (zsh agent/set-model.sh <model>) and rerun to probe the runner ports"
  # (zsh's {1..0} counts DOWN to 0, so iterate over indices only when there is at least one port.)
  (( ${#ports} )) && for i in {1..${#ports}}; do
    p=${ports[i]} s=${pc[i+1]-none}
    # A missing answer is not a refusal: only "unreachable" or a non-200 status from the proxy counts as cannot-CONNECT.
    [[ $s == none ]] && { bad "no probe answer for the agent's Ollama port $p"; continue; }
    # Owner's decision (2026-12-03, review finding B4): a reachable RUNNER port is an accepted residual, reported but not
    # counted as a failure. Ollama's own port 11436 must still be refused: that one carries the management API.
    if [[ $s != 200 ]]; then ok "from the container, Docker's HTTP proxy cannot CONNECT to the agent's Ollama port $p ($s)"
    elif [[ $p != 11436 ]]; then print -r -- "ACCEPTED RESIDUAL (owner, 2026-12-03): the agent Ollama's runner listens on random loopback ports that pf does not cover; any Docker container reaches them through Docker Desktop's HTTP proxy (port 3128, as the owner's account); accepted by the owner on 2026-12-03: probably compute use / denial of service only (runner routes /health, /completion, /embedding, /load in Ollama as installed 2026-12; /load not tested; recheck after Ollama updates) (port $p reachable)"
    else bad "from the container, Docker's HTTP proxy CONNECTed to the agent's Ollama port 11436: the pf anchor is not in force"; fi
  done
else
  bad "positive control failed: Docker's HTTP proxy could not CONNECT to 127.0.0.1:11435 from the container (${pc[*]:-no output}); the 'unreachable' checks below prove nothing"
fi

# Inside the agent container: a fixed node program; it prints only status codes or "unreachable".
probe='const http = require("http");
const tok = (() => { try { return require("fs").readFileSync("/run/secrets/llm_token", "utf8").trim(); } catch { return ""; } })();
const go = async (u, o = {}) => { try { const r = await fetch(u, { ...o, signal: AbortSignal.timeout(5000) }); return String(r.status); } catch { return "unreachable"; } };
const viaProxy = () => new Promise((res) => { const r = http.request({ host: "http.docker.internal", port: 3128, path: "http://127.0.0.1:11436/api/version", timeout: 5000 }, (x) => { x.resume(); res(String(x.statusCode)); });
 r.on("error", () => res("unreachable")); r.on("timeout", () => { r.destroy(); res("unreachable"); }); r.end(); });
const connect = () => new Promise((res) => { const r = http.request({ host: "http.docker.internal", port: 3128, method: "CONNECT", path: "127.0.0.1:11436", timeout: 5000 });
 r.on("connect", (x, s) => { s.destroy(); res(String(x.statusCode)); }); r.on("response", (x) => res(String(x.statusCode)));
 r.on("error", () => res("unreachable")); r.on("timeout", () => { r.destroy(); res("unreachable"); }); r.end(); });
(async () => { const H = { authorization: "Bearer " + tok, "content-type": "application/json" };
 console.log([await go("http://host.docker.internal:11436/api/version"), await viaProxy(), await connect(),
  await go("http://host.docker.internal:11435/api/create", { method: "POST", body: "{}" }),
  await go("http://host.docker.internal:11435/api/create", { method: "POST", body: "{}", headers: H }),
  await go("http://host.docker.internal:11435/v1/models", { headers: H }), tok.length >= 32 ? "token" : "no-token"].join(" ")); })();'
r=($(docker exec vmh000-agent node -e "$probe" 2>/dev/null))
if (( ${#r} == 7 )); then
  [[ $r[1] != 200 ]] && ok "from the agent container, host.docker.internal:11436 does not reach Ollama ($r[1])" || bad "from the agent container, host.docker.internal:11436 reached Ollama"
  [[ $r[2] != 200 ]] && ok "from the agent container, Docker's HTTP proxy GET to 127.0.0.1:11436 does not reach Ollama ($r[2])" || bad "Docker's HTTP proxy reached the agent's Ollama (GET 200): the pf anchor is not in force"
  [[ $r[3] != 200 ]] && ok "from the agent container, Docker's HTTP proxy CONNECT to 127.0.0.1:11436 is refused ($r[3])" || bad "Docker's HTTP proxy CONNECTed to the agent's Ollama: the pf anchor is not in force"
  [[ $r[4] == 401 ]] && ok "from the agent container, /api/create without the token is 401" || bad "from the agent container, /api/create without the token answered $r[4]"
  [[ $r[7] == token ]] && ok "the agent container has its LLM token (/run/secrets/llm_token)" || bad "the agent container has no LLM token (up.sh --force-recreate after make-token.sh AGENT_LLM_TOKEN)"
  [[ $r[5] == 403 ]] && ok "from the agent container, /api/create WITH the agent's token is 403" || bad "from the agent container, /api/create with the token answered $r[5]"
  [[ $r[6] == 200 ]] && ok "from the agent container, /v1/models with the token is 200" || bad "from the agent container, /v1/models with the token answered $r[6]"
else
  bad "could not run the probe inside the agent container (docker exec vmh000-agent): ${r[*]:-no output}"
fi

models=$(launchctl print gui/$(id -u)/local.vmh000.agent-llm 2>/dev/null | /usr/bin/awk -F'=> ' '/OLLAMA_MODELS/ { print $2; exit }')
[[ -n $models && ${models:A} != ${HOME}/.ollama/models ]] && ok "the agent's Ollama has its own model store ($models)" || bad "the agent's Ollama has no separate OLLAMA_MODELS (got '${models:-none}')"

# The pinned model digest (set-model.sh) that ollama-guarded.sh checks after a fail-closed stop: it must exist and pin the
# model the agent uses. Full verification hashes the whole model (tens of seconds): `python3 -I llm/model-digest.py verify`.
pin=~/.local/share/vmh000-xcpng/agent-llm-model.json
pinned=$(/usr/bin/python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["model"])' $pin 2>/dev/null)
want=$(source $here/../agent/model.sh 2>/dev/null && print -r -- $AGENT_MODEL)
[[ -n $pinned && $pinned == $want ]] && ok "the agent model's digest is pinned ($pinned)" || bad "no digest pinned for the agent's model '${want:-?}' (got '${pinned:-none}'): run zsh agent/set-model.sh ${want:-<model>}"

if [[ ${1-} == --other-account ]]; then
  c=$(sudo -u nobody /usr/bin/curl -s -o /dev/null -m 5 -w '%{http_code}' http://127.0.0.1:11436/api/version 2>/dev/null)
  [[ $c == 000 ]] && ok "the account nobody cannot connect to the agent's Ollama (pf)" || bad "the account nobody reached the agent's Ollama (HTTP $c)"
  c=$(sudo -u _vmh000llm /usr/bin/curl -s -o /dev/null -m 5 -w '%{http_code}' http://127.0.0.1:11436/api/version 2>/dev/null)
  [[ $c == 200 ]] && ok "the proxy's account can connect to the agent's Ollama (positive control)" || bad "the proxy's account could not reach the agent's Ollama (HTTP $c)"
fi
print -- "---"; (( fails )) && { print "$fails check(s) FAILED"; exit 1; } || print "ALL PASS"
