// explain-view.ts: what the MCP tool agent_explain (roadmap 3.6, Task 7, Ruling O) is allowed to say about the kept
// explanations. PURE: no clock, no I/O, no store; importing it starts nothing.
//
// The rule: an explanation is the local model's text about an item that may quote a guest's journal, so an MCP client gets
// FACTS only: the verdict, the flags, the refs that resolved (and have the fixed grammar), times, the owner's rating (right/wrong) and,
// for every free-text field (the cause, an evidence line's text, NEXT, a follow-up question and its answer, the owner's
// rating notes, a failed run's reason, the item snapshot), its LENGTH only, as the other MCP views do (reports-view.ts,
// memory-view.ts). The item snapshot itself (the alert line or the stretch's figures) is not given at all.
// The tool only READS: it never starts a run, rates or files anything (there is no POST behind it).

const isObj = (x: unknown): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x);
const len = (x: unknown): number => (typeof x === "string" ? x.length : 0);
/** A number, or null. */
const num = (x: unknown): number | null => (typeof x === "number" && Number.isFinite(x) ? x : null);
/** A string of a fixed shape, or null: nothing a model or a guest wrote can pass a strict pattern with free text in it. */
const shaped = (x: unknown, re: RegExp): string | null => (typeof x === "string" && x.length <= 120 && re.test(x) ? x : null);

const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
const KEY_RE = /^(feed:[0-9a-f]{12}|unusual:[a-z0-9.]{1,40}:(up|down):\d{1,15}|rise:\d{1,15}:trend:(ctrl|inlet))$/;
const KIND_RE = /^(feed|unusual|rise)$/;
const STATUS_RE = /^(kept|queued|working|late|failed)$/;
const VERDICT_RE = /^(nothing|watch|act)$/;
const RATING_RE = /^(right|wrong)$/;
const BY_RE = /^(owner|pre)$/;
/** The flags the engine writes (explain.ts checkAnswer and explain-wire.ts): a word, optionally with a count. */
const FLAG_RE = /^[a-z_]{1,30}(:\d{1,3})?$/;
/** A ref in the answer grammar (explain.ts refResolves): series@HH:MM, marker@HH:MM, plan p-…, memory m<n>, report r-…. */
const REF_RE = /^([A-Za-z0-9._-]{1,40}@([01][0-9]|2[0-3]):[0-5][0-9]|plan p-[A-Za-z0-9-]{1,40}|memory m[0-9]{1,6}|report r-[A-Za-z0-9-]{1,40})$/;

const flagsOf = (x: unknown): string[] => (Array.isArray(x) ? x.map((f) => shaped(f, FLAG_RE)).filter((f): f is string => f !== null).slice(0, 12) : []);

/** The list: one row per kept or running explanation, newest first as the engine gives them. */
export function explainMcpList(rows: unknown): { explanations: Record<string, unknown>[]; count: number } {
	const list = Array.isArray(rows) ? rows.filter(isObj) : [];
	const explanations = list.slice(0, 200).map((r) => ({
		key: shaped(r.key, KEY_RE), kind: shaped(r.kind, KIND_RE), status: shaped(r.status, STATUS_RE), verdict: shaped(r.verdict, VERDICT_RE),
		at: shaped(r.at, ISO_RE), by: shaped(r.by, BY_RE), rating: shaped(r.rating, RATING_RE), flags: flagsOf(r.flags),
		pre: r.pre === true, stale: typeof r.stale === "string" && r.stale.length > 0,
	}));
	return { explanations, count: explanations.length };
}

/** One answer (the engine's Status): the facts, every text field as its length. */
export function explainMcpOne(st: unknown): Record<string, unknown> {
	if (!isObj(st)) return { error: "the explanation could not be read" };
	const e = isObj(st.explanation) ? st.explanation : undefined;
	const out: Record<string, unknown> = {
		key: shaped(st.key, KEY_RE), status: shaped(st.status, STATUS_RE), by: shaped(st.by, BY_RE),
		position: num(st.position), waiting: num(st.waiting), started: shaped(st.started, ISO_RE),
		// A failed run's reason is a line the engine wrote, but it can carry a model or transport message: length only.
		reason_chars: len(st.reason),
	};
	if (e) {
		out.explanation = {
			kind: shaped(e.kind, KIND_RE), at: shaped(e.at, ISO_RE), verdict: shaped(e.verdict, VERDICT_RE), flags: flagsOf(e.flags),
			cause_chars: len(e.cause), next_chars: len(e.next), raw_chars: len(e.raw),
			evidence: (Array.isArray(e.evidence) ? e.evidence : []).slice(0, 30).filter(isObj).map((l) => {
				// I5 (final fix wave): a ref is given only when it RESOLVED (ok true: code matched it to something the model was
				// given). One that did not is the model's own token (the grammar lets a series name be 40 characters of its choosing),
				// so it is its length only, whatever its shape.
				const ref = l.ok === true ? shaped(l.ref, REF_RE) : null;
				return { text_chars: len(l.text), ref, ...(l.ref != null && ref === null ? { ref_chars: len(l.ref) } : {}), ok: l.ok === true };
			}),
			memory_cited: (Array.isArray(e.memory_cited) ? e.memory_cited : []).map((m) => shaped(m, /^m[0-9]{1,6}$/)).filter((m): m is string => m !== null).slice(0, 20),
			model_chars: len(e.model), prompt_version: shaped(e.prompt_version, /^[a-z0-9.-]{1,20}$/),
			rating: shaped(e.rating, RATING_RE), rating_note_chars: len(e.rating_note),
			asks: (Array.isArray(e.asks) ? e.asks : []).slice(0, 20).filter(isObj).map((a) => ({
				at: shaped(a.at, ISO_RE), text_chars: len(a.text), answer_chars: len(a.answer), pending: a.pending === true, late: a.late === true })),
			stale: typeof e.stale === "string" && e.stale.length > 0, pre: e.pre === true, lesson_filed: isObj(e.lesson),
			// The stored item snapshot (alert text, stretch figures) is never given: its length only.
			snapshot_chars: isObj(e.snapshot) ? JSON.stringify(e.snapshot).length : 0,
		};
	}
	if (Array.isArray(st.last)) {
		out.last = st.last.slice(0, 10).filter(isObj).map((l) => ({ key: shaped(l.key, KEY_RE), at: shaped(l.at, ISO_RE), verdict: shaped(l.verdict, VERDICT_RE),
			cause_chars: len(l.cause), rating: shaped(l.rating, RATING_RE), rating_note_chars: len(l.rating_note) }));
	}
	return out;
}
