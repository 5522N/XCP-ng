// world-replay.ts: answering replayed read-tool calls from a recorded world snapshot (RSI R0, spec section 2, Rulings A and B).
//
// A world snapshot (agent/src/world.ts) holds the RAW bodies of a fixed list of broker GET verbs, read at the start of an
// incident investigation or an explanation run. The replay does not answer from tool text: it builds the REAL read tools
// (createSkills, sandbox_list) with a getter that serves these bodies instead of the broker, so a world answer is exactly the
// text the live tool would have produced from that body: the same owner filtering, compaction, notes and scrubbing.
//
// The getter's contract is brokerGet's: the body, or a throw carrying the broker's error text and `status`. On top of it:
//   - a verb the snapshot does not hold throws NotInWorld, which the replay reads as "try the next source" (as-of readers,
//     then the fixed NO_RECORDING text); it never reaches the model;
//   - `log?entries=N` (N 1..50, as the tool allows) is served by slicing the stored `log?entries=50` (entries are oldest
//     first, so the N newest are the last N);
//   - `vms/<name>` (and its /stats) for a VM the snapshot's own VM list does not hold throws the broker's not-found error,
//     word for word (broker.ts vmByName), with HTTP status 404 (`/inventory`: that route's own shorter 404); a VM that IS in
//     the list but whose detail was dropped by the
//     size cap (snap.dropped) is NotInWorld, never "no such VM";
//   - a verb recorded as failed ({ ok: false }) is thrown again with its recorded text and status, as the live tool saw it.
//
// Nothing here reads the network or the broker. Snapshots are site data: read from the Mac's eval folder only.
import fs from "node:fs";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { WORLD_ALERTS_MAX, WORLD_VERSION, type WorldAlert, type WorldSnapshot } from "../src/world.ts";
import type { BrokerConfig, BrokerGetter } from "../src/skills.ts";
// The restore-copy test is the broker's own (vmtags.ts imports nothing), so the not-found list leaves out what the broker does.
import { isRestoreCopy } from "../../broker/vmtags.ts";
import type { Case } from "./cases.ts";
import { WORLD_ID_RE } from "./cases.ts";

/** Thrown by a getter for a verb its source does not hold: the replay goes on to the next source. Never shown to the model. */
export class NotInWorld extends Error {
	constructor(verb: string) { super(`not in the world snapshot: ${verb.slice(0, 80)}`); }
}

/** One line for stderr: control characters replaced (file names and parse errors can carry anything). */
const say = (m: string) => process.stderr.write(m.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, " ") + "\n");

/**
 * Read one snapshot file (gzip JSON, as saveWorld writes it). Returns null, with ONE warning line on stderr, when the file
 * cannot be read, does not unzip or parse, or is not a version-1 snapshot (verbs an object of results, dropped a list).
 * A file that does not exist is null without a warning: most older cases simply have none (the caller counts them).
 */
export function loadWorld(file: string): WorldSnapshot | null {
	if (!fs.existsSync(file)) return null;
	try {
		const v: any = JSON.parse(gunzipSync(fs.readFileSync(file)).toString("utf8"));
		const ok = v && v.version === WORLD_VERSION && typeof v.at === "string" && Number.isFinite(Date.parse(v.at))
			&& v.verbs && typeof v.verbs === "object" && !Array.isArray(v.verbs) && Array.isArray(v.dropped)
			&& Object.values(v.verbs).every((r: any) => r && typeof r === "object" && (r.ok === true || (r.ok === false && typeof r.error === "string")));
		if (!ok) throw new Error("not a version-1 world snapshot");
		// RSI R1 E6: `alerts` is optional (snapshots written before R1 have none). A malformed list is dropped, never a reason to
		// treat the whole snapshot as unreadable (the case would silently fall back to tape).
		if (v.alerts !== undefined && worldAlertsOf(v) === undefined) delete v.alerts;
		return v as WorldSnapshot;
	} catch (e: any) {
		say(`eval: world snapshot ${path.basename(file)} is unreadable (${String(e?.message ?? e).slice(0, 120)}); the case replays as tape only`);
		return null;
	}
}

/** A case's snapshot and its class (spec section 2): "world" when the case names a world id and that file loads AND belongs
 *  to it (its `submission` is the case's world id and, when the case knows its conversation, its `conversation` is that
 *  one: submission ids restart if the agent's store is ever rebuilt, and a stranger's snapshot must never be served),
 *  else "tape" (no id, a missing file, a corrupt one, or one of another run: one warning line names it). */
