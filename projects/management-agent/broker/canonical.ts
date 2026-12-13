// canonical.ts: canonical JSON and the plan content digest (W0.3), in a module of their own (roadmap 3.2, Task 2).
//
// plans.ts and audit.ts both need them, and the agent's CLI imports audit.ts to verify the audit chain on the Mac. plans.ts
// pulls in a large import graph (hardware, BIOS, restores…), so the two pure functions live here with no imports beyond
// node:crypto; plans.ts re-exports them, so every existing caller keeps working unchanged.
import { createHash } from "node:crypto";

/** W0.3: canonical JSON of a value as the plan FILE holds it: first a JSON round trip (undefined object fields dropped,
 *  undefined in a list becomes null, exactly as save() and load() do, so a digest taken in memory at a policy approval
 *  equals one taken from the file at execute), then keys sorted at every depth (code-unit order), lists kept in order,
 *  no whitespace. The audit chain hashes its records with the same function. */
export function canonicalJson(v: unknown): string {
	const canon = (x: unknown): string => {
		if (x === null || typeof x !== "object") return JSON.stringify(x);
		if (Array.isArray(x)) return `[${x.map(canon).join(",")}]`;
		const o = x as Record<string, unknown>;
		return `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${canon(o[k])}`).join(",")}}`;
	};
	const text = JSON.stringify(v);
	return text === undefined ? "null" : canon(JSON.parse(text));
}

/** W0.3: what the owner's approval is bound to: SHA-256 (hex) of the canonical JSON of the plan's id, verb, resolved
 *  arguments and summary (the card's text). Status, decision, key, args, job and the other bookkeeping fields are
 *  outside it: they change during a plan's life without changing what it does (execute() acts on `resolved` only).
 *  Structurally typed so that audit.ts can recompute it from an audit record (plan id, verb, resolved, summary). */
export function planDigest(p: { id: string; verb: string; resolved: unknown; summary: string }): string {
	return createHash("sha256").update(canonicalJson({ id: p.id, verb: p.verb, resolved: p.resolved, summary: p.summary })).digest("hex");
}
