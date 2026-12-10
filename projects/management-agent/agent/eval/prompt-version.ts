// prompt-version.ts: print the current prompt version (eval/replay.ts promptVersion(): 12 hex digits over the agent's
// INSTRUCTIONS and the empty triage prompt) and nothing else. set-model.sh calls it to find the eval summary that
// belongs to the prompts now in the code.
// Usage: node projects/management-agent/agent/eval/prompt-version.ts
// Needs the SITE_* variables in the environment (INSTRUCTIONS embeds them; site.ts refuses to load without them): the
// caller sources scripts/site.sh and exports SITE_HOST_NAME SITE_DOM0 SITE_XO SITE_AGW SITE_LAN_PREFIX SITE_SBX_PREFIX.
import { promptVersion } from "./replay.ts";

process.stdout.write(promptVersion() + "\n");
