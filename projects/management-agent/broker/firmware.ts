// firmware.ts: is the host's firmware behind? (phase 13, "The check" in docs/superpowers/specs/2026-12-10-firmware-updates-design.md.)
// Read-only, modelled on xoupdates.ts. Every 24 h (first run 10 min after start) it
//   1. reads the RUNNING versions: iLO 4 and the system ROM from Redfish Systems/1/FirmwareInventory/ (the hardware
//      monitor's read-only account, fresh each time); the H240 from the hardware monitor's latest real ssacli reading,
//      used only while that reading is under 15 minutes old (ruling R2: the controller is not in the Redfish inventory
//      under a stable key, and dom0 is never read by this module);
//   2. lists HPE's public repository (SDR) folders: fwpp-gen9/current/ plus each distinct folder the firmware catalogue
//      names (never `owner-supplied`), and takes the newest package file per component;
//   3. compares both with the catalogue (firmwarecatalogue.ts), per component:
//        update-catalogued      the catalogue holds a newer version (the agent may propose it, by key)
//        update-not-catalogued  the repository holds a newer one that nobody has reviewed and catalogued yet
//        current                running equals the newest published
//        not-published          HPE publishes nothing for this component in the repository (the system ROM never is)
//        unknown                a value is missing, malformed or could not be compared
// Everything that comes back from the network (the iLO, the listing) is DATA: it must match a strict shape or it is
// dropped (state unknown); nothing from it is executed, and only the parsed version number is kept from a file name.
// Limits: version ordering is numeric on major.minor only (HPE's date and family text are ignored); the ROM family
// must be P95 (this host's board), another family is "unknown" rather than guessed.
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { FwEntry } from "./firmwarecatalogue.ts";

export const FW_SDR_BASE = "https://downloads.linux.hpe.com/SDR/repo/";
export const FW_CURRENT_FOLDER = "fwpp-gen9/current/";
export const FW_EVERY_MS = 24 * 3600_000;
export const FW_FIRST_MS = 10 * 60_000;
/** A manual refresh (?refresh=1) is honoured at most this often. */
export const FW_REFRESH_MIN_MS = 10 * 60_000;
/** The hardware monitor's controller reading counts as "running" only while it is younger than this (ruling R2). */
export const FW_CTRL_MAX_AGE_MS = 15 * 60_000;
export const FW_SCHEDULE = "every 24 h, first 10 min after start";

/** GET /v1/firmware's answer. `refresh` = ?refresh=1; `off` = FIRMWARE_OFF=1, which holds for the manual refresh too: no
 *  check runs (it would fetch HPE's listings and read the iLO) and refresh_refused says why (final review, minor 1). */
export async function firmwareView(fw: { latest(): FwResult | null; refresh(): Promise<{ refused?: string }> } | null, refresh: boolean, off: boolean) {
	let refused: string | undefined;
	if (refresh) refused = off ? "firmware check is off" : !fw ? "the firmware check is not running" : (await fw.refresh()).refused;
	return { latest: fw?.latest() ?? null, schedule: FW_SCHEDULE, ...(refused ? { refresh_refused: refused } : {}) };
}

export type FwComponentName = "ilo4" | "h240" | "system-rom";
export const FW_COMPONENTS: readonly FwComponentName[] = ["ilo4", "h240", "system-rom"];
export type FwState = "current" | "update-catalogued" | "update-not-catalogued" | "not-published" | "unknown";
export type FwComponent = { component: FwComponentName; running: string | null; published: string | null; catalogue_key: string | null; state: FwState };
/** A firmware item the iLO reports that phase 13 does NOT check or update (2026-12-10, after the agent said it had
 *  "checked every component"): listed so the agent and the owner see what is outside the check. why: "nic" (never
 *  updated: it carries the management network), "rom-backup" (the redundant ROM image, not a separate part) or
 *  "not-managed" (no checker or installer). Names and versions are the iLO's text, cleaned and clipped. */
