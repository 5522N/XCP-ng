// drafts.js: the composer's drafts, one per conversation (Atlas phase 2 Task 11; spec §5.1 and §12). Import-clean: no DOM, timer,
// storage or clock at import, and no import at all, so web-dev/units-test.mjs runs it under Node. The storage and the clock are
// INJECTED (createDrafts(store, now)); composer.js passes a store whose methods reach localStorage only when called.
//
// Every draft lives under ONE localStorage key (DRAFT_KEY) as a JSON object { <conversation>: Draft }. A read prunes drafts older
// than DRAFT_DAYS and keeps the DRAFT_MAX newest by `at`; the pruned map is what the next write stores. Storage that throws (blocked
// site data, a full quota, a private window) never throws here: a read gives "no drafts", a write answers false ("draft not saved").
// Stored values are validated on the way back (hand-edited or older shapes, inherited names such as "constructor"): anything that
// fails is dropped, never trusted.
//
// Also here, because the composer, the stream and Check must agree on them exactly: wireText (the text a send POSTs), nextDraftText
// (what stays in the field once a send is accepted) and sendOutcome (what the agent's record of the send's OWN request id says;
// Task 18: a send settles only on the entry its request id maps to, never by matching text).

export const DRAFT_KEY = "vmh-drafts";
export const DRAFT_DAYS = 30;
export const DRAFT_MAX = 50;
const DAY_MS = 86_400_000;
/** At most this many context chips per draft (a guard against a runaway caller; the console adds a handful). */
const CTX_MAX = 20;

/**
 * @typedef {{ request_id: string, text: string, ctx: string[], state: "sending" | "queued" | "unknown" }} Pending
 *   (`queued`: the agent has the send but has not placed it in the transcript yet; Task 18. Before Task 18 a pending also carried
 *   `after`, the floor read's entry id: such a stored pending still loads, without it.)
 * @typedef {{ text: string, ctx: string[], at: number, pending?: Pending }} Draft
 */

const strings = (a) => (Array.isArray(a) ? a.filter((x) => typeof x === "string" && x.length > 0).slice(0, CTX_MAX) : []);

/** A pending send as stored, or undefined when any field is missing or of the wrong kind. */
function cleanPending(p) {
	if (!p || typeof p !== "object") return undefined;
	if (typeof p.request_id !== "string" || !p.request_id || typeof p.text !== "string") return undefined;
	if (p.state !== "sending" && p.state !== "queued" && p.state !== "unknown") return undefined;
	return { request_id: p.request_id, text: p.text, ctx: strings(p.ctx), state: p.state };
}
/** A draft as stored, or null when its text or time is not usable. Chips that are not strings are skipped. */
function cleanDraft(d) {
	if (!d || typeof d !== "object" || Array.isArray(d)) return null;
	if (typeof d.text !== "string" || !Number.isFinite(d.at)) return null;
	const out = { text: d.text, ctx: strings(d.ctx), at: d.at };
	const p = cleanPending(d.pending);
	if (p) out.pending = p;
	return out;
}
/** Nothing worth keeping: no text, no chips and no send waiting for an answer. */
const isEmpty = (d) => !d.text && !d.ctx.length && !d.pending;
const copy = (d) => ({ ...d, ctx: [...d.ctx], ...(d.pending ? { pending: { ...d.pending, ctx: [...d.pending.ctx] } } : {}) });

/**
 * The drafts store over `store` ({ getItem, setItem, removeItem }, any of which may throw) and the clock `now()` (ms).
 *   get(conv)      → a copy of that conversation's draft, or null
 *   put(conv, d)   → true when written; false when storage refused it ("draft not saved"). An empty draft (no text, no chips, no
 *                    pending send) removes the conversation's entry instead. `at` is d.at when it is a finite number, else now().
 *   clear(conv)    removes one conversation's draft
 *   clearAll()     removes the key itself (sign-out)
 */
