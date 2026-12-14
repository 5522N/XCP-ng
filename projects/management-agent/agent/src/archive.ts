// archive.ts: archiving named conversations (owner's request 2026-12-04). Pure functions only; main.ts keeps the
// state in a session document and serves it, and tests/archive-test.ts covers every rule here.
//
// What "archived" means: the conversation is HIDDEN from the console's list, nothing more. Its transcript, its name and
// its id stay in the store, so it can be opened, read and restored, and a message sent to it by name (console, CLI,
// MCP agent_ask) restores it first (main.ts). Nothing is ever deleted here.
//   - Automatic: a sweep in main.ts archives every conversation unused for AUTO_ARCHIVE_DAYS days or more ("unused" =
//     the newest transcript entry with a model timestamp is that old). Conversations whose activity cannot be read are
//     left alone, and ARCHIVE_PROTECTED ones (the main conversation and the two the agent itself uses) never are.
//   - Per-incident triage conversations ("incident-*", task 3b) are archived after INCIDENT_ARCHIVE_HOURS unused instead:
//     each serves one investigation and is not written to again. Archived, never deleted (their transcripts are the eval
//     harness's cases, and the owner may open one from a report). The old "triage" conversation stays protected.
//   - Manual: the owner ticks any conversations in the console and archives or restores them at once. Only "ops", the
//     main conversation, refuses a manual archive (the console falls back to it, so it must always be listed).

export const AUTO_ARCHIVE_DAYS = 3;
/** Per-incident triage conversations ("incident-*") are archived after this many hours unused. */
export const INCIDENT_ARCHIVE_HOURS = 24;
/** The name prefix of per-incident triage conversations (same value as triage-context.ts INCIDENT_PREFIX; kept here as a
 *  literal so this module stays free of imports, tests/archive-test.ts checks the two agree). */
export const INCIDENT_NAME_PREFIX = "incident-";
/** The one line every owner ask path gives for an "incident-*" name (fix round 1, I3): the prefix is reserved for the
 *  automatic investigation, whose conversations are read-only to everyone else (a question there would be classed triage,
 *  get 8 turns and no change tools). */
export const INCIDENT_READ_ONLY = "incident-* conversations are read-only: they belong to the automatic investigation; ask in another conversation (for example ops)";
/** The one line every ask path gives for an "explain-*" name (final fix wave I4; roadmap 3.6 Task 6 M7). */
export const EXPLAIN_READ_ONLY = "explain-* conversations are read-only: they belong to Explain this; ask a follow-up in the explanation's panel, or ask in another conversation (for example ops)";
/** The refusal for a message to `name` from any caller (the console's composer, the messages route the CLI uses, MCP
 *  agent_ask), or undefined when it may be sent. incident-* belongs to the automatic investigation. explain-* belongs to
 *  "Explain this" (I4): its input is the engine's prompt and the owner's follow-ups from the panel, which the engine submits
 *  straight to the conversation (explain-wire.ts ask(), not through this check); anything else written there would reach the
 *  item's model with the owner's trust, and agent_ask would hand the model's text back to Claude Code. archive-test and
 *  tools-test pin both. */
export function askRefusal(name: string): string | undefined {
	if (typeof name !== "string") return undefined;
	if (name.startsWith(INCIDENT_NAME_PREFIX)) return INCIDENT_READ_ONLY;
	if (name.startsWith("explain-")) return EXPLAIN_READ_ONLY;
	return undefined;
}
/** The names → ids map the status routes return (fix round 1, I2): archived "incident-*" names are left out, so the reply
 *  (which an MCP client reads into its context) does not grow with every investigation. Other names are kept. */
export function statusNames(map: Record<string, number>, archived: ArchiveMap): Record<string, number> {
	const out: Record<string, number> = {};
	// Roadmap 3.6: archived "explain-*" names are left out as well (one per explained item, they accumulate the same way).
	for (const k of Object.keys(map)) if (Object.hasOwn(map, k) && !((k.startsWith(INCIDENT_NAME_PREFIX) || k.startsWith("explain-")) && Object.hasOwn(archived, k))) out[k] = map[k];
	return out;
}
/** The incident key in an "incident-<key>-<n>" name, or undefined for any other name (M5: the archive sweep falls back to
 *  the key's record time for an incident conversation with no entries). */
export function incidentKeyOfName(name: string): string | undefined {
	const m = /^incident-([a-z0-9][a-z0-9-]*)-\d+$/.exec(name);
	return m ? m[1] : undefined;
}
/** Never archived by the sweep: "ops" is the root conversation; "watch" runs the standing duties and "triage" is
 *  written to on every new alert, so they are in use whether or not anyone reads them. */
export const ARCHIVE_PROTECTED: readonly string[] = ["ops", "watch", "triage"];
/** Cap on one manual request (the console sends the ticked names; there are a few dozen conversations). */
export const MAX_NAMES = 200;
const NAME_RE = /^[a-z0-9][a-z0-9-]{0,40}$/; // the console's and the CLI's conversation-name rule
const DAY_MS = 86_400_000;

export type ArchiveRecord = { at: string; by: "owner" | "auto"; last_active?: string | null };
export type ArchiveMap = Record<string, ArchiveRecord>;