export type FwUnmanaged = { id: string; name: string; running: string | null; why: "nic" | "rom-backup" | "not-managed" };
export type FwResult = { at: string; components: FwComponent[]; unmanaged?: FwUnmanaged[] | null; unmanaged_truncated?: boolean };
/** Inventory ids the three managed components come from (the H240 by its PCI id, as the iLO keys it). */
export const FW_MANAGED_IDS = new Set(["SystemBMC", "SystemRomActive", "103c3239103c21c7"]);
const invText = (v: unknown, n: number): string | null => (typeof v === "string" ? v.replace(/[^\x20-\x7e]+/g, " ").trim().slice(0, n) || null : null);
/** The unmanaged list from a Redfish FirmwareInventory (null when it is not an object). At most 20 items. Pure. */
export function fwUnmanaged(inv: any): FwUnmanaged[] | null {
	const cur = inv?.Current;
	if (!cur || typeof cur !== "object" || Array.isArray(cur)) return null;
	const out: FwUnmanaged[] = [];
	for (const [id, list] of Object.entries(cur)) {
		if (!/^[A-Za-z0-9]{1,40}$/.test(id)) continue;
		// A managed id's FIRST item is the managed component (its version is read elsewhere); any further item under the
		// same id is listed here, so nothing the iLO reports is hidden (review 2026-12-10).
		const items = (Array.isArray(list) ? list : []).slice(FW_MANAGED_IDS.has(id) ? 1 : 0);
		for (const it of items.slice(0, 4)) {
			const name = invText((it as any)?.Name, 60) ?? id;
			// "nic" is a heuristic on the iLO's own name text (labels only: nothing is updated either way).
			const why = id === "SystemRomBackup" ? "rom-backup" : /\b(nic|ethernet|network)\b/i.test(name) ? "nic" : "not-managed";
			out.push({ id, name, running: invText((it as any)?.VersionString, 40), why });
			if (out.length >= 20) { (out as any).truncated = true; return out; }
		}
	}
	return out;
}

// Strict shapes. Running values (from Redfish):
const RE_ILO = /^(?:iLO ?4 )?v?(\d{1,3})\.(\d{1,3})(?: [A-Za-z]{3} \d{1,2} \d{4})?$/;         // "2.70 May 07 2019", "iLO 4 v2.70"
const RE_ROM = /^(?:(P\d{2}) )?v?(\d{1,3})\.(\d{1,3})(?: \(\d{2}\/\d{2}\/\d{4}\))?$/;          // "P95 v2.52 (10/25/2017)"; a bare "2.60" (a catalogue version) also parses
const RE_H240 = /^(\d{1,3})\.(\d{2})$/;                                                       // "7.00"
const ROM_FAMILY = "P95";
// Published package names (from the SDR listing); the version is the capture:
const RPM: Partial<Record<FwComponentName, RegExp>> = {
	ilo4: /^firmware-ilo4-(\d{1,3}\.\d{2})-[A-Za-z0-9._]+\.i386\.rpm$/,
	h240: /^firmware-smartarray-ea3138d8e8-(\d{1,3}\.\d{2})-[A-Za-z0-9._]+\.x86_64\.rpm$/,
};

/** [major, minor] of a version string as the component prints it, or null for anything else. */
export function fwVersionParts(s: string, component: FwComponentName): number[] | null {
	const t = String(s ?? "").trim();
	if (!t || t.length > 40) return null;
	if (component === "ilo4") { const m = RE_ILO.exec(t); return m ? [Number(m[1]), Number(m[2])] : null; }
	if (component === "system-rom") {
		const m = RE_ROM.exec(t);
		return m && (m[1] === undefined || m[1] === ROM_FAMILY) ? [Number(m[2]), Number(m[3])] : null;
	}
	if (component === "h240") { const m = RE_H240.exec(t); return m ? [Number(m[1]), Number(m[2])] : null; }
	return null;
}
/** a < b for two version strings of one component; null when either does not parse. */
export function fwLess(a: string, b: string, component: FwComponentName): boolean | null {
	const x = fwVersionParts(a, component), y = fwVersionParts(b, component);
	if (!x || !y) return null;
	return x[0] !== y[0] ? x[0] < y[0] : x[1] < y[1];
}