export function createDrafts(store, now) {
	/** The stored drafts, pruned: a Map (conversation names are plain keys, never Object.prototype's). Unreadable = empty. */
	function read() {
		let raw = null;
		try { raw = store.getItem(DRAFT_KEY); } catch { return new Map(); }
		if (typeof raw !== "string") return new Map();
		let obj;
		try { obj = JSON.parse(raw); } catch { return new Map(); }
		if (!obj || typeof obj !== "object" || Array.isArray(obj)) return new Map();
		const map = new Map();
		for (const [conv, d] of Object.entries(obj)) { const c = cleanDraft(d); if (c) map.set(conv, c); }
		return prune(map);
	}
	/** Drop drafts older than DRAFT_DAYS, then keep the DRAFT_MAX newest by `at`. */
	function prune(map) {
		const cutoff = now() - DRAFT_DAYS * DAY_MS;
		const live = [...map.entries()].filter(([, d]) => d.at >= cutoff).sort((a, b) => b[1].at - a[1].at).slice(0, DRAFT_MAX);
		return new Map(live);
	}
	/** Store the map (no drafts: the key is removed). → false when storage threw. */
	function write(map) {
		try {
			if (!map.size) store.removeItem(DRAFT_KEY);
			else store.setItem(DRAFT_KEY, JSON.stringify(Object.fromEntries(map)));
			return true;
		} catch { return false; }
	}
	return {
		get(conv) { const d = read().get(conv); return d ? copy(d) : null; },
		put(conv, d) {
			const map = read();
			const clean = cleanDraft({ ...d, at: Number.isFinite(d?.at) ? d.at : now() });
			if (!clean || isEmpty(clean)) map.delete(conv); else map.set(conv, clean);
			return write(prune(map));
		},
		clear(conv) { const map = read(); if (map.delete(conv)) write(map); },
		clearAll() { try { store.removeItem(DRAFT_KEY); } catch { /* blocked storage: nothing was stored either */ } },
	};
}

/** The text a send POSTs: the context chips as a first line "About: a, b", then the owner's text. Send, Retry and the
 *  stored pending send use this one form (Task 18: nothing matches on it any more; a send settles by its request id). */
export const wireText = (ctx, text) => (ctx?.length ? `About: ${ctx.join(", ")}\n${text}` : text);

/**
 * What stays in the field once a send is accepted. `field` is the field's text now, `sent` the (trimmed) text that was sent from
 * it. Unchanged → "". Text typed AFTER the sent text while the send was out → only that text (its leading blank lines dropped).
 * A field rewritten some other way → kept whole: the owner's edits are never lost.
 */
export function nextDraftText(field, sent) {
	const f = String(field ?? ""), s = String(sent ?? "");
	if (f.trim() === s.trim()) return "";
	const lead = f.trimStart();
	if (s && lead.startsWith(s)) return lead.slice(s.length).replace(/^\s+/, "");
	return f;
}

/**
 * What the agent's record of a send's OWN request id says (Task 18; Codex H1, ST-7): `view` is the POST's reply or the answer of
 * GET /api/conversations/<name>/requests/<request_id> ({ state: queued | placed | done | withdrawn | unknown, entry? }).
 *   "accepted"   the request maps to a transcript entry (a positive integer `entry`): the send is in the conversation
 *   "queued"     the agent has it but it is not in the transcript yet (queued; or placed/done without a usable entry id)
 *   "withdrawn"  it ended before it was ever placed: not delivered, and a Retry with the same id cannot deliver it
 *   "unknown"    the agent has no send with this id (never received), or the answer is not one of these shapes
 * No text is compared anywhere: another client's message with the same words has another request id and settles nothing here.
 */
export function sendOutcome(view) {
	if (!view || typeof view !== "object") return "unknown";
	const st = view.state;
	if (st !== "queued" && st !== "placed" && st !== "done") return st === "withdrawn" ? "withdrawn" : "unknown";
	return Number.isSafeInteger(view.entry) && view.entry > 0 ? "accepted" : "queued";
}
