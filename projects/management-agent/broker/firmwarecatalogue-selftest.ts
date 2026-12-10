// firmwarecatalogue-selftest.ts: the firmware catalogue (firmwarecatalogue.ts): the shipped file loads, and the
// validator refuses whatever could reach a flashing script or a path unchecked. Called from broker.ts --selftest;
// offline, writes only temp files in the directory it is given.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fwEntryProblems, loadFirmwareCatalogue, FW_KEY_RE } from "./firmwarecatalogue.ts";

type Check = (name: string, ok: boolean, detail?: string) => void;

export function firmwareCatalogueSelftest(check: Check, tmpDir: string): void {
	mkdirSync(tmpDir, { recursive: true });
	const FPR = "0123456789ABCDEF0123456789ABCDEF01234567";
	const known = new Set([FPR.toLowerCase()]);
	const good: any = {
		component: "ilo4", match: { redfish_id: "1" }, version: "2.99",
		package: { file: "firmware-ilo4-2.99.rpm", folder: "fwpp-gen9/2.99", sha256: "a".repeat(64), size: 1234567 },
		signer: FPR, signature_checked: "2026-12-10", method: "ilo-uri", reboot: "none", image: "ilo4_299.bin",
		description: "iLO 4 firmware 2.99 (fixture)",
	};
	const probs = (e: any, k = "ilo4-2.99") => fwEntryProblems(k, e, known);
	check("firmware catalogue: a good entry passes", probs(good).length === 0, probs(good).join("; "));
	check("firmware catalogue: an h240 dom0-rpm host-reboot entry passes", probs({ ...good, component: "h240", match: { pci_id: "103c:323b" }, method: "dom0-rpm", reboot: "host", image: undefined, package: { ...good.package, folder: "owner-supplied" } }).length === 0);
	const bad: [string, any][] = [
		["a NIC component", { ...good, component: "nic" }],
		["nic in the file name", { ...good, package: { ...good.package, file: "firmware-nic-1.0.rpm" } }],
		["NIC in the description", { ...good, description: "A NIC update" }],
		["a short hash", { ...good, package: { ...good.package, sha256: "abc" } }],
		["an upper-case hash", { ...good, package: { ...good.package, sha256: "A".repeat(64) } }],
		["an unknown method", { ...good, method: "scp" }],
		["ilo4 with dom0-rpm", { ...good, method: "dom0-rpm", reboot: "host", image: undefined }],
		["a mismatched reboot (ilo-uri, host)", { ...good, reboot: "host" }],
		["a mismatched reboot (dom0-rpm, none)", { ...good, component: "h240", method: "dom0-rpm", reboot: "none", image: undefined }],
		["a missing signature_checked", { ...good, signature_checked: undefined }],
		["an impossible signature date", { ...good, signature_checked: "2026-13-40" }],
		["a short signer", { ...good, signer: "ABCD" }],
		["a signer not in the key list", { ...good, signer: "F".repeat(40) }],
		["a path in the package file", { ...good, package: { ...good.package, file: "../firmware-x.rpm" } }],
		["a bad folder", { ...good, package: { ...good.package, folder: "../../etc" } }],
		["a bad image name", { ...good, image: "../x.bin" }],
		["an image on a dom0-rpm entry", { ...good, component: "h240", method: "dom0-rpm", reboot: "host" }],
		["no ilo-uri image", { ...good, image: undefined }],
		["an empty match", { ...good, match: {} }],
		["a zero size", { ...good, package: { ...good.package, size: 0 } }],
	];
	const missed = bad.filter(([, v]) => probs(v).length === 0).map(([n]) => n);
	check("firmware catalogue: invalid entries are refused (NIC, hash, method, pairing, signature date, signer, paths, image, match, size)", missed.length === 0, missed.join(", "));
	check("firmware catalogue: a malformed key is refused", !FW_KEY_RE.test("../x") && !FW_KEY_RE.test("Ilo4") && probs(good, "../x").length > 0 && probs(good, "Ilo4").length > 0);
	// A version the check's parser cannot read for its component would make every plan refuse "cannot be compared": caught
	// when the catalogue is validated instead (final review, minor 5).
	check("firmware catalogue: a version the parser cannot read for its component is refused (h240 7.20a)",
		fwEntryProblems("h240-7.20a", { ...good, component: "h240", method: "dom0-rpm", reboot: "host", image: undefined, match: { ssacli: true }, version: "7.20a" }, known).some((x) => /version/.test(x)));
	check("firmware catalogue: readable versions pass (ilo4 2.82, h240 7.00, system-rom v2.80)",
		fwEntryProblems("ilo4-2.82", { ...good, version: "2.82" }, known).length === 0
		&& fwEntryProblems("h240-7.00", { ...good, component: "h240", method: "dom0-rpm", reboot: "host", image: undefined, match: { ssacli: true }, version: "7.00" }, known).length === 0
		&& fwEntryProblems("rom-2.80", { ...good, component: "system-rom", method: "dom0-rpm", reboot: "host", image: undefined, match: { redfish_id: "SystemRomActive" }, version: "v2.80" }, known).length === 0);
	check("firmware catalogue: the signer is matched case-insensitively", fwEntryProblems("ilo4-2.99", { ...good, signer: FPR.toLowerCase() }, known).length === 0);

	// Loader: temp files only. The fingerprints file takes comments and either case.
	const fp = join(tmpDir, "fingerprints.txt");
	writeFileSync(fp, `# a comment\n\n${FPR.toLowerCase()}\n`);
	const cat = (o: unknown) => { const f = join(tmpDir, "cat.json"); writeFileSync(f, JSON.stringify(o)); return f; };
	const load = (o: unknown) => { try { return { out: loadFirmwareCatalogue(cat(o), fp), msg: "" }; } catch (x) { return { out: null, msg: String((x as Error).message) }; } };
	const ok = load({ entries: { "ilo4-2.99": good } });
	check("firmware catalogue: a good file loads through the loader", !!ok.out && !!ok.out["ilo4-2.99"], ok.msg);
	const two = load({ entries: { "ilo4-2.99": good, "bad-1": { ...good, method: "scp" }, "bad-2": { ...good, signer: "F".repeat(40) } } });
	check("firmware catalogue: invalid entries fail the whole load, every one named, the good one not", /bad-1/.test(two.msg) && /bad-2/.test(two.msg) && !/ilo4-2\.99:/.test(two.msg), two.msg.slice(0, 200));
	check("firmware catalogue: a file without an entries object is refused", load({ nope: 1 }).out === null && load([]).out === null);
	let msg = ""; try { loadFirmwareCatalogue(cat({ entries: {} }), join(tmpDir, "missing.txt")); } catch (x) { msg = String((x as Error).message); }
	check("firmware catalogue: a missing fingerprints file fails closed", msg.length > 0, msg);
	check("firmware catalogue: an empty catalogue loads", Object.keys(loadFirmwareCatalogue(cat({ entries: {} }), fp)).length === 0);
	let shipped = "", n = -1; try { n = Object.keys(loadFirmwareCatalogue()).length; } catch (x) { shipped = String((x as Error).message); }
	check("firmware catalogue: the shipped catalogue and key list load", n >= 0, shipped);
}