/** The .rpm file names in an Apache-style directory listing (hrefs only, each once; names of any other shape are dropped). */
export function parseSdrListing(html: string): string[] {
	const out = new Set<string>();
	for (const m of String(html).matchAll(/href="(firmware-[A-Za-z0-9._-]{1,120}\.rpm)"/g)) out.add(m[1]);
	return [...out];
}
/** The newest published package of a component among `files`, with its version; null when none (system-rom: always). */
export function newestPublished(files: string[], component: FwComponentName): { file: string; version: string } | null {
	const re = RPM[component];
	if (!re) return null;
	let best: { file: string; version: string } | null = null;
	for (const f of files) {
		const m = re.exec(f);
		if (m && (best === null || fwLess(best.version, m[1], component) === true)) best = { file: f, version: m[1] };
	}
	return best;
}

export type FirmwareDeps = {
	stateDir: string;
	/** the validated catalogue (firmwarecatalogue.ts); may throw, then the check runs as if it were empty */
	catalogue: () => Record<string, FwEntry>;
	/** GET a URL as text, at most FETCH_MAX_BYTES, with a time limit; throws on any failure */
	fetchText: (url: string) => Promise<string>;
	/** the broker's iLO client, read-only monitor account (ilo.ts): only get() is used */
	ilo: { get: (rel: string) => Promise<any> };
	/** the hardware monitor's latest real controller firmware, or null when none or older than 15 minutes (hardware.ts) */
	ctrlFirmware: () => string | null;
	now?: () => number;
	log?: (line: string) => void;
	/** Wave 1.1: one history marker (kind "firmware") when a component's running version changes, label
	 *  "<component> <old> -> <new>". Without it nothing is marked. */
	mark?: (label: string) => void;
};

