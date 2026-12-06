// isocatalogue-selftest.ts: the ISO catalogue (isocatalogue.ts): the tracked file validates, and the validator refuses
// whatever could reach a script or a path unchecked. Called from broker.ts --selftest; offline, writes only a temp file.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { entryProblems, loadIsoCatalogue } from "./isocatalogue.ts";
import { LIMITS } from "./plans.ts";

type Check = (name: string, ok: boolean, detail?: string) => void;

export function isoCatalogueSelftest(check: Check): void {
	const cat = loadIsoCatalogue(LIMITS);
	const e = cat["omarchy-4.6.0"];
	check("iso catalogue: the tracked file loads with omarchy-4.6.0 (UEFI, Secure Boot off, recipe omarchy, pinned hash and key)",
		!!e && e.firmware === "uefi" && e.secure_boot === false && e.recipe === "omarchy" && /^[0-9a-f]{64}$/.test(e.sha256) && /^[0-9A-F]{40}$/.test(e.signature.fingerprint),
		Object.keys(cat).join(","));
	// Each mutation of the real entry must be refused, by the field it breaks.
	const bad: [string, any][] = [
		["http URL", { ...e, url: "http://iso.example.org/x.iso" }],
		["a quote in the URL", { ...e, url: "https://iso.example.org/x'.iso" }],
		["a path in file", { ...e, file: "../../etc/passwd.iso" }],
		["a short hash", { ...e, sha256: "abc" }],
		["a lower-case fingerprint", { ...e, signature: { ...e.signature, fingerprint: e.signature.fingerprint.toLowerCase() } }],
		["no recipe", { ...e, recipe: undefined }],
		["an unknown recipe", { ...e, recipe: "type-anything" }],
		["BIOS firmware", { ...e, firmware: "bios" }],
		["a minimum over the caps", { ...e, min: { ...e.min, disk_gib: 999 } }],
		["a shell character in os_tag", { ...e, os_tag: "os:x;reboot" }],
	];
	const missed = bad.filter(([, v]) => entryProblems("omarchy-4.6.0", v, LIMITS).length === 0).map(([n]) => n);
	check("iso catalogue: invalid entries are refused (http, quotes, paths, short hash, fingerprint case, recipe, firmware, sizes, tag)", missed.length === 0, missed.join(", "));
	check("iso catalogue: a key with a slash or upper case is refused", entryProblems("../x", e, LIMITS).length > 0 && entryProblems("Omarchy", e, LIMITS).length > 0);
	// One bad entry stops the whole file (fail closed), naming it.
	const d = mkdtempSync(join(tmpdir(), "vmh000-isocat-"));
	try {
		writeFileSync(join(d, "c.json"), JSON.stringify({ good: e, "bad-1": { ...e, recipe: "none" } }));
		let msg = "";
		try { loadIsoCatalogue(LIMITS, join(d, "c.json")); } catch (x) { msg = String((x as Error).message); }
		check("iso catalogue: one invalid entry fails the whole load, naming it", /bad-1/.test(msg) && !/good:/.test(msg), msg.slice(0, 200));
	} finally { rmSync(d, { recursive: true, force: true }); }
}
