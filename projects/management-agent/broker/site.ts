// site.ts: this site's addresses and names for the broker, read from the host project's site.conf
// (projects/xcpng-migration/site.conf: local only, git-ignored; template site.conf.example). Since 2026-11-30 the
// broker's code carries no site address; it reads them here ONCE at start, so restart the broker after changing
// site.conf (the zsh scripts it runs read the same file themselves through scripts/site.sh).
//
// Same rules as scripts/site.sh, so both readers agree on every file:
//   - KEY=value lines, optional double quotes, comments on their own lines; the file is parsed, never executed;
//   - a SITE_* variable already set (non-empty) in the environment wins; SITE_CONF overrides the file's path;
//   - a missing file, a malformed line, a missing key or a malformed address THROWS (the broker then refuses to
//     start, loudly, instead of running with an empty address).
import { readFileSync } from "node:fs";
import { join } from "node:path";

export type Site = {
	/** dom0's management address */ dom0: string;
	/** the Xen Orchestra VM */ xo: string;
	/** agent-gw on the LAN (sandbox egress gateway, jump user) */ agw: string;
	/** the LAN's first three octets: static VM addresses are <lanPrefix>.x/24 */ lanPrefix: string;
	/** the LAN's default gateway */ lanGw: string;
	/** the sandbox networks' first two octets (owner network n = <sbxPrefix>.n.0/24) */ sbxPrefix: string;
	/** the host's name (XAPI name-label) */ hostName: string;
	/** the site's DNS domain ("" when SITE_DOMAIN is not set; only the push scrub uses it) */ domain: string;
	/** the host's out-of-band controller (HPE iLO) */ ilo: string;
	/** the iLO's pinned TLS public key(s): sha256//<base64>, several joined with ";" (phase 12 iLO client) */ iloPin: string;
	/** the Xen Orchestra VM's XAPI uuid ("" when SITE_XO_UUID is not set). The hardware monitor identifies XO ONLY by this: it is
	 *  never shut down by the overheat action, and without it the monitor's overheat actions refuse to act (observe is unaffected). */ xoUuid: string;
};

const OCTET = "(25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])";
const SHAPES: Record<string, RegExp> = {
	a: new RegExp(`^${OCTET}\\.${OCTET}\\.${OCTET}\\.${OCTET}$`),
	p3: new RegExp(`^${OCTET}\\.${OCTET}\\.${OCTET}$`),
	p2: new RegExp(`^${OCTET}\\.${OCTET}$`),
	s: /./,
	// A curl --pinnedpubkey value: one or more sha256//<44-char base64 ending "="> joined by ";" (same rule as ilo-pin.sh).
	uuid: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
	pin: /^sha256\/\/[A-Za-z0-9+/]{43}=(;sha256\/\/[A-Za-z0-9+/]{43}=)*$/,
};
// The keys the broker needs, with their shapes (a subset of site.sh's required keys).
const NEED: Record<string, string> = {
	SITE_DOM0: "a", SITE_XO: "a", SITE_AGW: "a", SITE_LAN_GW: "a", SITE_LAN_PREFIX: "p3", SITE_SBX_PREFIX: "p2", SITE_HOST_NAME: "s",
	SITE_ILO: "a", SITE_ILO_PIN: "pin",
};

