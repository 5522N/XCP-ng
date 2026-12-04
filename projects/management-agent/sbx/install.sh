#!/bin/zsh
# install.sh: put `sbx` and the vmh-sandbox skill where the harnesses on this Mac find them (phase 11, PHASE11.md).
#   - ~/.local/bin/sbx            a wrapper that runs THIS checkout's sbx.ts with node (run install.sh from the live
#                                 checkout on master, not from a worktree, so the wrapper keeps working after the
#                                 worktree is removed)
#   - ~/.claude/skills/vmh-sandbox   the skill for Claude Code (a copy of skills/vmh-sandbox)
#   - ~/.pi/agent/skills/vmh-sandbox the same skill for Pi (Pi reads the same SKILL.md format)
# Idempotent: re-run after the skill or sbx changes. Prints INSTALL_OK at the end. Nothing here holds a secret.
set -eu
here=${0:A:h}; root=${here:h:h:h}
sbx=$here/sbx.ts skill=$root/skills/vmh-sandbox
[[ -r $sbx && -r $skill/SKILL.md ]] || { echo "INSTALL_FAILED: run from a checkout that has sbx.ts and skills/vmh-sandbox"; exit 1; }
[[ $root != *-wt-* ]] || echo "NOTE: installing from a worktree ($root): the wrapper stops working when it is removed"
mkdir -p ~/.local/bin
cat > ~/.local/bin/sbx.new <<EOF
#!/bin/zsh
# sbx wrapper, written by projects/management-agent/sbx/install.sh (phase 11). Runs the checkout's sbx.ts.
exec node ${(q)sbx} "\$@"
EOF
chmod 755 ~/.local/bin/sbx.new && \mv -f ~/.local/bin/sbx.new ~/.local/bin/sbx
for d in ~/.claude/skills ~/.pi/agent/skills; do
  [[ -d $d ]] || { echo "skipped $d (no such folder: that harness is not set up here)"; continue; }
  mkdir -p $d/vmh-sandbox && \cp -f $skill/SKILL.md $d/vmh-sandbox/SKILL.md && echo "skill copied to $d/vmh-sandbox"
done
echo "INSTALL_OK sbx -> $sbx"
