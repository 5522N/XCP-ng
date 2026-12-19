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
// Also here, because the composer, the stream and Check must agree on them exactly: wireText (the text a send POSTs) and
// sendOutcome (what the agent's record of the send's OWN request id says; Task 18: a send settles only on the entry its request id
// maps to, never by matching text). A draft may also hold `kept` (Task 22): a message withdrawn before delivery or refused by the
// agent, shown read-only until the owner takes it back with Restore to draft or Edit (Task 24: only into an unoccupied draft).
//
// Kept messages across tabs (Task 25, Codex 005-05, ruling R5-E): every tab reads and writes the same stored draft, so `kept` is a
// SET (a list, oldest first), each kept message with its OWN id (a new one per kept message, never the request id; its source
// request id rides along as `rid`), and the draft also holds `ended`: the ids already ended (discarded, or restored into a draft and
// so possibly sent again). Every write MERGES with what storage holds (mergeKept): it never drops a kept id that is not ended and
// never re-adds an ended one, so a tab that never saw a kept message cannot erase it, and a tab still showing one another tab ended
// cannot bring it back. Only `kept`, `ended` and `accepted` are reconciled: the typed text, the chips and the pending send stay
// each tab's own (last writer wins), so typing in two tabs stays independent.
//
// Context chips (Task 20, Codex 004-03): a chip is a guest KEYED BY ITS UUID, never by its name (two guests may share a name, and a
// guest destroyed and rebuilt under its old name is another guest). Three kinds, told apart by their fields:
//   { name, uuid }          a guest (the fleet's ticks, the Inspector's and the scene card's Ask); the About line names it with its
//                           full uuid, and the composer marks it "removed" once that uuid leaves the fleet (never re-pointed by name)
//   { name, scope: true }   words a caller gives without a guest identity (an incident report's scope, an explanation's "the host")
//   { name, unknown: true } a name-only chip from a draft stored before Task 20 (or a caller row with no uuid): "identity unknown"
// The agent's message route takes only the text and a request id, so the uuids reach the model in the About line; its VM list
// carries uuids, and the broker refuses a shared name on every change route (the downstream guard).

export const DRAFT_KEY = "vmh-drafts";
export const DRAFT_DAYS = 30;
export const DRAFT_MAX = 50;
const DAY_MS = 86_400_000;
/** At most this many context chips per draft. Never silent (Task 20): the guests left out are kept by key (Draft.left) and shown. */
export const CTX_MAX = 20;
/** A guest's uuid as the console accepts it: the canonical 8-4-4-4-12 hex form, any case (Xen Orchestra's form; fix round 1). Anything
 *  else is not trusted as an identity: a caller's row becomes identity unknown, a stored chip is dropped. */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** The longest chip name kept (a guard: XO names are short). */
const NAME_MAX = 200;
/** Task 25: a kept message's id, its source request id and an ended id as stored: letters, digits, "-" and "_" (crypto.randomUUID's
 *  form and the legacy ids below); anything else in storage is dropped, never trusted. */
const KEPT_ID_RE = /^[A-Za-z0-9_-]{1,120}$/;
/** Task 25: at most this many ended ids per conversation (newest kept). Final review 2 (T6, Task 25 Minor 1): the budget is spent by
 *  every owner end (Discard, Edit, Restore to draft: an id and its source request id) AND by every delivered send (composer.js accept
 *  ends its request id, so another tab's kept copy of it ends too), so 200 ids are about 100 ends or 200 deliveries in one
 *  conversation within the draft's 30 days. A tab re-reads its kept set from storage at every storage event and every save, so an
 *  id that old is far past any open tab's view; a tab suspended across that many ends could in principle write an old kept message
 *  back (accepted limit; ending a delivered id only when a kept copy of it exists would spend less, backlog). */
export const ENDED_MAX = 200;
/** Task 25: at most this many kept messages per conversation (a guard against hand-edited storage: each one needs a separate send
 *  that was withdrawn or refused, and Send is off while any is kept, so a real draft holds one or two). */
const KEPT_MAX = 50;

