// firmwarecatalogue.ts: the firmware packages the agent may propose to apply (phase 13).
//
// The catalogue is projects/xcpng-migration/firmware-catalogue.json (tracked, reviewed, no site values), shaped
// {"entries":{<key>:{...}}} and shipped EMPTY until an entry is reviewed. This module is the broker's one reader of it:
// it validates every entry, so a plan can only name an entry the later scripts will accept; the model never supplies a
// file name, a hash or a key (it picks a catalogue KEY; everything else comes from the file). The scripts read the
// file again at run time and check each value once more (two layers), as for the ISO catalogue (isocatalogue.ts).
//
// What makes an entry valid (and what each rule protects):
//   - key: lower-case letters, digits, dots, dashes (a file lookup and a plan field);
//   - component: ilo4, h240 or system-rom only. Anything NIC-related is refused outright (the word "nic" in the
//     component, file name or description, case-insensitive; NIC firmware is out of scope and risky on this host).
//     This is a plain substring test, so words such as "mechanic" are refused too: reword the description;
//   - method and reboot are a fixed pair: ilo-uri with none (the iLO flashes itself), dom0-rpm with host (a package
//     installed in dom0 needs a host reboot). ilo4 can only use ilo-uri;
//   - package.sha256 (64 lower-case hex), size (a positive whole number), file (firmware-*.rpm, a plain name) and folder
//     (owner-supplied, or fwpp-gen9/<version>): no path ever comes from the model;
//   - signer: a 40-hex GPG fingerprint that must be listed in firmware-keys/fingerprints.txt (compared
//     case-insensitively), and signature_checked: the ISO date when Claude Code ran `rpm -K` on the package;
//   - image (the file inside the RPM the iLO is told to flash): required for ilo-uri, refused for dom0-rpm.
// Fail closed: one invalid entry, or an unreadable fingerprints file, stops every firmware plan until it is fixed.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
// firmware.ts imports only a TYPE from this module, so this runtime import makes no cycle.
import { fwVersionParts } from "./firmware.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
export const FW_CATALOGUE_FILE = join(HERE, "../../xcpng-migration/firmware-catalogue.json");
export const FW_FINGERPRINTS_FILE = join(HERE, "../../xcpng-migration/firmware-keys/fingerprints.txt");

export type FwEntry = {
	component: "ilo4" | "h240" | "system-rom";
	match: { redfish_id?: string; pci_id?: string; ssacli?: true };
	version: string;
	package: { file: string; folder: string; sha256: string; size: number };
	signer: string; signature_checked: string;
	method: "ilo-uri" | "dom0-rpm"; reboot: "none" | "host";
	image?: string; description: string;
};

export const FW_KEY_RE = /^[a-z0-9][a-z0-9.-]{1,40}$/;
const COMPONENTS = new Set(["ilo4", "h240", "system-rom"]);
const PAIRS: Record<string, string> = { "ilo-uri": "none", "dom0-rpm": "host" };
const SHA_RE = /^[0-9a-f]{64}$/;
const FPR_RE = /^[0-9A-Fa-f]{40}$/;
const FILE_RE = /^firmware-[a-z0-9._-]+\.rpm$/;
const FOLDER_RE = /^(owner-supplied|fwpp-gen9\/[a-z0-9.]+)$/;
const IMAGE_RE = /^[A-Za-z0-9._-]+\.bin$/;
const VERSION_RE = /^[A-Za-z0-9][A-Za-z0-9._ -]{0,29}$/;
const REDFISH_RE = /^[A-Za-z0-9._-]{1,40}$/;
const PCI_RE = /^[0-9a-f]{4}:[0-9a-f]{4}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function isRealDate(s: string): boolean {
	if (!DATE_RE.test(s)) return false;
	const d = new Date(`${s}T00:00:00Z`);
	return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(s);
}

/** The problems with one entry (empty when it is valid). `known` = lower-case fingerprints from fingerprints.txt; when
 * omitted the signer is only checked for shape (the loader always passes it). */
