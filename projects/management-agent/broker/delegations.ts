// delegations.ts: DELEGATED WINDOWS (phase 10, PHASE10.md stage 3; owner's decisions of 2026-12-03).
//
// One owner-approved plan (verb vm_delegate, always Touch ID) opens a window: for its MINUTES (default 120, at most
// 480), ONE named conversation may have vm_setup and vm_exec on the window's NAMED VMs approved by policy, without
// asking again. Everything else keeps its rule (destroying anything, host/network/storage, other VMs, and xo, which
// can never be in a window). A window ends at its end time, when the owner revokes it (no Touch ID needed, like a
// denial), when the broker restarts (it is never carried across a restart), or when one of its VMs is contained.
//
// Store: STATE_DIR/delegations.json, a list, written atomically (temp file, fsync, rename), mode 600. Windows are
// never deleted, only ended, so the list is also their history (the newest 200 are kept).
import { closeSync, existsSync, fsyncSync, openSync, readFileSync, renameSync, writeSync } from "node:fs";
import { join } from "node:path";

export const WINDOW_MIN = { min: 1, max: 480, default: 120 } as const;
export const WINDOW_MAX_VMS = 10;
const KEEP = 200;

export type Window = {
	id: string; plan: string; conversation: string; vms: { name: string; uuid: string }[];
	start: string; end: string; note: string; approved_by: string;
	snapshots: { vm: string; id: string | null }[];
	ended?: { at: string; reason: string };
};

export function createDelegations(stateDir: string) {
	const file = join(stateDir, "delegations.json");
	const load = (): Window[] => {
		if (!existsSync(file)) return [];
		const v = JSON.parse(readFileSync(file, "utf8"));
		if (!Array.isArray(v)) throw new Error("delegations.json is not a list");
		return v;
	};
	const save = (list: Window[]) => {
		const tmp = `${file}.tmp`, fd = openSync(tmp, "w", 0o600);
		try { writeSync(fd, JSON.stringify(list.slice(-KEEP), null, 1)); fsyncSync(fd); } finally { closeSync(fd); }
		renameSync(tmp, file);
	};
	/** A window is OPEN while not ended and before its end time. Ending by time is lazy: recorded when next read. */
	const isOpen = (w: Window, now = Date.now()) => !w.ended && Date.parse(w.end) > now;
	function settle(list: Window[], now = Date.now()) {
		let changed = false;
		for (const w of list) if (!w.ended && Date.parse(w.end) <= now) { w.ended = { at: w.end, reason: "time up" }; changed = true; }
		if (changed) save(list);
		return list;
	}
	return {
		list: () => settle(load()).slice().reverse(),
		open: () => settle(load()).filter((w) => isOpen(w)),
		/** The open window that lets `conversation` act on the VM with this uuid, if any. */
		covering(conversation: string, uuid: string) {
			return settle(load()).find((w) => isOpen(w) && w.conversation === conversation && w.vms.some((v) => v.uuid === uuid));
		},
		get: (id: string) => load().find((w) => w.id === id),
		add(w: Window) { const l = load(); l.push(w); save(l); return w; },
		/** End a window (revoke, containment, restart). Ending an ended window changes nothing and returns it. */
		end(id: string, reason: string) {
			const l = load(), w = l.find((x) => x.id === id);
			if (!w) return undefined;
			if (!w.ended) { w.ended = { at: new Date().toISOString(), reason: reason.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 200) }; save(l); }
			return w;
		},
		/** At broker start: no window survives a restart. Returns how many were ended. */
		endAll(reason: string) {
			const l = load(); let n = 0;
			for (const w of l) if (isOpen(w)) { w.ended = { at: new Date().toISOString(), reason }; n++; }
			if (n) save(l);
			return n;
		},
	};
}
export type Delegations = ReturnType<typeof createDelegations>;