/**
 * @typedef {{ name: string, uuid?: string, scope?: true, unknown?: true }} Chip   (Task 20: the three kinds above)
 * @typedef {{ request_id: string, text: string, ctx: Chip[], state: "sending" | "queued" | "unknown" }} Pending
 *   (`queued`: the agent has the send but has not placed it in the transcript yet; Task 18. Before Task 18 a pending also carried
 *   `after`, the floor read's entry id: such a stored pending still loads, without it.)
 * @typedef {{ id: string, rid?: string, at: number, text: string, ctx: Chip[], why: "withdrawn" | "refused", note?: string }} Kept
 *   (Task 25: `id` its own id; `rid` the request id of the send it came from; `at` when it was kept, ms; 0 for a pre-Task-25 one)
 * @typedef {{ text: string, ctx: Chip[], left?: Chip[], at: number, pending?: Pending, kept?: Kept[], ended?: string[], accepted?: string }} Draft
 *   (`left`: the guests Asks named that did not fit under CTX_MAX, one per key, so asking again never counts them twice; Task 20.
 *   Task 25: `kept` the kept messages (absent when none), `ended` the ended kept ids and their source request ids (newest last, at
 *   most ENDED_MAX), `accepted` the request id of the last send the agent added, so another tab can say "Added to conversation".)
 */

const goodName = (n) => typeof n === "string" && n.length > 0 && n.length <= NAME_MAX;
/**
 * A chip as a caller of askAbout gives it → a Chip, or null. `{ uuid, name }` is a guest; a row with a name but no usable uuid is
 * identity unknown (a guard: Xen Orchestra gives every guest a uuid); a plain string is a scope (words, not a guest identity).
 */
export function askChip(x) {
	if (typeof x === "string") return goodName(x) ? { name: x, scope: true } : null;
	if (!x || typeof x !== "object" || !goodName(x.name)) return null;
	return typeof x.uuid === "string" && UUID_RE.test(x.uuid) ? { name: x.name, uuid: x.uuid } : { name: x.name, unknown: true };
}
/**
 * A chip as storage holds it → a Chip, or null (dropped). A plain string is a pre-Task-20 chip, stored by name alone: it is kept as
 * a name-only chip marked identity unknown (it is never resolved to a guest by its name). An object keeps its kind; a uuid that is
 * not one (hand-edited storage) drops the chip rather than trusting it.
 */
export function cleanChip(x) {
	if (typeof x === "string") return goodName(x) ? { name: x, unknown: true } : null;
	if (!x || typeof x !== "object" || !goodName(x.name)) return null;
	if (x.uuid !== undefined) return typeof x.uuid === "string" && UUID_RE.test(x.uuid) ? { name: x.name, uuid: x.uuid } : null;
	if (x.scope === true) return { name: x.name, scope: true };
	return { name: x.name, unknown: true };
}
/** A chip's identity for comparing chips: a guest by its uuid (whatever its name), a scope or an unknown chip by kind and name. */
export const chipKey = (c) => (c?.uuid ? `u:${c.uuid}` : `${c?.scope ? "s" : "n"}:${c?.name}`);
const chips = (a) => (Array.isArray(a) ? a.map(cleanChip).filter(Boolean).slice(0, CTX_MAX) : []);
/** The most left-out guests kept (a guard; the fleet is a few dozen guests). */
const LEFT_MAX = 500;

/** A pending send as stored, or undefined when any field is missing or of the wrong kind. */
function cleanPending(p) {
	if (!p || typeof p !== "object") return undefined;
	if (typeof p.request_id !== "string" || !p.request_id || typeof p.text !== "string") return undefined;
	if (p.state !== "sending" && p.state !== "queued" && p.state !== "unknown") return undefined;
	return { request_id: p.request_id, text: p.text, ctx: chips(p.ctx), state: p.state };
}
/** Task 25: a short deterministic hash (FNV-1a, 32 bits, hex) of a string, for the id of a kept message stored before Task 25. */
function fnv(s) {
	let h = 0x811c9dc5;
	for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
	return h.toString(16).padStart(8, "0");
}
const goodId = (x) => typeof x === "string" && KEPT_ID_RE.test(x);
/** Task 22: a kept message (withdrawn before delivery, or refused by the agent) as stored, or undefined when unusable. It is shown
 *  read-only above the field until the owner takes it back with Restore to draft or Edit (a new request then). Task 25: it keeps its
 *  id, its source request id and its time. One stored before Task 25 has no id: it gets a DETERMINISTIC one from its content
 *  ("legacy-<hash>"), so two tabs reading it agree on it and the merge never doubles it (a random id per read would). */