export function fwEntryProblems(key: string, e: any, known?: ReadonlySet<string>): string[] {
	const p: string[] = [];
	if (!FW_KEY_RE.test(key)) p.push("key: lower-case letters, digits, dots or dashes");
	if (typeof e !== "object" || e === null || Array.isArray(e)) return [...p, "not an object"];
	if (typeof e.component !== "string" || !COMPONENTS.has(e.component)) p.push(`component: one of ${[...COMPONENTS].join(", ")}`);
	if (typeof e.description !== "string" || !e.description || e.description.length > 200 || /[\u0000-\u001f]/.test(e.description)) p.push("description: 1-200 printable characters");
	if (typeof e.version !== "string" || !VERSION_RE.test(e.version)) p.push("version: plain text, up to 30 characters");
	// The check compares versions with fwVersionParts: one it cannot read would make every plan for this entry refuse
	// "cannot be compared", so it is refused here, when the entry is added (final review, minor 5).
	else if (typeof e.component === "string" && COMPONENTS.has(e.component) && fwVersionParts(e.version, e.component) === null)
		p.push(`version: not a version the firmware check can compare for ${e.component}`);
	const m = e.match;
	if (typeof m !== "object" || m === null || Array.isArray(m)) p.push("match: an object");
	else {
		if (m.redfish_id !== undefined && (typeof m.redfish_id !== "string" || !REDFISH_RE.test(m.redfish_id))) p.push("match.redfish_id: plain text");
		if (m.pci_id !== undefined && (typeof m.pci_id !== "string" || !PCI_RE.test(m.pci_id))) p.push("match.pci_id: vvvv:dddd lower-case hex");
		if (m.ssacli !== undefined && m.ssacli !== true) p.push("match.ssacli: true");
		if (m.redfish_id === undefined && m.pci_id === undefined && m.ssacli === undefined) p.push("match: needs redfish_id, pci_id or ssacli");
	}
	const k = e.package;
	if (typeof k !== "object" || k === null) p.push("package: an object");
	else {
		if (typeof k.file !== "string" || !FILE_RE.test(k.file)) p.push("package.file: a plain firmware-*.rpm name");
		if (typeof k.folder !== "string" || !FOLDER_RE.test(k.folder)) p.push("package.folder: owner-supplied or fwpp-gen9/<version>");
		if (typeof k.sha256 !== "string" || !SHA_RE.test(k.sha256)) p.push("package.sha256: 64 lower-case hex digits");
		if (!Number.isInteger(k.size) || k.size <= 0) p.push("package.size: a positive whole number of bytes");
	}
	if (typeof e.signer !== "string" || !FPR_RE.test(e.signer)) p.push("signer: a 40-hex GPG fingerprint");
	else if (known && !known.has(e.signer.toLowerCase())) p.push("signer: not listed in firmware-keys/fingerprints.txt");
	if (typeof e.signature_checked !== "string" || !isRealDate(e.signature_checked)) p.push("signature_checked: an ISO date (when rpm -K was run)");
	if (typeof e.method !== "string" || !(e.method in PAIRS)) p.push("method: ilo-uri or dom0-rpm");
	else if (e.reboot !== PAIRS[e.method]) p.push(`reboot: ${e.method} goes with ${PAIRS[e.method]}`);
	if (e.reboot !== "none" && e.reboot !== "host") p.push("reboot: none or host");
	if (e.component === "ilo4" && e.method !== "ilo-uri") p.push("method: ilo4 can only use ilo-uri");
	if (e.method === "ilo-uri") {
		if (typeof e.image !== "string" || !IMAGE_RE.test(e.image)) p.push("image: a plain .bin name (the file inside the RPM to flash)");
	} else if (e.image !== undefined) p.push("image: only for ilo-uri");
	// NIC firmware is out of scope: refuse the word anywhere a human or a script would read it.
	if ([e.component, e.package?.file, e.description].some((s) => typeof s === "string" && /nic/i.test(s))) p.push("nic: NIC firmware is not handled here");
	return p;
}

/** The fingerprints in a key list: lines starting # are comments; every other non-blank line must be 40 hex. */
function loadFingerprints(file: string): Set<string> {
	const out = new Set<string>(), bad: string[] = [];
	readFileSync(file, "utf8").split(/\r?\n/).forEach((raw, i) => {
		const l = raw.trim();
		if (!l || l.startsWith("#")) return;
		if (FPR_RE.test(l)) out.add(l.toLowerCase()); else bad.push(`line ${i + 1}`);
	});
	if (bad.length) throw new Error(`invalid firmware key list (${bad.join(", ")}): one 40-hex fingerprint per line`);
	return out;
}

/** Read and validate the catalogue. `file` defaults to the tracked file (no environment override: a variable leaking into
 * the broker must not resolve plans from another file; the self-test passes its fixtures as arguments, and
 * firmware-apply.sh honours FW_CATALOGUE in dry runs only). Throws, naming every problem, when any entry is invalid or a
 * file cannot be read (fail closed). */
export function loadFirmwareCatalogue(file: string = FW_CATALOGUE_FILE,
	fingerprintsFile: string = FW_FINGERPRINTS_FILE): Record<string, FwEntry> {
	const raw = JSON.parse(readFileSync(file, "utf8"));
	if (typeof raw !== "object" || raw === null || Array.isArray(raw) || typeof raw.entries !== "object" || raw.entries === null || Array.isArray(raw.entries))
		throw new Error('the firmware catalogue must be a JSON object {"entries":{…}}');
	const known = loadFingerprints(fingerprintsFile);
	const out: Record<string, FwEntry> = {}, bad: string[] = [];
	for (const [k, v] of Object.entries(raw.entries)) {
		const p = fwEntryProblems(k, v, known);
		if (p.length) bad.push(`${k}: ${p.join("; ")}`); else out[k] = v as FwEntry;
	}
	if (bad.length) throw new Error(`invalid firmware catalogue entries: ${bad.join(" | ")}`);
	return out;
}
