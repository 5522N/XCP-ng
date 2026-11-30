// site.ts: this site's addresses and names inside the agent container (since 2026-11-30 the agent's code carries
// none). They come from the host project's site.conf on the Mac: up.sh loads it through scripts/site.sh and passes
// these SITE_* values as container environment variables (compose.yaml), so re-run `zsh up.sh` after changing
// site.conf. A missing or malformed value stops the agent at start, loudly, instead of running with an empty
// address (the same rule as the broker's site.ts and scripts/site.sh).
const ADDR = /^(25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])(\.(25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])){3}$/;
const PREFIX2 = /^(25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])\.(25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])$/;
const PREFIX3 = /^(25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])(\.(25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])){2}$/;

function need(key: string, shape: RegExp): string {
	const v = process.env[key] ?? "";
	if (!shape.test(v)) throw new Error(`${key} is missing or malformed in the container environment (set by up.sh from site.conf): "${v}"`);
	return v;
}

export const SITE = {
	/** the host's name (XAPI name-label) */ hostName: need("SITE_HOST_NAME", /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/),
	/** dom0's management address */ dom0: need("SITE_DOM0", ADDR),
	/** the Xen Orchestra VM */ xo: need("SITE_XO", ADDR),
	/** agent-gw on the LAN: the jump host in front of the sandboxes */ agw: need("SITE_AGW", ADDR),
	/** the LAN's first three octets: static VM addresses are <lanPrefix>.x/24 */ lanPrefix: need("SITE_LAN_PREFIX", PREFIX3),
	/** the sandbox networks' first two octets (owner network n = <sbxPrefix>.n.0/24) */ sbxPrefix: need("SITE_SBX_PREFIX", PREFIX2),
} as const;