function cleanKept(k) {
	if (!k || typeof k !== "object" || typeof k.text !== "string" || !k.text) return undefined;
	if (k.why !== "withdrawn" && k.why !== "refused") return undefined;
	const ctx = chips(k.ctx), note = typeof k.note === "string" && k.note ? k.note.slice(0, 200) : undefined;
	const id = k.id === undefined ? `legacy-${fnv(`${k.why}\n${k.text}\n${ctx.map(chipKey).join(",")}`)}` : goodId(k.id) ? k.id : null;
	if (id === null) return undefined; // (an id that is not one: hand-edited storage, dropped)
	return { id, ...(goodId(k.rid) ? { rid: k.rid } : {}), at: Number.isFinite(k.at) ? k.at : 0, text: k.text, ctx, why: k.why, ...(note ? { note } : {}) };
}
/** Kept messages oldest first (then by id), one per id and one per source request id (two tabs that each settled the same send keep
 *  ONE copy: the oldest), at most KEPT_MAX. `gone` (a Set of ended ids, optional): a kept message whose id or source request id is in
 *  it is left out BEFORE the cap (final review 2, T4: filtered after the cap, ended messages took places among the 50 and kept ones
 *  past them were dropped, against "never drop a kept id that is not ended"). */
function orderKept(list, gone = null) {
	const sorted = [...list].sort((a, b) => (a.at - b.at) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
	const ids = new Set(), rids = new Set(), out = [];
	for (const k of sorted) {
		if (gone && (gone.has(k.id) || (k.rid && gone.has(k.rid)))) continue;
		if (ids.has(k.id) || (k.rid && rids.has(k.rid))) continue;
		ids.add(k.id); if (k.rid) rids.add(k.rid); out.push(k);
	}
	return out.slice(0, KEPT_MAX);
}
/** Task 25: a stored `kept` → a list of Kept (a pre-Task-25 single object is a list of one); unusable entries are dropped, and (T4)
 *  those `gone` ends are left out before the cap. */
const keptList = (x, gone = null) => orderKept((Array.isArray(x) ? x : x ? [x] : []).map(cleanKept).filter(Boolean), gone);
/** Task 25: a stored `ended` → its usable ids, once each, newest last, at most ENDED_MAX. */
function endedList(x) {
	const seen = new Set(), out = [];
	for (const id of Array.isArray(x) ? x : []) if (goodId(id) && !seen.has(id)) { seen.add(id); out.push(id); }
	return out.slice(-ENDED_MAX);
}
/**
 * Task 25 (Codex 005-05, ruling R5-E): merge two copies of one conversation's kept state, `local` (this tab's) and `stored` (what
 * storage holds now; another tab may have written it) → { kept, ended }. `ended` is the union of both (stored first, then this tab's
 * new ones, newest last, at most ENDED_MAX). `kept` is the union of both by id, minus every kept message whose id OR source request
 * id is ended (a copy another tab made of the same send ends with it), one per id and source request id, oldest first. Both lists
 * only grow until an id is ended, so the result is the same whichever tab saves first. Pure; the inputs are not changed.
 */
export function mergeKept(local, stored) {
	const ended = endedList([...(stored?.ended ?? []), ...(local?.ended ?? [])]), gone = new Set(ended);
	const kept = keptList([...(local?.kept ?? []), ...(stored?.kept ?? [])], gone);
	return { kept, ended };
}
/** Task 25: end kept message `id` of `state` ({ kept, ended }) → { kept, ended }: it leaves the set, and its id and its source request
 *  id join `ended` (so no tab's copy of it, under either id, comes back). An id not in the set is still ended. Pure. */
export function endKept(state, id) {
	const kept = Array.isArray(state?.kept) ? state.kept : [], k = kept.find((x) => x?.id === id);
	return { kept: kept.filter((x) => x?.id !== id), ended: endedList([...(state?.ended ?? []), id, ...(k?.rid ? [k.rid] : [])]) };
}
/** A draft as stored, or null when its text or time is not usable. Chips that are not strings are skipped. */
function cleanDraft(d) {
	if (!d || typeof d !== "object" || Array.isArray(d)) return null;
	if (typeof d.text !== "string" || !Number.isFinite(d.at)) return null;
	const out = { text: d.text, ctx: chips(d.ctx), at: d.at };
	const left = Array.isArray(d.left) ? d.left.map(cleanChip).filter(Boolean).slice(0, LEFT_MAX) : [];
	if (left.length) out.left = left;
	const p = cleanPending(d.pending);
	if (p) out.pending = p;
	// (Task 25: a kept message beside a pending send is kept too: two tabs may hold one each, and a kept id that is not ended is
	// never dropped. Send itself stays off while any message is kept, ruling T22-K.)
	const ended = endedList(d.ended), gone = new Set(ended);
	const kept = keptList(d.kept, gone);
	if (kept.length) out.kept = kept;
	if (ended.length) out.ended = ended;
	if (goodId(d.accepted)) out.accepted = d.accepted;
	return out;
}
/** Nothing worth keeping: no text, no chips, no send waiting for an answer, no kept message (Task 22), no ended ids and no accepted
 *  marker (Task 25: removing the entry would forget the ended ids, so a tab still showing an ended kept message would write it back,
 *  and the accepted marker, so a tab holding the same pending send could not say "Added to conversation"; such an entry is small and
 *  goes with the usual DRAFT_DAYS and DRAFT_MAX pruning). */
const isEmpty = (d) => !d.text && !d.ctx.length && !d.pending && !d.kept && !d.ended && !d.accepted;
const copyKept = (k) => ({ ...k, ctx: k.ctx.map((c) => ({ ...c })) });
const copy = (d) => ({ ...d, ctx: d.ctx.map((c) => ({ ...c })), ...(d.left ? { left: d.left.map((c) => ({ ...c })) } : {}), ...(d.pending ? { pending: { ...d.pending, ctx: d.pending.ctx.map((c) => ({ ...c })) } } : {}), ...(d.kept ? { kept: d.kept.map(copyKept) } : {}), ...(d.ended ? { ended: [...d.ended] } : {}) });

/**
 * The drafts store over `store` ({ getItem, setItem, removeItem }, any of which may throw) and the clock `now()` (ms).
 *   get(conv)      → a copy of that conversation's draft, or null
 *   put(conv, d)   → true when written; false when storage refused it ("draft not saved"). An empty draft (no text, no chips, no
 *                    pending send) removes the conversation's entry instead. `at` is d.at when it is a finite number, else now().
 *                    Task 25: d's `kept` and `ended` are MERGED with the stored entry's (mergeKept) and `accepted` falls back to the
 *                    stored one, so no write drops a kept message another tab stored or re-adds one another tab ended.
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
			const map = read(), prev = map.get(conv);
			const m = mergeKept(d, prev);
			const clean = cleanDraft({ ...d, kept: m.kept, ended: m.ended, accepted: d?.accepted ?? prev?.accepted, at: Number.isFinite(d?.at) ? d.at : now() });
			if (!clean || isEmpty(clean)) map.delete(conv); else map.set(conv, clean);
			return write(prune(map));
		},
		clear(conv) { const map = read(); if (map.delete(conv)) write(map); },
		clearAll() { try { store.removeItem(DRAFT_KEY); } catch { /* blocked storage: nothing was stored either */ } },
	};
}

