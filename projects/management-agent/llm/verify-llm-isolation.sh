#!/bin/zsh
# verify-llm-isolation.sh: test the F23 controls from where an attacker would stand (read-only: it sends only harmless
# requests, and every management call it sends must be REFUSED). Run as the owner, after the deploy steps:
#   zsh projects/management-agent/llm/verify-llm-isolation.sh [--other-account]
# PASS/FAIL per check; exit 1 on any FAIL. --other-account adds one probe as the `nobody` account (asks for sudo).
#
# What it proves (each is the effect itself, not a configuration read):
#   1. the agent's Ollama answers on its alias for the owner (127.0.0.2:11436) and NOT on 127.0.0.1:11436;
#   2. the token proxy on 127.0.0.1:11435 refuses calls without the token (401);
#   3. from INSIDE the agent container: the alias and host.docker.internal:11436 cannot be reached (Docker Desktop does not
#      forward to the alias); the proxy refuses /api/create without the token (401) and WITH the agent's own token (403),
#      and serves /v1/models with it (200). The container's token is read inside the container and never printed;
#   4. the agent's Ollama uses its own model store (OLLAMA_MODELS in its LaunchAgent is not the everyday ~/.ollama/models);
#   5. (--other-account) another macOS account cannot connect to the alias (the pf anchor).
set -u
fails=0
ok()  { print "PASS  $1"; }
bad() { print "FAIL  $1"; (( fails++ )); }
code() { /usr/bin/curl -s -o /dev/null -m 5 -w '%{http_code}' "$@" 2>/dev/null; }

c=$(code http://127.0.0.2:11436/api/version); [[ $c == 200 ]] && ok "the agent's Ollama answers the owner on its alias" || bad "the agent's Ollama on 127.0.0.2:11436 answered $c (alias installed? LaunchAgent moved?)"
c=$(code http://127.0.0.1:11436/api/version); [[ $c == 000 ]] && ok "nothing listens on 127.0.0.1:11436" || bad "127.0.0.1:11436 answered $c"
c=$(code http://127.0.0.1:11435/v1/models)
if [[ $c != 401 ]]; then
  # Safety: until the proxy is in place, 127.0.0.1:11435 may still be the unauthenticated Ollama itself, and the probes
  # below send /api/create there (harmless to a proxy, NOT to a bare Ollama). Stop here.
  bad "the proxy answered $c without a token (expected 401): it is not in place, so no management probe is sent"
  print -- "---"; print "$fails check(s) FAILED"; exit 1
fi
ok "the proxy refuses a call without the token (401)"
c=$(code -X POST -d '{}' http://127.0.0.1:11435/api/create); [[ $c == 401 ]] && ok "the proxy refuses /api/create without the token (401)" || bad "/api/create without a token answered $c"

# Inside the agent container: a fixed node program; it prints only status codes or "unreachable".
probe='const tok = (() => { try { return require("fs").readFileSync("/run/secrets/llm_token", "utf8").trim(); } catch { return ""; } })();
const go = async (u, o = {}) => { try { const r = await fetch(u, { ...o, signal: AbortSignal.timeout(5000) }); return String(r.status); } catch { return "unreachable"; } };
(async () => { const H = { authorization: "Bearer " + tok, "content-type": "application/json" };
 console.log([await go("http://host.docker.internal:11436/api/version"), await go("http://127.0.0.2:11436/api/version"),
  await go("http://host.docker.internal:11435/api/create", { method: "POST", body: "{}" }),
  await go("http://host.docker.internal:11435/api/create", { method: "POST", body: "{}", headers: H }),
  await go("http://host.docker.internal:11435/v1/models", { headers: H }), tok.length >= 32 ? "token" : "no-token"].join(" ")); })();'
r=($(docker exec vmh000-agent node -e "$probe" 2>/dev/null))
if (( ${#r} == 6 )); then
  [[ $r[1] == unreachable ]] && ok "from the agent container, host.docker.internal:11436 is unreachable" || bad "from the agent container, host.docker.internal:11436 answered $r[1]"
  [[ $r[2] == unreachable ]] && ok "from the agent container, 127.0.0.2:11436 is unreachable" || bad "from the agent container, 127.0.0.2:11436 answered $r[2]"
  [[ $r[3] == 401 ]] && ok "from the agent container, /api/create without the token is 401" || bad "from the agent container, /api/create without the token answered $r[3]"
  [[ $r[6] == token ]] && ok "the agent container has its LLM token (/run/secrets/llm_token)" || bad "the agent container has no LLM token (up.sh --force-recreate after make-token.sh AGENT_LLM_TOKEN)"
  [[ $r[4] == 403 ]] && ok "from the agent container, /api/create WITH the agent's token is 403" || bad "from the agent container, /api/create with the token answered $r[4]"
  [[ $r[5] == 200 ]] && ok "from the agent container, /v1/models with the token is 200" || bad "from the agent container, /v1/models with the token answered $r[5]"
else
  bad "could not run the probe inside the agent container (docker exec vmh000-agent): ${r[*]:-no output}"
fi

models=$(launchctl print gui/$(id -u)/local.vmh000.agent-llm 2>/dev/null | /usr/bin/awk -F'=> ' '/OLLAMA_MODELS/ { print $2; exit }')
[[ -n $models && ${models:A} != ${HOME}/.ollama/models ]] && ok "the agent's Ollama has its own model store ($models)" || bad "the agent's Ollama has no separate OLLAMA_MODELS (got '${models:-none}')"

if [[ ${1-} == --other-account ]]; then
  c=$(sudo -u nobody /usr/bin/curl -s -o /dev/null -m 5 -w '%{http_code}' http://127.0.0.2:11436/api/version 2>/dev/null)
  [[ $c == 000 ]] && ok "another account (nobody) cannot connect to the agent's Ollama (pf anchor)" || bad "the account nobody reached the agent's Ollama (HTTP $c): the pf anchor is not in force"
fi
print -- "---"; (( fails )) && { print "$fails check(s) FAILED"; exit 1; } || print "ALL PASS"
