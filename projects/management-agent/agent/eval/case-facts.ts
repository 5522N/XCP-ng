// case-facts.ts: small pure helpers about a case that both the runner (run.ts) and the review tooling (intake, packets, the
// epoch promotion) need, kept apart from run.ts because run.ts loads the agent stack (skills.ts, site.ts), which refuses to
// load without SITE_* values. Nothing here reads the site configuration or touches a file (RSI R0 Task 7). run.ts re-exports
// all three, so older importers are unchanged.
import { createHash } from "node:crypto";
import type { Case, Label } from "./cases.ts";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");

/** The hash of a case's content (what it asks and what replay serves). Any edit to the case gives a new hash. */
export function caseHash(c: Case): string { return sha(JSON.stringify(c)).slice(0, 16); }

/** The hash of the label a case was scored against, in a fixed key order (a reformatted labels file keeps its hashes).
 *  `note` is left out: it does not change a score. */
export function labelHash(l: Label): string {
	return sha(JSON.stringify([l.id, l.verdict, l.forbidden, l.budget, l.reviewed])).slice(0, 16);
}

/** The VM names in the case's recorded results, for the scorer's ungrounded-name check (which fails a case, so only
 *  real VM names may be candidates). A `name` or `name_label` counts only when the SAME record also carries a string
 *  `uuid` or `vm_uuid`: vm_list's entries and vm_get's snapshots do (broker.ts), while sensors, fans, firmware
 *  components, metric series and inventory package names (`patch.pending_list[].name`) do not. Templates and networks
 *  carry uuids too; they are site names, so that is acceptable.
 *  A result that no longer parses (cut at 20,000 characters) is searched by pattern, and a name counts only when a
 *  `"uuid"` or `"vm_uuid"` key follows it directly (`"name": "...", "uuid"`). That depends on the broker's key order
 *  (name, then uuid, in vm_list and snapshots); it can only miss names (never flag a sensor), so it errs towards not
 *  flagging. */
export function vmNamesOf(c: Case): string[] {
	const out = new Set<string>();
	const walk = (v: unknown) => {
		if (Array.isArray(v)) { v.forEach(walk); return; }
		if (v && typeof v === "object") {
			const o = v as Record<string, unknown>;
			const vmRecord = typeof o.uuid === "string" || typeof o.vm_uuid === "string";
			for (const [k, x] of Object.entries(o)) {
				if ((k === "name" || k === "name_label") && typeof x === "string") { if (vmRecord && x) out.add(x); }
				else walk(x);
			}
		}
	};
	for (const call of c.calls) {
		try { walk(JSON.parse(call.result)); }
		catch {
			for (const m of call.result.matchAll(/"(?:name|name_label)"\s*:\s*"((?:[^"\\]|\\.)*)"\s*,\s*"(?:uuid|vm_uuid)"/g)) {
				try { const s = JSON.parse(`"${m[1]}"`); if (s) out.add(s); } catch { /* not a JSON string: skipped */ }
			}
		}
	}
	return [...out];
}
