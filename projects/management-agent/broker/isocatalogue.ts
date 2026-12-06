// isocatalogue.ts: the installer ISOs a VM may be built from (vm_build_iso; scripts/iso-vm.sh does the build).
//
// The catalogue is projects/xcpng-migration/iso-catalogue.json (tracked, reviewed, no site values). This module is the
// broker's one reader of it: it validates every entry, so a plan can only name an entry that iso-vm.sh will accept, and
// the model never supplies a URL, a hash or a key (it picks a catalogue KEY; everything else comes from the file).
// iso-vm.sh and iso-image.sh read the same file again at build time and check every value once more (two layers).
//
// What makes an entry valid (and what each rule protects):
//   - key: lower-case letters, digits, dots, dashes (it becomes an XO tag iso:<key> and a file lookup);
//   - url / signature.url / signature.key_url: https only, plain URL characters;
//   - file: a plain *.iso name (it becomes a path in the "Local ISOs" SR);
//   - sha256 (64 hex) and signature.fingerprint (40 upper-case hex): the two pins iso-image.sh verifies;
//   - recipe: one iso-vm.sh knows (RECIPES). An ISO without one cannot be built unattended, so it is refused here;
//   - firmware uefi, secure_boot a boolean, template and os_tag plain text, min sizes within the per-VM caps.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
export const ISO_CATALOGUE_FILE = join(HERE, "../../xcpng-migration/iso-catalogue.json");
/** The unattended-install methods scripts/iso-vm.sh implements. Add one here only together with the script. */
export const RECIPES = new Set(["omarchy"]);

export type IsoEntry = {
	description: string; url: string; file: string; size: number; sha256: string;
	signature: { url: string; key_url: string; fingerprint: string };
	firmware: "uefi"; secure_boot: boolean; template: string; os_tag: string; recipe: string;
	min: { vcpus: number; memory_gib: number; disk_gib: number };
};

export const ISO_KEY_RE = /^[a-z0-9][a-z0-9.-]{1,40}$/;
const URL_RE = /^https:\/\/[a-z0-9.-]+\/[A-Za-z0-9._~%/+-]+$/;
const FILE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*\.iso$/;
const SHA_RE = /^[0-9a-f]{64}$/;
const FPR_RE = /^[0-9A-F]{40}$/;
const TEXT_RE = /^[A-Za-z0-9 ._()-]{1,60}$/;
const OSTAG_RE = /^os:[a-z0-9-]{1,30}$/;

/** The problems with one entry (empty when it is valid). `caps` are the per-VM limits (plans.ts LIMITS). */
export function entryProblems(key: string, e: any, caps: { vcpus: readonly number[]; memory_gib: readonly number[]; disk_gib: readonly number[] }): string[] {
	const p: string[] = [];
	if (!ISO_KEY_RE.test(key)) p.push("key: lower-case letters, digits, dots or dashes");
	if (typeof e !== "object" || e === null) return [...p, "not an object"];
	if (typeof e.description !== "string" || !e.description || e.description.length > 200 || /[\u0000-\u001f]/.test(e.description)) p.push("description: 1-200 printable characters");
	for (const [k, v] of [["url", e.url], ["signature.url", e.signature?.url], ["signature.key_url", e.signature?.key_url]] as const)
		if (typeof v !== "string" || !URL_RE.test(v)) p.push(`${k}: an https URL`);
	if (typeof e.file !== "string" || !FILE_RE.test(e.file)) p.push("file: a plain .iso file name");
	if (!Number.isInteger(e.size) || e.size <= 0) p.push("size: a positive whole number of bytes");
	if (typeof e.sha256 !== "string" || !SHA_RE.test(e.sha256)) p.push("sha256: 64 lower-case hex digits");
	if (typeof e.signature?.fingerprint !== "string" || !FPR_RE.test(e.signature.fingerprint)) p.push("signature.fingerprint: 40 upper-case hex digits");
	if (e.firmware !== "uefi") p.push("firmware: uefi (the only one iso-vm.sh builds)");
	if (typeof e.secure_boot !== "boolean") p.push("secure_boot: true or false");
	if (typeof e.template !== "string" || !TEXT_RE.test(e.template)) p.push("template: an XCP-ng template name");
	if (typeof e.os_tag !== "string" || !OSTAG_RE.test(e.os_tag)) p.push("os_tag: os:<name>");
	if (typeof e.recipe !== "string" || !RECIPES.has(e.recipe)) p.push(`recipe: one of ${[...RECIPES].join(", ")} (an ISO without an unattended recipe cannot be built)`);
	for (const k of ["vcpus", "memory_gib", "disk_gib"] as const) {
		const v = e.min?.[k];
		if (!Number.isInteger(v) || v < caps[k][0] || v > caps[k][1]) p.push(`min.${k}: a whole number from ${caps[k][0]} to ${caps[k][1]}`);
	}
	return p;
}

/** Read and validate the catalogue. Throws, naming every problem, when any entry is invalid (fail closed: one bad entry
 * stops all ISO builds until the file is fixed, rather than letting a half-checked entry through). */
export function loadIsoCatalogue(caps: { vcpus: readonly number[]; memory_gib: readonly number[]; disk_gib: readonly number[] },
	file = ISO_CATALOGUE_FILE): Record<string, IsoEntry> {
	const raw = JSON.parse(readFileSync(file, "utf8"));
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error("the ISO catalogue is not a JSON object");
	const out: Record<string, IsoEntry> = {}, bad: string[] = [];
	for (const [k, v] of Object.entries(raw)) {
		if (k.startsWith("_")) continue; // comments
		const p = entryProblems(k, v, caps);
		if (p.length) bad.push(`${k}: ${p.join("; ")}`); else out[k] = v as IsoEntry;
	}
	if (bad.length) throw new Error(`invalid ISO catalogue entries: ${bad.join(" | ")}`);
	return out;
}
