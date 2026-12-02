#!/bin/zsh
# llm-token-hashes.sh: write the SHA-256 digests of the two LLM proxy tokens for install-llm-isolation.sh (finding F23).
# Run as the owner (no sudo), after creating the tokens with broker/make-token.sh AGENT_LLM_TOKEN and
# broker/make-token.sh AGENT_LLM_ADMIN_TOKEN, and again after rotating either (then rerun install-llm-isolation.sh):
#   zsh projects/management-agent/llm/llm-token-hashes.sh
# The tokens stay in the Keychain: they are loaded into this script's environment by secret_load, hashed by python
# reading that environment (no value on any command line, nothing printed), and unset. Only the digests are written,
# to ~/.local/share/vmh000-xcpng/llm-token-hashes; they are not secret (a 48-character random token cannot be found
# from its SHA-256). The proxy (llm-proxy.ts) compares a presented token's digest with them.
set -eu
here=${0:A:h}
source $here/../../xcpng-migration/scripts/secrets.sh
secret_load AGENT_LLM_TOKEN AGENT_LLM_ADMIN_TOKEN || { print -u2 "llm-token-hashes: create the tokens first: zsh broker/make-token.sh AGENT_LLM_TOKEN; zsh broker/make-token.sh AGENT_LLM_ADMIN_TOKEN"; exit 1; }
out=$HOME/.local/share/vmh000-xcpng/llm-token-hashes
mkdir -p ${out:h}
/usr/bin/python3 -I -c '
import hashlib, os, sys
a, b = os.environ["AGENT_LLM_TOKEN"], os.environ["AGENT_LLM_ADMIN_TOKEN"]
if len(a) < 32 or len(b) < 32 or a == b: sys.exit("llm-token-hashes: the two tokens must be different and at least 32 characters")
h = lambda t: hashlib.sha256(t.encode()).hexdigest()
open(sys.argv[1], "w").write("# SHA-256 digests of the LLM proxy tokens (llm-token-hashes.sh); not secret\nagent %s\nadmin %s\n" % (h(a), h(b)))
' $out.new
unset AGENT_LLM_TOKEN AGENT_LLM_ADMIN_TOKEN
chmod 644 $out.new && \mv -f $out.new $out
print "llm-token-hashes: digests written to $out; now: sudo zsh $here/install-llm-isolation.sh"