export function loadCaseWorld(c: Case, dir: string): { world: WorldSnapshot | null; cls: "world" | "tape" } {
	if (typeof c.world !== "string" || !WORLD_ID_RE.test(c.world)) return { world: null, cls: "tape" };
	const world = loadWorld(path.join(dir, `${c.world}.json.gz`));
	if (world && (String(world.submission) !== c.world || (c.meta?.conversation !== undefined && world.conversation !== c.meta.conversation))) {
		say(`eval: world snapshot ${c.world}.json.gz belongs to another run (submission or conversation differs); case ${c.id} replays as tape only`);
		return { world: null, cls: "tape" };
	}
	return { world, cls: world ? "world" : "tape" };
}

/** The snapshot's recorded alerts (RSI R1 E6, world.ts WorldAlert), or undefined when it has none or the list is malformed
 *  (not an array, more than WORLD_ALERTS_MAX items, an item without string duty and text, a `scope`, `vm` or `fp` that is not
 *  a string). */
export function worldAlertsOf(snap: { alerts?: unknown } | null): WorldAlert[] | undefined {
	const a = snap?.alerts;
	if (!Array.isArray(a) || a.length > WORLD_ALERTS_MAX) return undefined;
	const ok = a.every((x: any) => x && typeof x === "object" && typeof x.duty === "string" && typeof x.text === "string"
		&& (x.scope === undefined || typeof x.scope === "string") && (x.vm === undefined || typeof x.vm === "string") && (x.fp === undefined || typeof x.fp === "string"));
	return ok ? (a as WorldAlert[]) : undefined;
}

/** The VM records of the snapshot's `vms` body, or null when it has none (failed, dropped or odd). */
function vmRecords(snap: WorldSnapshot): any[] | null {
	const r = snap.verbs["vms"];
	return r && r.ok && Array.isArray(r.body) ? r.body : null;
}

/** uuid -> name from the snapshot's VM list (for the metrics as-of reader's labels, as the broker labels vm.* series from its
 *  own VM list). Empty when the snapshot has no list. */
export function worldVmNames(snap: WorldSnapshot | null): Map<string, string> {
	const out = new Map<string, string>();
	for (const v of (snap && vmRecords(snap)) ?? []) if (v && typeof v.uuid === "string" && typeof v.name === "string") out.set(v.uuid.toLowerCase(), v.name);
	return out;
}

/** The broker's 404 for an unknown VM name, as brokerGet throws it: broker.ts vmByName's text (known VMs = the list without
 *  sandboxes and restore-test copies), behind brokerGet's "broker: " prefix. Keep in step with broker.ts vmByName. */
export function vmNotFound(name: string, vms: readonly any[]): Error & { status: number } {
	const known = vms.filter((v) => !(v?.tags ?? []).includes("sandbox") && !isRestoreCopy(v?.tags)).map((v) => v?.name).join(", ");
	return Object.assign(new Error(`broker: no VM called ${name}; known VMs (sandboxes not listed: sandbox_list shows yours): ${known}`), { status: 404 });
}

const LOG_VERB = /^log\?entries=(\d{1,3})$/;
const VM_VERB = /^vms\/([^/]+)(\/stats|\/inventory)?$/;

/**
 * A getter (createSkills' / sandbox_list's `get`) that serves the snapshot. See the header for its rules. Bodies are handed
 * out as deep copies, so a tool can never change the snapshot another call reads. Pure apart from that copy.
 */
export function worldGetter(snap: WorldSnapshot): BrokerGetter {
	const serve = (verb: string): unknown => {
		const r = snap.verbs[verb];
		if (!r) throw new NotInWorld(verb);
		if (!r.ok) throw Object.assign(new Error(r.error), r.status !== undefined ? { status: r.status } : {});
		return structuredClone(r.body);
	};
	return async (_cfg: BrokerConfig, verb: string) => {
		if (Object.hasOwn(snap.verbs, verb)) return serve(verb);
		// log_recent: the N newest of the stored 50 (the tool never asks for more than 50).
		const lm = LOG_VERB.exec(verb);
		if (lm && Object.hasOwn(snap.verbs, "log?entries=50")) {
			const n = Number(lm[1]);
			if (n >= 1 && n <= 50) {
				const body: any = serve("log?entries=50");
				return body && Array.isArray(body.entries) ? { ...body, entries: body.entries.slice(-n) } : body;
			}
		}
		// vms/<name> or vms/<name>/stats for a name the recorded VM list does not hold: the broker's own 404. A name that IS in
		// the list (its verb dropped by the size cap, or a stats read the capture skipped) is simply not in the world.
		const vm = VM_VERB.exec(verb);
		const list = vmRecords(snap);
		if (vm && list) {
			let name: string;
			try { name = decodeURIComponent(vm[1]); } catch { throw new NotInWorld(verb); }
			// The inventory route answers its own shorter 404 (broker.ts, /v1/vms/<name>/inventory).
			if (!list.some((v) => v?.name === name)) throw vm[2] === "/inventory" ? Object.assign(new Error(`broker: no VM called ${name}`), { status: 404 }) : vmNotFound(name, list);
		}
		throw new NotInWorld(verb);
	};
}