export function createFirmware(d: FirmwareDeps) {
	const file = join(d.stateDir, "firmware.json");
	const now = d.now ?? Date.now;
	let last: FwResult | null = null;
	try { if (existsSync(file)) last = JSON.parse(readFileSync(file, "utf8")); } catch { last = null; }
	// The last NON-NULL running version per component (seeded from the saved result, so a broker restart neither loses nor
	// invents a change): a reading that comes back null (iLO restarting, the controller reading over 15 min old) is skipped,
	// so old -> null -> new still gives one marker. A component seen for the first time gives none.
	const seenRunning: Partial<Record<FwComponentName, string>> = {};
	for (const c of Array.isArray(last?.components) ? last!.components : []) {
		if (c && FW_COMPONENTS.includes(c.component) && typeof c.running === "string" && fwVersionParts(c.running, c.component)) seenRunning[c.component] = c.running;
	}
	let running = false, lastRefreshAt = -Infinity, timer: ReturnType<typeof setTimeout> | undefined;
	const save = (r: FwResult) => { const t = `${file}.tmp`; writeFileSync(t, JSON.stringify(r, null, 1), { mode: 0o600 }); renameSync(t, file); };
	const clean = (e: unknown) => String((e as Error)?.message ?? e).replace(/[\x00-\x1f\x7f]/g, "?").slice(0, 120);

	/** The iLO's Redfish firmware inventory: the first VersionString under `Current[id]`, or null. Read FRESH each call. */
	async function inventoryValue(id: "SystemBMC" | "SystemRomActive"): Promise<string | null> {
		const inv = await d.ilo.get("Systems/1/FirmwareInventory/");
		const v = inv?.Current?.[id]?.[0]?.VersionString;
		return typeof v === "string" ? v : null;
	}
	/** The running version string of a component, as the component prints it, or null (unreadable or malformed: dropped). */
	async function runningVersion(c: FwComponentName): Promise<string | null> {
		let v: string | null = null;
		try {
			if (c === "ilo4") v = await inventoryValue("SystemBMC");
			else if (c === "system-rom") v = await inventoryValue("SystemRomActive");
			else v = d.ctrlFirmware();   // R2: the monitor's reading, already limited to 15 minutes by its accessor
		} catch (e) { d.log?.(`firmware: could not read ${c}: ${clean(e)}`); return null; }
		if (v === null) return null;
		const t = v.trim();
		return fwVersionParts(t, c) ? t : null;
	}

	async function check(): Promise<FwResult> {
		let cat: Record<string, FwEntry> = {};
		try { cat = d.catalogue(); } catch (e) { d.log?.(`firmware: catalogue unreadable, checking without it: ${clean(e)}`); }
		const entries = Object.entries(cat);
		// Folders: fwpp-gen9/current/ first, then each distinct catalogue folder (owner-supplied has no listing).
		const folders = [FW_CURRENT_FOLDER, ...new Set(entries.map(([, e]) => e.package.folder).filter((f) => f !== "owner-supplied").map((f) => (f.endsWith("/") ? f : `${f}/`)))]
			.filter((f, i, a) => a.indexOf(f) === i);
		const files: string[] = []; let listed = 0;
		for (const f of folders) {
			try { files.push(...parseSdrListing(await d.fetchText(FW_SDR_BASE + f))); listed++; }
			catch (e) { d.log?.(`firmware: could not list ${f}: ${clean(e)}`); }
		}
		const components: FwComponent[] = [];
		for (const c of FW_COMPONENTS) {
			const runningV = await runningVersion(c);
			const pub = newestPublished(files, c);
			// The newest catalogued entry for this component that is newer than what runs.
			let ck: string | null = null, cv: string | null = null;
			if (runningV) for (const [k, e] of entries) {
				if (e.component === c && fwLess(runningV, e.version, c) === true && (cv === null || fwLess(cv, e.version, c) === true)) { cv = e.version; ck = k; }
			}
			let state: FwState;
			if (ck) state = "update-catalogued";
			else if (c === "system-rom") state = "not-published";   // HPE ships the ROM outside the repository
			else if (runningV === null) state = "unknown";
			else if (pub === null) state = listed === 0 ? "unknown" : "not-published";
			else { const less = fwLess(runningV, pub.version, c); state = less === null ? "unknown" : less ? "update-not-catalogued" : "current"; }
			components.push({ component: c, running: runningV, published: pub?.version ?? null, catalogue_key: ck, state });
		}
		// Everything else the iLO lists, as "not checked" (one more read: the managed versions above are read fresh each).
		let unmanaged: FwUnmanaged[] | null = null;
		try { unmanaged = fwUnmanaged(await d.ilo.get("Systems/1/FirmwareInventory/")); } catch (e) { d.log?.(`firmware: could not list the other components: ${clean(e)}`); }
		const r: FwResult = { at: new Date(now()).toISOString(), components, unmanaged, ...((unmanaged as any)?.truncated ? { unmanaged_truncated: true } : {}) };
		// Running values already passed fwVersionParts (a strict shape, at most 40 characters), so the label holds no free text.
		for (const c of components) {
			if (c.running === null) continue;
			const old = seenRunning[c.component];
			seenRunning[c.component] = c.running;
			if (old !== undefined && old !== c.running && d.mark) { try { d.mark(`${c.component} ${old} -> ${c.running}`); } catch { /* best effort */ } }
		}
		last = r;
		try { save(r); } catch (e) { d.log?.(`firmware: could not save: ${clean(e)}`); }
		return r;
	}

	return {
		/** the latest result (null before the first check) */
		latest: () => last,
		/** the running version of one component, read FRESH (used by the update plans); null when not readable */
		runningVersion,
		/** run one check now (one at a time; a second call while one runs returns the latest result) */
		async run(): Promise<FwResult | null> { if (running) return last; running = true; try { return await check(); } finally { running = false; } },
		/** a run for ?refresh=1: refused when the last manual refresh was under 10 minutes ago (or one is running) */
		async refresh(): Promise<{ refused?: string }> {
			if (running) return { refused: "a check is already running" };
			const t = now();
			if (t - lastRefreshAt < FW_REFRESH_MIN_MS) return { refused: `refreshed ${Math.round((t - lastRefreshAt) / 1000)} s ago; at most one refresh per 10 minutes` };
			lastRefreshAt = t;
			await this.run();
			return {};
		},
		start(first = FW_FIRST_MS, every = FW_EVERY_MS) {
			const tick = () => { this.run().catch(() => undefined).finally(() => { timer = setTimeout(tick, every); timer.unref?.(); }); };
			timer = setTimeout(tick, first); timer.unref?.();
		},
		stop() { if (timer) clearTimeout(timer); },
	};
}