/** Unicode format characters (general category Cf: the bidi embeddings, overrides and isolates U+202A-U+202E and U+2066-U+2069, the
 *  marks U+200E, U+200F and U+061C, ZWJ and ZWNJ, the BOM, soft hyphens, tag characters …), in runs. */
const FORMAT_RUNS = /\p{Cf}+/gu;
/**
 * Final review 2, C1 (SEC-1): a guest name as the console shows and sends it → a string in which every run of Unicode format
 * characters is replaced by a VISIBLE escape, "⟨U+202E⟩" for one, "⟨U+202E U+2066⟩" for a run (one code each, in order). A name
 * set in Xen Orchestra is untrusted: a right-to-left override would show the chip, the submitted line and the About line reordered
 * (the model may read the line in yet another order). Escaped, never dropped: two names that differ only by such a character stay
 * two different names. The escape holds no quote or backslash, so the About line's quoting is unchanged. Pure.
 */
export const visibleName = (s) => String(s ?? "").replace(FORMAT_RUNS, (run) => `\u27e8${[...run].map((ch) => `U+${ch.codePointAt(0).toString(16).toUpperCase().padStart(4, "0")}`).join(" ")}\u27e9`);
/** A chip as the About line names it (Task 20; fix round 1): its name QUOTED, then for a guest its full uuid:
 *  "web-01" (uuid <uuid>); a scope or an identity-unknown chip is the quoted name alone. A guest name is untrusted text, so it can
 *  neither leave the line nor forge the list: C0 and C1 controls, DEL and the line and paragraph separators (U+2028, U+2029) become
 *  spaces, and a " or \ in it is escaped with a backslash, so commas or "(uuid …)" inside a name stay inside its quotes. Final
 *  review 2 (C1): format characters are escaped visibly first (visibleName). */
