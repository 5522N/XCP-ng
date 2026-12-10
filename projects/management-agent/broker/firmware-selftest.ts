// firmware-selftest.ts: the firmware check (firmware.ts). Offline: the network and the iLO are stubs fed from
// fixtures/firmware/ (an SDR listing excerpt and a Redfish FirmwareInventory with the 2026-12-10 values). Called from
// broker.ts --selftest; writes only into the directory it is given.
import { mkdirSync, readFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createFirmware, firmwareView, fwLess, fwUnmanaged, fwVersionParts, newestPublished, parseSdrListing } from "./firmware.ts";
import type { FwEntry } from "./firmwarecatalogue.ts";

type Check = (name: string, ok: boolean, detail?: string) => void;
const HERE = dirname(fileURLToPath(import.meta.url));
const J = JSON.stringify;

export async function firmwareSelftest(check: Check, tmpDir: string): Promise<void> {
	mkdirSync(tmpDir, { recursive: true });
	const listing = readFileSync(join(HERE, "fixtures/firmware/sdr-listing.html"), "utf8");
	const inventory = JSON.parse(readFileSync(join(HERE, "fixtures/firmware/inventory.json"), "utf8"));

	// Version parsing and ordering.
	const p = (s: string, c: any) => J(fwVersionParts(s, c));
	check("firmware: iLO versions parse (with date, with the iLO 4 prefix); junk is null",
		p("2.70 May 07 2019", "ilo4") === "[2,70]" && p("iLO 4 v2.70", "ilo4") === "[2,70]" && p("2.82", "ilo4") === "[2,82]"
		&& p("", "ilo4") === "null" && p("garbage", "ilo4") === "null" && p("2.70; rm -rf /", "ilo4") === "null", [p("2.70 May 07 2019", "ilo4"), p("iLO 4 v2.70", "ilo4"), p("garbage", "ilo4")].join(" "));
	check("firmware: ROM versions parse only for family P95",
		p("P95 v2.52 (10/25/2017)", "system-rom") === "[2,52]" && p("U19 v2.52 (10/25/2017)", "system-rom") === "null" && p("", "system-rom") === "null");
	check("firmware: H240 versions parse", p("7.00", "h240") === "[7,0]" && p("7.20", "h240") === "[7,20]" && p("seven", "h240") === "null");
	check("firmware: fwLess orders numerically, equal is false, null input is null",
		fwLess("2.70", "2.82", "ilo4") === true && fwLess("7.00", "7.20", "h240") === true && fwLess("7.00", "7.00", "h240") === false
		&& fwLess("2.100", "2.82", "ilo4") === false && fwLess(null as any, "2.82", "ilo4") === null && fwLess("x", "2.82", "ilo4") === null);

	// The SDR listing.
	const files = parseSdrListing(listing);
	check("firmware: the SDR listing yields rpm names only (no compsig, no page furniture)",
		files.includes("firmware-ilo4-2.82-1.1.i386.rpm") && files.every((f) => /^firmware-.*\.rpm$/.test(f)) && new Set(files).size === files.length, J(files));
	const ni = newestPublished(files, "ilo4");
	check("firmware: the newest published iLO 4 package is 2.82", ni?.file === "firmware-ilo4-2.82-1.1.i386.rpm" && ni.version === "2.82", J(ni));
	check("firmware: the H240 package is found by its model id; system-rom is never published",
		newestPublished(files, "h240")?.version === "7.00" && newestPublished(files, "system-rom") === null && newestPublished(["firmware-ilo4-2.8x-1.1.i386.rpm"], "ilo4") === null);

	// A full run with stubs.
	const urls: string[] = [];
	let ctrlFw: string | null = "7.00";
	const mk = (dir: string, over: any = {}) => createFirmware({
		stateDir: dir,
		catalogue: () => ({}),
		fetchText: async (u: string) => { urls.push(u); return listing; },
		ilo: { get: async (rel: string) => { if (rel !== "Systems/1/FirmwareInventory/") throw new Error(`unexpected ${rel}`); return inventory; } },
		ctrlFirmware: () => ctrlFw,
		now: () => T,
		...over,
	});
	let T = Date.parse("2026-12-10T12:00:00Z");
	const dir1 = join(tmpDir, "run1"); mkdirSync(dir1, { recursive: true });
	const fw = mk(dir1);
	check("firmware: no result before the first run", fw.latest() === null);
	const r = await fw.run();
	const by = (x: any, c: string) => x?.components.find((k: any) => k.component === c);
	check("firmware: a run reads fwpp-gen9/current/ only (empty catalogue)", urls.length === 1 && urls[0] === "https://downloads.linux.hpe.com/SDR/repo/fwpp-gen9/current/", J(urls));
	check("firmware: iLO 2.70 vs published 2.82 with an empty catalogue is update-not-catalogued",
		by(r, "ilo4")?.state === "update-not-catalogued" && by(r, "ilo4")?.running === "2.70 May 07 2019" && by(r, "ilo4")?.published === "2.82" && by(r, "ilo4")?.catalogue_key === null, J(by(r, "ilo4")));
	check("firmware: H240 7.00 vs published 7.00 is current", by(r, "h240")?.state === "current" && by(r, "h240")?.running === "7.00", J(by(r, "h240")));
	check("firmware: the system ROM is not-published (HPE ships it outside the repository)", by(r, "system-rom")?.state === "not-published" && by(r, "system-rom")?.running === "P95 v2.52 (10/25/2017)", J(by(r, "system-rom")));
	const un = r?.unmanaged ?? [];
	const ids = un.map((u: any) => `${u.id}:${u.why}`).sort().join(",");
	check("firmware: every other inventory item is listed as unmanaged, with its reason (NIC, ROM backup, not managed)",
		ids === "14e41665103c22bd:nic,IntelligentProvisioning:not-managed,PlatformDefinitionTable:not-managed,SPSFirmwareVersionData:not-managed,SystemProgrammableLogicDevice:not-managed,SystemRomBackup:rom-backup"
		&& un.find((u: any) => u.id === "SPSFirmwareVersionData")?.running === "3.1.3.21.8", ids);
	check("firmware: unmanaged text is cleaned and clipped; a bad id is skipped; no inventory gives null",
		fwUnmanaged({ Current: { "X": [{ Name: "a\nb" + "c".repeat(100), VersionString: "1\u0007" }], "bad id;": [{ Name: "x" }] } })?.map((u) => `${u.name.length}|${u.running}`).join() === "60|1"
		&& fwUnmanaged(null) === null && fwUnmanaged({ Current: [] }) === null);
	const many = { Current: Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`Item${i}`, [{ Name: `n${i}`, VersionString: "1" }]])) };
	const mu = fwUnmanaged(many) as any;
	const extra = fwUnmanaged({ Current: { SystemBMC: [{ Name: "iLO", VersionString: "2.82" }, { Name: "second BMC item", VersionString: "9" }] } });
	check("firmware: unmanaged is capped at 20 and marked truncated; a second item under a managed id is listed, the first is not",
		mu.length === 20 && mu.truncated === true && extra?.length === 1 && extra[0].name === "second BMC item", J(extra));
	let calls = 0;
	const rx = await mk(join(tmpDir, "run-extra-fail"), { ilo: { get: async () => { calls++; if (calls === 3) throw new Error("iLO busy"); return inventory; } } }).run();
	check("firmware: a failing extra inventory read leaves unmanaged null and the managed results intact",
		rx.unmanaged === null && by(rx, "ilo4")?.running === "2.70 May 07 2019" && by(rx, "system-rom")?.running === "P95 v2.52 (10/25/2017)", J({ calls, u: rx.unmanaged }));
	check("firmware: the result is saved atomically and reloaded by a new instance",
		existsSync(join(dir1, "firmware.json")) && !existsSync(join(dir1, "firmware.json.tmp")) && mk(dir1).latest()?.at === "2026-12-10T12:00:00.000Z");

	// A catalogued newer entry; its folder is read too.
	const entry = (c: string, v: string, folder: string): FwEntry => ({ component: c as any, match: {}, version: v, package: { file: "firmware-x.rpm", folder, sha256: "a".repeat(64), size: 1 }, signer: "0".repeat(40), signature_checked: "2026-12-10", method: "ilo-uri", reboot: "none", description: "fixture" });
	urls.length = 0;
	const r2 = await mk(join(tmpDir, "run2"), { catalogue: () => ({ "ilo4-2.82": entry("ilo4", "2.82", "fwpp-gen9/2.82"), "rom-x": entry("system-rom", "2.60", "owner-supplied") }) }).run();
	check("firmware: a catalogued newer version is update-catalogued with its key; folders read are current plus the catalogue's (not owner-supplied)",
		by(r2, "ilo4")?.state === "update-catalogued" && by(r2, "ilo4")?.catalogue_key === "ilo4-2.82" && by(r2, "system-rom")?.state === "update-catalogued" && by(r2, "system-rom")?.catalogue_key === "rom-x"
		&& urls.length === 2 && urls[1] === "https://downloads.linux.hpe.com/SDR/repo/fwpp-gen9/2.82/", J(urls));

	// Dropped and failing inputs.
	const bad = JSON.parse(J(inventory)); bad.Current.SystemBMC[0].VersionString = "2.70\n$(reboot)";
	const r3 = await mk(join(tmpDir, "run3"), { ilo: { get: async () => bad } }).run();
	check("firmware: a malformed running value is dropped (running null, state unknown)", by(r3, "ilo4")?.running === null && by(r3, "ilo4")?.state === "unknown", J(by(r3, "ilo4")));
	const r4 = await mk(join(tmpDir, "run4"), { fetchText: async () => { throw new Error("offline"); }, ilo: { get: async () => { throw new Error("no iLO"); } }, ctrlFirmware: () => null }).run();
	check("firmware: with no network and no iLO every component is unknown except the never-published ROM",
		by(r4, "ilo4")?.state === "unknown" && by(r4, "h240")?.state === "unknown" && by(r4, "system-rom")?.state === "not-published" && by(r4, "ilo4")?.running === null, J(r4));
	const r5 = await mk(join(tmpDir, "run5"), { fetchText: async () => "<a href=\"firmware-ilo4-9.99-1.1.i386.rpm\">x</a>" + "x".repeat(10) }).run();
	check("firmware: a lying listing is only data (a newer iLO name is shown as published)", by(r5, "ilo4")?.published === "9.99" && by(r5, "ilo4")?.state === "update-not-catalogued");

	// runningVersion reads fresh.
	const fw6 = mk(join(tmpDir, "run6"));
	check("firmware: runningVersion reads the iLO and ROM fresh and the H240 from the monitor's reading",
		await fw6.runningVersion("ilo4") === "2.70 May 07 2019" && await fw6.runningVersion("system-rom") === "P95 v2.52 (10/25/2017)" && await fw6.runningVersion("h240") === "7.00");
	ctrlFw = null;
	check("firmware: runningVersion(h240) is null with no fresh controller reading", await fw6.runningVersion("h240") === null);

	// Refresh limit: once per 10 minutes.
	const fw7 = mk(join(tmpDir, "run7"));
	const a = await fw7.refresh(), b = await fw7.refresh();
	T += 11 * 60_000;
	const c = await fw7.refresh();
	check("firmware: ?refresh runs at most once per 10 minutes", a.refused === undefined && typeof b.refused === "string" && c.refused === undefined, J([a, b, c]));

	// GET /v1/firmware (final review, minor 1): with FIRMWARE_OFF=1 a ?refresh=1 runs NO check (the off switch holds for the
	// manual refresh too) and says so; with the switch on, it runs one; without ?refresh nothing runs either way.
	let runs = 0;
	const stub = { latest: () => null, refresh: async () => { runs++; return {}; } };
	const off = await firmwareView(stub, true, true), offPlain = await firmwareView(stub, false, true);
	const runsOff = runs;
	const on = await firmwareView(stub, true, false);
	const none = await firmwareView(null, true, false);
	check("firmware: ?refresh=1 with FIRMWARE_OFF=1 runs no check and answers refresh_refused 'firmware check is off'",
		runsOff === 0 && off.refresh_refused === "firmware check is off" && offPlain.refresh_refused === undefined && runs === 1 && on.refresh_refused === undefined
		&& none.refresh_refused === "the firmware check is not running" && typeof off.schedule === "string", J({ runs, off, offPlain, on, none }));
}