/** pi-durable's compaction summary entry kind (CompactionEntry in pi-durable's entries.js). */
export const COMPACTION_ENTRY_KIND = "pi.compaction";

/** The newest model timestamp (ms since the epoch) among transcript entries, or undefined when none carries one.
 *  `entries` are raw pi-durable entries in any order; bookkeeping entries without a model message are skipped, and so
 *  are compaction summaries (since Wave 1 speed task 2): a summary carries a model timestamp, but it is the agent's own
 *  housekeeping, not use. Without this the idle compactor (compactor.ts) would reset the very clocks it and the archive
 *  sweep read. */
export function lastActivity(entries: any[]): number | undefined {
	let best: number | undefined;
	for (const e of entries ?? []) {
		if (e?.kind === COMPACTION_ENTRY_KIND) continue;
		const t = e?.model?.[0]?.timestamp;
		if (typeof t === "number" && Number.isFinite(t) && t > 0 && (best === undefined || t > best)) best = t;
	}
	return best;
}

/** The newest compaction summary's model timestamp among the entries, or undefined when none is among them. */
export function lastCompaction(entries: any[]): number | undefined {
	let best: number | undefined;
	for (const e of entries ?? []) {
		if (e?.kind !== COMPACTION_ENTRY_KIND) continue;
		const t = e?.model?.[0]?.timestamp;
		if (typeof t === "number" && Number.isFinite(t) && t > 0 && (best === undefined || t > best)) best = t;
	}
	return best;
}

/** Names the sweep should archive now: not protected, not archived already, activity known and at least `days` old
 *  (an "incident-*" conversation: at least INCIDENT_ARCHIVE_HOURS old, whatever `days` says). */
export function autoArchiveCandidates(names: string[], last: Record<string, number | undefined>, archived: ArchiveMap, now: number, days = AUTO_ARCHIVE_DAYS): string[] {
	const limit = (n: string) => (n.startsWith(INCIDENT_NAME_PREFIX) ? INCIDENT_ARCHIVE_HOURS * 3_600_000 : days * DAY_MS);
	return names.filter((n) => !ARCHIVE_PROTECTED.includes(n) && !Object.hasOwn(archived, n)
		&& typeof last[n] === "number" && now - (last[n] as number) >= limit(n));
}

/** Check a manual request body {action: "archive"|"restore", names: string[]} against the known conversation names.
 *  Throws an Error with a one-line reason (main.ts turns it into HTTP 400). Duplicates are dropped, order kept. */
export function parseArchiveRequest(body: any, known: string[]): { action: "archive" | "restore"; names: string[] } {
	const action = body?.action;
	if (action !== "archive" && action !== "restore") throw new Error('action must be "archive" or "restore"');
	const raw = body?.names;
	if (!Array.isArray(raw) || !raw.length) throw new Error("names must be a non-empty list");
	if (raw.length > MAX_NAMES) throw new Error(`at most ${MAX_NAMES} names at once`);
	const names = [...new Set(raw)] as unknown[];
	for (const n of names) {
		if (typeof n !== "string" || !NAME_RE.test(n) || !known.includes(n)) throw new Error(`no conversation called ${String(n).slice(0, 60)}`);
		if (action === "archive" && n === "ops") throw new Error("ops is the main conversation and cannot be archived");
	}
	return { action, names: names as string[] };
}

/** Archive or restore `names` in the document's map (mutated in place, inside the caller's commit). Returns the names
 *  whose state really changed: archiving an archived one keeps its first record (who and when), restoring one that is
 *  not archived does nothing. `last` gives each name's last activity, kept in the record for the console. */
export function applyArchive(doc: { byName: ArchiveMap }, names: string[], action: "archive" | "restore", by: "owner" | "auto", now: number, last: Record<string, number | undefined>): string[] {
	const changed: string[] = [];
	for (const n of names) {
		if (action === "archive") {
			if (Object.hasOwn(doc.byName, n)) continue;
			const la = last[n];
			doc.byName[n] = { at: new Date(now).toISOString(), by, last_active: typeof la === "number" ? new Date(la).toISOString() : null };
			changed.push(n);
		} else if (Object.hasOwn(doc.byName, n)) { delete doc.byName[n]; changed.push(n); }
	}
	return changed;
}

export type ConversationRow = { name: string; id: number; last_active: string | null; archived: boolean; archived_at: string | null; archived_by: "owner" | "auto" | null; protected: boolean };
/** The console's list: every conversation (ops first, then by name) with its last activity and archive state. */
export function conversationList(ids: Record<string, number>, archived: ArchiveMap, last: Record<string, number | undefined>): ConversationRow[] {
	return Object.keys(ids).sort((a, b) => (a === "ops" ? -1 : b === "ops" ? 1 : a.localeCompare(b))).map((name) => {
		const a = Object.hasOwn(archived, name) ? archived[name] : undefined, la = last[name];
		return { name, id: ids[name], last_active: typeof la === "number" ? new Date(la).toISOString() : (a?.last_active ?? null),
			archived: !!a, archived_at: a?.at ?? null, archived_by: a?.by ?? null, protected: ARCHIVE_PROTECTED.includes(name) };
	});
}