/** Parse site.conf text into a key → value map (no validation). Throws on a malformed line. */
export function parseSiteConf(text: string, where: string): Record<string, string> {
	const out: Record<string, string> = {};
	for (const raw of text.split(/\r?\n/)) {
		if (/^\s*(#|$)/.test(raw)) continue;
		const m = raw.match(/^(SITE_[A-Z0-9_]+)=(.*)$/);
		if (!m) throw new Error(`site.conf: malformed line in ${where} (want SITE_NAME=value): ${raw.slice(0, 60)}`);
		let v = m[2];
		if (v.length >= 2 && v.startsWith('"') && v.endsWith('"')) v = v.slice(1, -1);
		out[m[1]] = v;
	}
	return out;
}

/** Validate parsed values (the environment wins) and build the Site. Throws on a missing or malformed key. */
export function siteFrom(kv: Record<string, string>, env: NodeJS.ProcessEnv, where: string): Site {
	const get = (k: string) => {
		const v = env[k] || kv[k] || "";
		if (!v) throw new Error(`site.conf: ${k} is missing or empty in ${where}`);
		if (!SHAPES[NEED[k]].test(v)) throw new Error(`site.conf: ${k} in ${where} is not a valid value: ${v}`);
		return v;
	};
	return { dom0: get("SITE_DOM0"), xo: get("SITE_XO"), agw: get("SITE_AGW"), lanPrefix: get("SITE_LAN_PREFIX"),
		lanGw: get("SITE_LAN_GW"), sbxPrefix: get("SITE_SBX_PREFIX"), hostName: get("SITE_HOST_NAME"),
		ilo: get("SITE_ILO"), iloPin: get("SITE_ILO_PIN"),
		// Optional: absent means no domain to scrub (an old site.conf must still start the broker).
		domain: (env.SITE_DOMAIN || kv.SITE_DOMAIN || "").trim().toLowerCase(),
		// Optional (an old site.conf must still start the broker), but checked when present: a malformed uuid refuses to start
		// rather than silently leaving XO unidentified.
		xoUuid: (() => { const v = (env.SITE_XO_UUID || kv.SITE_XO_UUID || "").trim().toLowerCase(); if (v && !SHAPES.uuid.test(v)) throw new Error(`site.conf: SITE_XO_UUID in ${where} is not a valid uuid: ${v}`); return v; })() };
}

/** Load and validate the site values the broker uses. `project` is the host project folder (projects/xcpng-migration). */
export function loadSite(project: string, env: NodeJS.ProcessEnv = process.env): Site {
	const file = env.SITE_CONF || join(project, "site.conf");
	let text: string;
	try { text = readFileSync(file, "utf8"); } catch (e: any) {
		throw new Error(`site.conf: cannot read ${file} (${e?.code ?? e}); copy site.conf.example to site.conf and fill it in`);
	}
	return siteFrom(parseSiteConf(text, file), env, file);
}

/** Self-test of the reader (pure: text in, values or errors out). `check` is the broker self-test's recorder. */
export function siteSelftest(check: (name: string, ok: boolean) => void) {
	// Phase 12: the iLO address and its pinned TLS key (RFC 5737 address, made-up pin of the right shape).
	const pin = "sha256//" + "A".repeat(43) + "=";
	const good = `# c\nSITE_ILO=192.0.2.3\nSITE_ILO_PIN=${pin}\nSITE_DOM0=192.0.2.7\nSITE_XO=192.0.2.8\nSITE_AGW=192.0.2.9\nSITE_LAN_GW=192.0.2.1\nSITE_LAN_PREFIX=192.0.2\nSITE_SBX_PREFIX=10.99\nSITE_HOST_NAME=\"host-01\"\n`;
	const load = (text: string, env: NodeJS.ProcessEnv = {}) => {
		try { return { site: siteFrom(parseSiteConf(text, "test"), env, "test") }; } catch (e: any) { return { err: String(e?.message ?? e) }; }
	};
	const a = load(good);
	check("site.conf: parsed, quotes stripped", a.site?.dom0 === "192.0.2.7" && a.site?.hostName === "host-01" && a.site?.sbxPrefix === "10.99");
	check("site.conf: SITE_DOMAIN is optional and lower-cased", a.site?.domain === "" && load(good + "SITE_DOMAIN=Lab.Example\n").site?.domain === "lab.example");
	check("site.conf: the environment wins over the file", load(good, { SITE_DOM0: "198.51.100.7" }).site?.dom0 === "198.51.100.7");
	check("site.conf: a missing key is refused", !!load(good.replace(/SITE_XO=.*\n/, "")).err);
	check("site.conf: a malformed address is refused", !!load(good.replace("192.0.2.7", "192.0.2.700")).err);
	check("site.conf: SITE_XO_UUID is optional (empty when absent) and read when present", a.site?.xoUuid === "" && load(good + "SITE_XO_UUID=00000000-0000-4000-8000-000000000001\n").site?.xoUuid === "00000000-0000-4000-8000-000000000001");
	check("site.conf: a malformed SITE_XO_UUID is refused naming it", /SITE_XO_UUID/.test(load(good + "SITE_XO_UUID=not-a-uuid\n").err ?? ""));
	check("site.conf: a malformed line is refused", !!load("SITE_DOM0 = 192.0.2.4\n").err);
	check("site.conf: the iLO address is read into ilo", load(good).site?.ilo === "192.0.2.3" && load(good).site?.iloPin === pin);
	check("site.conf: two joined pins are accepted", load(good.replace(pin, `${pin};${pin}`)).site?.iloPin === `${pin};${pin}`);
	check("site.conf: a malformed iLO pin is refused naming SITE_ILO_PIN", /SITE_ILO_PIN/.test(load(good.replace(pin, "sha256//short=")).err ?? ""));
	check("site.conf: a missing iLO pin is refused", /SITE_ILO_PIN/.test(load(good.replace(/SITE_ILO_PIN=.*\n/, "")).err ?? ""));
	let missingFile = false;
	try { loadSite("/nonexistent-project", { SITE_CONF: "/nonexistent-site-conf" }); } catch { missingFile = true; }
	check("site.conf: a missing file is refused", missingFile);
}
