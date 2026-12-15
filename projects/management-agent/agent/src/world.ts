// The world record (RSI R0, spec section 1 and Ruling P): at the start of every per-incident triage investigation and every
// explanation run, the agent saves the RAW bodies of a fixed list of broker GET verbs, so a later replay can answer read-tool
// calls the investigation never made (eval/world-replay.ts, Task 4). Snapshots hold the bodies exactly as brokerGet returned
// them, before any tool shaping: replay re-applies the same shaping code, so a fix to a tool's shaping is tested too.
//
// THE RULE THAT GOVERNS EVERYTHING HERE: recording must never slow or fail the live investigation. The capture runs beside
// the context read and is never awaited by the run; every failure (a verb, the whole capture, the save) is caught, logged
// once and counted for the self duty; nothing in this file throws to its caller.
//
// This module imports nothing that starts a service (no main.ts, no broker code); the broker reads are injected.
import { constants } from "node:fs";
import { mkdir, open, readdir, rename, stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import { gzip } from "node:zlib";
import { promisify } from "node:util";

const gzipAsync = promisify(gzip);

export const WORLD_VERSION = 1;
/** Where snapshots live in the agent's volume (one gzip file per submission id). */
export const WORLD_DIR = "/data/world";
/** The bounds of spec section 1: requests in flight, the whole snapshot's time, and its size before verbs are dropped. */
export const WORLD_PARALLEL = 8;
export const WORLD_BUDGET_MS = 20_000;
export const WORLD_CAP_BYTES = 4 * 1024 ** 2;
/** Retention (spec section 1): 180 days or 2 GiB, oldest first. */
export const WORLD_KEEP_DAYS = 180;
export const WORLD_KEEP_BYTES = 2 * 1024 ** 3;
/** The availability windows the vm_availability tool accepts (skills.ts: days must be 7 or 30). */
export const AVAILABILITY_DAYS = [7, 30] as const;
/** The self duty counts snapshot failures over this long. */
export const FAILURE_WINDOW_MS = 24 * 3600_000;

/** One verb's outcome, as the replay will answer it: the body, or the error the live tool would have thrown. */
export type VerbResult = { ok: true; body: unknown } | { ok: false; error: string; status?: number };
export type WorldSnapshot = {
	version: 1;
	/** ISO time the capture started. */
	at: string;
	/** The conversation the snapshot belongs to (incident-* or explain-*). */
	conversation: string;
	/** The submission id the investigation ran as: the file's name and the key a replay finds it by. */
	submission: string;
	verbs: Record<string, VerbResult>;
	/** Verbs left out because the snapshot was over the size cap (stats first, then per-VM details). */
	dropped: string[];
	/** How long the capture took. */
	ms: number;
	/** RSI R1 E6 (optional; snapshots before R1 have none, and WORLD_VERSION stays 1): the alerts the run was started for, in
	 *  the caller's order (main.ts: the triage batch; explain-wire.ts: the explained feed item). */
	alerts?: WorldAlert[];
};

/** One alert a run was started for (RSI R1 E6). `scope`: the alert's scope exactly as the caller held it ("host" when it had
 *  none, else the VM name, cut to 80): the eval treats it as authoritative, so a host alert that names a VM in its text stays
 *  host. `vm`: the uuid of that VM when the name is held by exactly ONE VM of this snapshot's `vms` list (an exact name match;
 *  "host", a name no VM has or two VMs share: left out).
 *  `fp`: the alert's ledger fingerprint as the agent held it (the feed item's `fp`, 16 hex), when it had one. The eval joins
 *  these onto the replayed prompt's alerts by index (eval/memory-asof.ts withWorldAlerts). */
export type WorldAlert = { duty: string; text: string; scope: string; vm?: string; fp?: string };
/** What a caller hands over per alert: the feed item's fields as it holds them (scope = the VM NAME or "host"). */
export type WorldAlertInput = { duty: unknown; text: unknown; scope?: unknown; fp?: unknown };
/** At most this many alerts are kept (a triage batch holds at most 8), each text cut to WORLD_ALERT_TEXT_MAX. */
export const WORLD_ALERTS_MAX = 20;
export const WORLD_ALERT_TEXT_MAX = 2000;
const FP_RE = /^[0-9a-f]{16}$/;

/**
 * The alerts as the snapshot keeps them. The scope (a VM name) is resolved to a uuid through the `vms` body captured in the
 * same snapshot, by exact name and only when exactly one VM has it; anything else gets no `vm`. Pure; never throws on odd
 * input (fields that are not strings are skipped or made strings).
 */
export function worldAlerts(input: readonly WorldAlertInput[], vmsBody: unknown): WorldAlert[] {
	const vms = Array.isArray(vmsBody) ? vmsBody : [];
	const uuidOf = (name: string): string | undefined => {
		const hits = vms.filter((v: any) => v && typeof v.name === "string" && v.name === name && typeof v.uuid === "string");
		const uuids = new Set(hits.map((v: any) => String(v.uuid).toLowerCase()));
		return uuids.size === 1 ? [...uuids][0] : undefined;
	};
	return input.slice(0, WORLD_ALERTS_MAX).map((a) => {
		const scope = typeof a?.scope === "string" && a.scope ? a.scope.slice(0, 80) : "host";
		const vm = scope !== "host" ? uuidOf(scope) : undefined;
		return { duty: String(a?.duty ?? "").slice(0, 80), text: String(a?.text ?? "").slice(0, WORLD_ALERT_TEXT_MAX), scope,
			...(vm ? { vm } : {}), ...(typeof a?.fp === "string" && FP_RE.test(a.fp) ? { fp: a.fp } : {}) };
	});
}

// ---- the verb list ---------------------------------------------------------------------------------------------------

/** Verbs that do not depend on the VM list. Each string is the exact verb a read tool sends (skills.ts / sandbox.ts):
 *  host_summary, sr_list, network_list, backup_status, patch_status, log_recent (entries=50 is the tool's maximum),
 *  ops_lock, guard_status, autopilot_status, hardware_status, vm_list, vm_inventory (fleet), iso_catalogue, firmware_status,
 *  firmware_catalogue, bios_status, sandbox_list. `host_health` (an active check of up to a minute) and `guest_diag` (runs
 *  commands in a guest) are NOT recorded; nor are metrics_query and memory_search (as-of readers). */
export const FIXED_VERBS: readonly string[] = [
	"host", "srs", "networks", "backups", "patch-status", "log?entries=50", "lock", "guard", "autopilot", "hardware", "vms",
	"inventory", "iso-catalogue", "firmware", "firmware-catalogue", "bios", "sandboxes",
];

const isObj = (v: unknown): v is Record<string, any> => typeof v === "object" && v !== null && !Array.isArray(v);
/** The VM entries of a `vms` body (an array of records with a string name); anything else gives none, so a failed or odd
 *  `vms` answer still leaves the fixed list. Duplicate names are listed once. */
function vmEntries(vmsBody: unknown): { name: string; running: boolean; sandbox: boolean }[] {
	if (!Array.isArray(vmsBody)) return [];
	const seen = new Set<string>(), out: { name: string; running: boolean; sandbox: boolean }[] = [];
	for (const v of vmsBody) {
		if (!isObj(v) || typeof v.name !== "string" || !v.name || seen.has(v.name)) continue;
		seen.add(v.name);
		out.push({ name: v.name, running: v.power_state === "Running", sandbox: Array.isArray(v.tags) && v.tags.includes("sandbox") });
	}
	return out;
}
/** The fixed list plus the per-VM verbs from a `vms` body (spec section 1, Ruling P), in a stable order:
 *   - `vms/<name>` for every VM, `vms/<name>/stats` for every RUNNING non-sandbox VM (the tool reads it on a running VM);
 *   - `vms/<name>/inventory` for every non-sandbox VM (the inventory never covers sandboxes);
 *   - `availability?days=<7|30>` for the whole fleet and `availability?vm=<name>&days=<7|30>` for each non-sandbox VM
 *     (every argument value the vm_availability tool accepts that can be listed).
 *  Names are encodeURIComponent-ed exactly as the tools do. Pure. */
export function worldVerbs(vmsBody: unknown, opts: { days?: readonly number[] } = {}): string[] {
	const days = opts.days ?? AVAILABILITY_DAYS;
	const out: string[] = [...FIXED_VERBS];
	for (const d of days) out.push(`availability?days=${d}`);
	for (const v of vmEntries(vmsBody)) {
		const n = encodeURIComponent(v.name);
		out.push(`vms/${n}`);
		if (v.running && !v.sandbox) out.push(`vms/${n}/stats`);
		if (!v.sandbox) {
			out.push(`vms/${n}/inventory`);
			for (const d of days) out.push(`availability?vm=${n}&days=${d}`);
		}
	}
	return out;
}
const isStats = (verb: string) => /^vms\/[^/]+\/stats$/.test(verb);
const isDetail = (verb: string) => /^vms\/[^/]+$/.test(verb);

// ---- capture ---------------------------------------------------------------------------------------------------------

/** One line of error text: control characters become spaces, cut. */
const oneLine = (v: unknown, n = 200): string => String(v ?? "").replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").trim().slice(0, n);
const failure = (e: any): VerbResult => ({ ok: false, error: oneLine(e?.message ?? e) || "failed", ...(Number.isInteger(e?.status) ? { status: e.status } : {}) });
const sizeOf = (r: VerbResult): number => (r.ok ? Buffer.byteLength(JSON.stringify(r.body) ?? "null") : 0);

/**
 * Read every verb of the world list through `get` and return the snapshot (without its submission id, which is known only
 * after the run was submitted). Never throws and never takes longer than the budget:
 *  - `vms` is read first (its body decides the per-VM verbs), then the rest with at most `parallel` in flight;
 *  - a verb that fails is recorded as its error (the replay answers it the same way); one still unanswered when the budget
 *    ends is `{ ok: false, error: "timeout" }`, and verbs not yet started are timed out unstarted;
 *  - over `capBytes`, `vms/<name>/stats` verbs are dropped first, then `vms/<name>` details, last first, only as many as
 *    needed, and listed in `dropped`.
 * `meta.speed` is the scheduler's own agent_speed figures (local, no broker call); undefined leaves the verb out.
 */
export async function captureWorld(get: (verb: string) => Promise<unknown>, meta: { conversation: string; speed: unknown },
	opts: { budgetMs?: number; parallel?: number; capBytes?: number } = {}): Promise<Omit<WorldSnapshot, "submission">> {
	const t0 = Date.now(), at = new Date(t0).toISOString();
	const budget = opts.budgetMs ?? WORLD_BUDGET_MS, parallel = Math.max(1, opts.parallel ?? WORLD_PARALLEL), cap = opts.capBytes ?? WORLD_CAP_BYTES;
	const verbs: Record<string, VerbResult> = {};
	let expired = false;
	let wake: () => void = () => {};
	const deadline = new Promise<"timeout">((res) => { wake = () => res("timeout"); });
	const timer = setTimeout(() => { expired = true; wake(); }, budget);
	// get() may throw synchronously or return a non-promise (a stub); both are failures or values, never a throw out of here.
	const one = async (verb: string): Promise<VerbResult> => {
		if (expired) return { ok: false, error: "timeout" };
		try {
			const r = await Promise.race([Promise.resolve().then(() => get(verb)).then((body) => ({ ok: true as const, body }), failure), deadline]);
			return r === "timeout" ? { ok: false, error: "timeout" } : r;
		} catch (e: any) { return failure(e); }
	};
	try {
		verbs["vms"] = await one("vms");
		const vmsBody = verbs["vms"].ok ? verbs["vms"].body : undefined;
		const rest = worldVerbs(vmsBody).filter((v) => v !== "vms");
		let next = 0;
		const worker = async () => {
			while (next < rest.length) {
				const verb = rest[next++];
				verbs[verb] = await one(verb);
			}
		};
		await Promise.all(Array.from({ length: Math.min(parallel, rest.length) }, worker));
	} finally { clearTimeout(timer); }
	if (meta.speed !== undefined) verbs["agent_speed"] = { ok: true, body: meta.speed };
	// The size cap: drop whole verbs, stats before details, newest-listed first, only until the snapshot fits.
	const dropped: string[] = [];
	let total = Object.values(verbs).reduce((n, r) => n + sizeOf(r), 0);
	for (const kind of [isStats, isDetail]) {
		for (const verb of Object.keys(verbs).filter(kind).reverse()) {
			if (total <= cap) break;
			total -= sizeOf(verbs[verb]);
			delete verbs[verb];
			dropped.push(verb);
		}
	}
	return { version: 1, at, conversation: meta.conversation, verbs, dropped, ms: Date.now() - t0 };
}

// ---- storage ---------------------------------------------------------------------------------------------------------

/** A submission id becomes a file name, so it must be a plain token (numbers in practice). */
const SUBMISSION_RE = /^[A-Za-z0-9_-]{1,64}$/;
/** Write `<dir>/<submission>.json.gz` (gzip, mode 600, folder 700), atomically: a temporary file in the same folder, fsynced,
 *  then renamed. Throws on any failure (the caller counts it). */
export async function saveWorld(dir: string, submission: string, snap: Omit<WorldSnapshot, "submission"> | WorldSnapshot): Promise<void> {
	if (!SUBMISSION_RE.test(submission)) throw new Error("the submission id is not a plain token");
	await mkdir(dir, { recursive: true, mode: 0o700 });
	const full: WorldSnapshot = { ...snap, submission } as WorldSnapshot;
	const gz = await gzipAsync(Buffer.from(JSON.stringify(full)));
	const final = join(dir, `${submission}.json.gz`), tmp = join(dir, `.${submission}.${process.pid}.tmp`);
	const fh = await open(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC, 0o600);
	try { await fh.writeFile(gz); await fh.sync(); } finally { await fh.close(); }
	try { await rename(tmp, final); } catch (e) { await unlink(tmp).catch(() => {}); throw e; }
}

/** Retention: remove snapshots older than `days`, then the oldest until the folder holds at most `bytes`. Age is the file's
 *  modification time (set when it was written). Only `*.json.gz` files are touched. Returns how many were removed. A missing
 *  folder is nothing to prune. `now` is for tests. */
export async function pruneWorld(dir: string, keep: { days: number; bytes: number; now?: number } = { days: WORLD_KEEP_DAYS, bytes: WORLD_KEEP_BYTES }): Promise<number> {
	let names: string[];
	try { names = (await readdir(dir)).filter((n) => n.endsWith(".json.gz")); } catch (e: any) { if (e?.code === "ENOENT") return 0; throw e; }
	const now = keep.now ?? Date.now();
	const files: { path: string; mtime: number; size: number }[] = [];
	for (const n of names) {
		try { const s = await stat(join(dir, n)); if (s.isFile()) files.push({ path: join(dir, n), mtime: s.mtimeMs, size: s.size }); } catch { /* gone meanwhile */ }
	}
	files.sort((a, b) => a.mtime - b.mtime);
	let total = files.reduce((n, f) => n + f.size, 0), removed = 0;
	for (const f of files) {
		const tooOld = now - f.mtime > keep.days * 24 * 3600_000;
		if (!tooOld && total <= keep.bytes) break; // sorted oldest first: nothing later is older, and the size is fine
		try { await unlink(f.path); total -= f.size; removed++; } catch { /* leave it; the next hour tries again */ }
	}
	return removed;
}

// ---- the recorder the wiring calls ------------------------------------------------------------------------------------

/** Failure times, for the self duty's `snapshot_failures` (a count over the last 24 h; in memory, so a restart starts at 0). */
const failureTimes: number[] = [];
export function noteWorldFailure(now = Date.now()): void { failureTimes.push(now); while (failureTimes.length > 1000) failureTimes.shift(); }
export function worldFailureCount(now = Date.now(), windowMs = FAILURE_WINDOW_MS): number { return failureTimes.filter((t) => now - t <= windowMs).length; }
/** Test helper: forget the failure history. */
export function resetWorldFailures(): void { failureTimes.length = 0; }

export type WorldDeps = {
	/** One broker GET (agent token): the raw body, or a throw carrying `status`. */ get(verb: string): Promise<unknown>;
	/** The scheduler's agent_speed figures (local), or undefined. */ speed?(): unknown;
	/** Where to save (WORLD_DIR). */ dir: string;
	log?(m: string): void;
	/** Test seams: replace the real capture, save and failure count. */
	capture?: typeof captureWorld; save?: typeof saveWorld; fail?: () => void;
	budgetMs?: number;
};
/** What startWorldRecord returns: `attach(id)` once the run has been submitted. */
export type WorldRecord = { attach(submission: string): void };

/**
 * Start recording the world for `conversation` NOW (call it beside the context read) and return at once. The capture runs
 * in the background; `attach(submission)` says the run was submitted, and the snapshot is saved when BOTH the capture and
 * the submission have finished, whichever comes last. Nothing here is awaited by the investigation and nothing throws:
 * a capture that never ends saves nothing and costs nothing (its timer ends it at the budget anyway); a failure of any kind
 * is logged once per investigation and counted (noteWorldFailure). A run that is never submitted (attach not called)
 * saves nothing. `alerts` (RSI R1 E6): the alerts the run was started for, kept in the snapshot (worldAlerts).
 */
export function startWorldRecord(conversation: string, deps: WorldDeps, alerts?: readonly WorldAlertInput[]): WorldRecord {
	let failed = false;
	const fail = (what: string, e?: unknown) => {
		if (failed) return; // once per investigation
		failed = true;
		try { (deps.fail ?? noteWorldFailure)(); } catch { /* counting must not throw */ }
		try { deps.log?.(`world: snapshot for ${oneLine(conversation, 60)} failed (${what}${e ? `: ${oneLine((e as any)?.message ?? e, 120)}` : ""}); the investigation is not affected`); } catch { /* logging must not throw */ }
	};
	let snapP: Promise<Omit<WorldSnapshot, "submission"> | undefined>;
	try {
		let speed: unknown;
		try { speed = deps.speed?.(); } catch { speed = undefined; }
		snapP = (deps.capture ?? captureWorld)((v) => deps.get(v), { conversation, speed }, deps.budgetMs ? { budgetMs: deps.budgetMs } : {})
			.then((s) => {
				// A snapshot in which not even `vms` was answered is a failed capture (the broker was unreachable): count it, still save.
				if (!Object.values(s.verbs).some((r) => r.ok)) fail("no verb answered");
				// RSI R1 E6: the alerts, their scopes resolved through this snapshot's own VM list. A failure here only loses them.
				if (alerts?.length) {
					try { const v = s.verbs["vms"]; return { ...s, alerts: worldAlerts(alerts, v && v.ok ? v.body : undefined) }; }
					catch { return s; }
				}
				return s;
			}, (e) => { fail("capture", e); return undefined; });
	} catch (e) { fail("capture", e); snapP = Promise.resolve(undefined); }
	return {
		attach(submission: string) {
			try {
				snapP.then(async (snap) => {
					if (!snap) return;
					try { await (deps.save ?? saveWorld)(deps.dir, submission, snap); }
					catch (e) { fail("save", e); }
				}).catch((e) => fail("save", e));
			} catch (e) { fail("save", e); }
		},
	};
}
