// activity.ts: THE PER-VM ACTIVITY LOG (phase 10, PHASE10.md section E; owner's request of 2026-12-03: "maintain a log
// of activities").
//
// One JSON line per finished action on a VM, appended by the broker when a plan reaches done / failed / interrupted
// (plans.ts record()). Store: STATE_DIR/activity/<uuid>.jsonl, directory mode 700, files mode 600. Keyed by the VM's
// UUID, never its name: a name comes from XO and is not a safe path component, and a VM rebuilt under an old name must
// not inherit the old VM's history (the name is kept INSIDE each record). Lines are only ever appended, never edited.
//
// What a record holds (built in plans.ts, every free text already cut THEN scrubbed there):
//   at, plan, verb, vm, uuid, status, exit, approval {via, by, window}, asked_by, what (the command or set-up as
//   approved), route, snapshot, snapshot_deleted, payload_sha256[], output (bounded tail), result.
//
// Reading is bounded (the last READ_WINDOW bytes of the file) and tolerant: a damaged line is skipped, and when the same
// plan appears twice (a crash between the plan's save and the append, then a retry) the later line wins.
import { appendFileSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readSync } from "node:fs";
import { join } from "node:path";

/** Accepted file keys: XO UUIDs, and the self-test's short fake ids (letters, digits, dashes). Nothing with a dot or slash. */
export const ACTIVITY_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/;
/** How much of a file's end is read for a view (256 KiB: several hundred records at the output cap below). */
const READ_WINDOW = 256 * 1024;
/** The largest line written: a record over this is cut down (its output dropped first) so one action cannot flood a file. */
export const RECORD_MAX = 16 * 1024;

export type ActivityRecord = {
	at: string; plan: string; verb: string; vm: string; uuid: string; status: string; exit: number | null;
	approval: { via: string | null; by: string | null; window: string | null };
	asked_by: string | null; what: string; route: string | null; snapshot: string | null; snapshot_deleted: boolean | null;
	payload_sha256: string[]; output: string; result: string | null;
};

export function createActivity(stateDir: string) {
	const dir = join(stateDir, "activity");
	const file = (key: string) => {
		if (!ACTIVITY_KEY_RE.test(key)) throw new Error(`activity: not a VM key: ${JSON.stringify(key).slice(0, 80)}`);
		return join(dir, `${key}.jsonl`);
	};
	return {
		/** Append one record to its VM's file. Throws on a bad key or a write error: the caller (plans.ts) catches it, so
		 *  a failed append never stops a plan from settling. */
		append(rec: ActivityRecord) {
			const f = file(rec.uuid);
			mkdirSync(dir, { recursive: true, mode: 0o700 });
			let line = JSON.stringify(rec);
			if (line.length > RECORD_MAX) line = JSON.stringify({ ...rec, output: "(output dropped: the record was too long)", what: rec.what.slice(0, 4000) });
			// appendFileSync opens with O_APPEND: lines from two writers are never interleaved inside a line of this size.
			appendFileSync(f, `${line}\n`, { mode: 0o600 });
		},
		/** The newest `n` records for a VM (newest first), one per plan. An unknown VM has an empty list. */
		read(uuid: string, n = 100): ActivityRecord[] {
			if (!ACTIVITY_KEY_RE.test(uuid)) return [];
			const f = file(uuid);
			if (!existsSync(f)) return [];
			const fd = openSync(f, "r");
			let text: string, cut: boolean;
			try {
				const size = fstatSync(fd).size, len = Math.min(size, READ_WINDOW), buf = Buffer.alloc(len);
				readSync(fd, buf, 0, len, size - len);
				text = buf.toString("utf8"); cut = len < size;
			} finally { closeSync(fd); }
			const lines = text.split("\n");
			if (cut) lines.shift(); // the window's first line is partial
			const byPlan = new Map<string, ActivityRecord>();
			for (const l of lines) {
				if (!l.trim()) continue;
				try {
					const r = JSON.parse(l);
					if (r && typeof r === "object" && typeof r.plan === "string") { byPlan.delete(r.plan); byPlan.set(r.plan, r); }
				} catch { /* a damaged line is skipped */ }
			}
			return [...byPlan.values()].reverse().slice(0, Math.max(1, Math.min(n, 500)));
		},
	};
}
export type Activity = ReturnType<typeof createActivity>;

/** The facts vm-guest-op.sh reports about its own run, from the side file <plan>.meta it writes (VMGOP_META), never from
 *  the job log, which also carries the guest's output. One "key value" per line; anything else is ignored. */
export function parseGuestOpMeta(text: string) {
	const m = { route: null as string | null, snapshot: null as string | null, snapshot_deleted: null as boolean | null, payload_sha256: [] as string[] };
	for (const l of text.split("\n").slice(0, 50)) {
		let x: RegExpMatchArray | null;
		if ((x = l.match(/^route (gate|legacy)$/))) m.route = x[1];
		else if ((x = l.match(/^snapshot ([0-9a-f-]{36})$/))) m.snapshot = x[1];
		else if (l === "snapshot window") m.snapshot = "window";
		else if (l === "snapshot-deleted") m.snapshot_deleted = true;
		else if (l === "snapshot-kept") m.snapshot_deleted = false;
		else if ((x = l.match(/^payload-sha256 ([0-9a-f]{64})$/)) && m.payload_sha256.length < 10) m.payload_sha256.push(x[1]);
	}
	return m;
}