const aboutName = (c) => {
	const n = visibleName(c?.name).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, " ").replace(/["\\]/g, (m) => `\\${m}`);
	return c?.uuid ? `"${n}" (uuid ${c.uuid})` : `"${n}"`;
};
/** The text a send POSTs: the context chips as a first line 'About: "a" (uuid …), "b" (uuid …)', then the owner's text. Send, Retry
 *  and the stored pending send use this one form (Task 18: nothing matches on it any more; a send settles by its request id). */
export const wireText = (ctx, text) => (ctx?.length ? `About: ${ctx.map(aboutName).join(", ")}\n${text}` : text);

/**
 * Add chips (already Chips) to a draft's chips → { ctx, left }: new arrays (the inputs are not changed). One chip per key (the same
 * guest twice is one chip; two guests sharing a name are two). Past CTX_MAX nothing is dropped silently: `left` holds every guest an
 * Ask named that is not a chip, one per key (`left` given: those already left out), so the same Ask twice counts them once, and a
 * left-out guest that fits on a later Ask becomes a chip and leaves the list. A freed slot (a chip removed) is NOT filled from the
 * list by itself: the owner removed a chip, not asked for another; the note stays until an Ask brings them in or the chips clear.
 */
export function addChips(ctx, list, left = []) {
	const out = [...(ctx ?? [])], keys = new Set(out.map(chipKey));
	const rest = new Map((left ?? []).filter((c) => !keys.has(chipKey(c))).map((c) => [chipKey(c), c]));
	for (const c of list ?? []) {
		const k = chipKey(c);
		if (keys.has(k)) continue;
		if (out.length < CTX_MAX) { out.push(c); keys.add(k); rest.delete(k); } else if (!rest.has(k) && rest.size < LEFT_MAX) rest.set(k, c);
	}
	return { ctx: out, left: [...rest.values()] };
}
/** Send's line when an Ask named more guests than fit: "20 of 23 guests included"; nothing left out → null. */
export const omissionLine = (included, omitted) => (omitted > 0 ? `${included} of ${included + omitted} guests included` : null);
/** How many left-out guests the omission line names on screen before "and N more" (ruling P5-D). */
export const OMIT_SHOWN = 3;
/**
 * Ruling P5-D (Codex review 005 evidence, Observation 6): the chip row's omission line names the guests an Ask left out, so the
 * owner sees WHICH guest the message will not carry, not only how many.
 * @param {string[]} names the left-out guests' names, in the order they were asked about (Draft.left)
 * @returns {{ short: string, full: string } | null} null when none was left out; else `short`, the words on screen ("Not
 *   included: sbx-alpha-03"; past OMIT_SHOWN names, the first three then "and N more"), and `full`, every name (the line's title
 *   and accessible description, reachable by keyboard). Plain strings: the caller sets them as text, never as markup.
 */
export function omittedWords(names) {
	const list = (Array.isArray(names) ? names : []).map((n) => String(n ?? ""));
	if (!list.length) return null;
	const head = list.slice(0, OMIT_SHOWN).join(", "), rest = list.length - OMIT_SHOWN;
	return {
		short: `Not included: ${head}${rest > 0 ? ` and ${rest} more` : ""}`,
		full: `Not included, more guests than one message carries (${list.length}): ${list.join(", ")}`,
	};
}
/**
 * What a chip says beside its name, judged against the fleet's `rows` ({ uuid, name }) → a string or null:
 *   "removed"                  a guest whose uuid is in no row (destroyed, or replaced by a new guest under its name: the chip is
 *                              never re-pointed to it). Only once the fleet has been read (`loaded`): before that nothing is known.
 *                              A uuid that a good read lacked stays removed whatever `check` says (a destroyed guest never returns).
 *   "name shared by N guests"  a guest (or a scope) whose name N ≥ 2 guests carry now (the broker refuses that name on its routes)
 *   "identity unknown"         a name-only chip (a pre-Task-20 draft): it names no particular guest
 *   "not checked"              (Task 24, ruling R5-B) a guest chip while no fleet answer is current and no read is out: the console
 *                              could not check it, and says so; Send stays available and the About line still carries its uuid
 * @param {"current" | "checking" | "unchecked"} [check] the composer's fleet answer (Task 24): "current" (default) = the latest read
 *   answered, today's rule; "checking" = a read is out, so a guest chip says nothing yet; "unchecked" = none current, none out.
 */
export function chipMark(c, rows, loaded, check = "current") {
	const list = Array.isArray(rows) ? rows : [];
	if (c?.unknown) return "identity unknown";
	if (c?.uuid && loaded && !list.some((r) => r?.uuid === c.uuid)) return "removed";
	// (Task 24: rows that are not the latest answer say nothing about a guest still in them, shared names included)
	if (c?.uuid && check !== "current") return check === "unchecked" ? "not checked" : null;
	const n = list.filter((r) => r?.name === c?.name).length;
	return n > 1 ? `name shared by ${n} guests` : null;
}

// ---- Task 24 (Codex 005-03, 005-04; ruling R5-D): recall and restore never smuggle or merge guest context ----------------------
/** A guest uuid inside an About line ("(uuid <canonical uuid>)"). */
const UUID_PART = "\\(uuid [0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\\)";
/** One name as aboutName writes it: quoted (a backslash escapes the next character), then a guest's uuid part. */
const QUOTED_NAME = `"(?:[^"\\\\\\n]|\\\\.)*"(?: ${UUID_PART})?`;
/** The first line wireText writes today: 'About: "a" (uuid …), "the host"', with its newline. */
const GENERATED_QUOTED = new RegExp(`^About: ${QUOTED_NAME}(?:, ${QUOTED_NAME})*\\n`);
/** The unquoted form before fix round 1 (Task 20): an About line naming at least one guest by its uuid, with its newline. */
const GENERATED_UUID = new RegExp(`^About: [^\\n]*${UUID_PART}[^\\n]*\\n`);
/**
 * The text of a TRANSCRIPT entry as Up may take it back (entryRecall: the CLI's, MCP's, another tab's or a reload's backlog; the entry
 * carries no record of the chips it was sent with) → a string. Final review 2 (T1, Task 24 Minor 5; D2, Codex 006-02): with no
 * structured provenance the console is conservative ONCE: a first line in a shape wireText writes is dropped, up to and including its
 * newline: today's quoted form ('About: "web-01" (uuid …), "the host"') or the unquoted Task 20 form that names a guest by its uuid,
 * so neither a generated line nor any uuid from it reaches the field (ruling R5-D). Anything else is the owner's own text and is kept
 * whole: a first line "About: web-01 only", an unquoted names-only line (no uuid), a second line of any kind, and a lone "About: …"
 * with no newline. This page's own sends and kept messages do not come here: they carry their chips, so typedOf removes exactly the
 * line wireText wrote for them (ownRecall, Restore to draft, Edit). Pure.
 */
export function recallText(text) {
	const t = typeof text === "string" ? text : "";
	const m = GENERATED_QUOTED.exec(t) ?? GENERATED_UUID.exec(t);
	return m ? t.slice(m[0].length) : t;
}
/** The text the owner typed for a pending or kept message `p` ({ text, ctx }): its wire text without the chips' "About:" line (moved
 *  here from composer.js in Task 24). Final review 2 (D2, Codex 006-02): this is the structured provenance: only a message that
 *  carried chips had a line generated, and exactly that line (wireText(ctx, "")) is removed, once; the rest is the owner's text,
 *  returned exactly (an "About: …" line they typed included). A message stored before the About line quoted its names (fix round 1)
 *  does not start with today's form: its first line ("About: …") is cut at the newline instead, once, and only when it carried chips.
 *  With no chips nothing is removed. */
export function typedOf(p) {
	const text = typeof p?.text === "string" ? p.text : "", ctx = Array.isArray(p?.ctx) ? p.ctx : [];
	const head = wireText(ctx, "");
	if (ctx.length && text.startsWith(head)) return text.slice(head.length);
	return ctx.length && text.startsWith("About: ") && text.includes("\n") ? text.slice(text.indexOf("\n") + 1) : text;
}
/**
 * A recall record (what Up brings back): { typed, ctx, entry?, own? }.
 *   ownRecall(p, entry)  a send made from THIS page (`p` its pending { text, ctx }): its typed text exactly (typedOf: D2) and copies of its own chips,
 *                        rebuilt as chips so the removed and replaced checks judge them like any chip; `entry` = the transcript
 *                        entry id once the agent placed it (absent while it is out). `own` marks it.
 *   entryRecall(e)       a user entry the stream brought (the CLI's, MCP's, another tab's, or a fresh view's backlog after a reload):
 *                        its text without any leading About line and NO chips. Transcript text is untrusted: it never mints chips.
 */
export const ownRecall = (p, entry) => ({ typed: typedOf(p), ctx: (Array.isArray(p?.ctx) ? p.ctx : []).map((c) => ({ ...c })), own: true, ...(Number.isSafeInteger(entry) ? { entry } : {}) });
export const entryRecall = (e) => ({ typed: recallText(e?.text), ctx: [], ...(Number.isSafeInteger(e?.id) ? { entry: e.id } : {}) });
/**
 * Which recall record Up should hold after `next` arrives, given the one it holds (`prev`) → a record. The stream's echo of this page's
 * own send and the agent's reply to it may arrive in either order: on the SAME entry id the own record (with its chips) wins whichever
 * came first. An entry older than the record held never replaces it (a backlog read after a send); a newer entry wins; a record with
 * no entry yet (a send out now) is the newest by definition and wins over what was held. Pure.
 */
export function newerRecall(prev, next) {
	if (!next) return prev ?? null;
	if (!prev) return next;
	if (Number.isSafeInteger(prev.entry) && Number.isSafeInteger(next.entry)) {
		if (next.entry < prev.entry) return prev;
		if (next.entry === prev.entry) return prev.own && !next.own ? prev : next;
	}
	return next;
}
/**
 * What occupies a draft ({ text, ctx, left? }) → null when nothing does, else the words for the one reason Edit, Restore to draft and
 * Up give while it is occupied (ruling R5-D, P5-C extended): "text" (non-blank text), "guests" (a guest chip, an identity-unknown chip,
 * or guests left out past the cap), "context" (scope chips: an incident's or explanation's words, no guest), joined "a and b" or
 * "a, b and c". A kept message is restored only into an unoccupied draft, so it is never merged with other text or chips. Pure.
 */
export function occupiedWords(d) {
	const ctx = Array.isArray(d?.ctx) ? d.ctx : [], left = Array.isArray(d?.left) ? d.left : [];
	const w = [];
	if (typeof d?.text === "string" && d.text.trim()) w.push("text");
	if (left.length || ctx.some((c) => !c?.scope)) w.push("guests");
	if (ctx.some((c) => c?.scope)) w.push("context");
	return !w.length ? null : w.length === 1 ? w[0] : `${w.slice(0, -1).join(", ")} and ${w.at(-1)}`;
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
