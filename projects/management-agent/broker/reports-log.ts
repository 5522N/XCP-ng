// Roadmap 2.3 (automatic incident reports), Task 4: the broker's part, kept pure so the self-test can drive it with fakes.
//
// Three things live here:
//  1. The LOG.md route's validation and line builders (POST /v1/reports/log). The agent's report engine may write exactly
//     two line shapes to LOG.md, through the broker (the only writer of LOG.md):
//       incident <id> opened: <kind>, <scope>, first alert <duty>
//       incident <id> closed after <N> min: <alerts> alerts, guests down: <name minutes, …|none|unknown>, cause (probably): <line|none>
//     both ending " (observe)" while the agent's reports run in observe mode. No other free text reaches LOG.md: VM names
//     are checked against the broker's own VM list (else "a VM"), the duty is a short lower-case word, and the cause is one
//     line cut to 160 printable characters. Each (id, shape) is written at most once (in memory, plus a scan of today's
//     LOG.md section after a broker restart).
//  2. The "alive" gate (POST /v1/reports/alive): the agent says every minute that its reports are on. While the last such
//     call is under 3 minutes old AND says "on", the hardware monitor holds back its ORDINARY alert-level pushes (the
//     report pushes instead); critical findings and the A1/A1b/A2 actions always push. No fresh call: everything as before.
//  3. The four report push titles that /v1/notify accepts (fixed text, never VM names or guest text).
//
// Never import broker.ts here (importing it starts a live broker). Errors are ReportsError with an HTTP status; the broker
// turns them into its own VerbError.

/** How long one alive call keeps the gate active (strictly less than this). */
export const REPORTS_ALIVE_MS = 3 * 60_000;
/** The only report push titles (plan, Global Constraints). Each pushes as it is, with REPORT_PUSH_BODY. */
export const REPORT_PUSH_TITLES: readonly string[] = Object.freeze(["incident open: host", "incident open: VM", "incident closed", "incident still open"]);
export const REPORT_PUSH_BODY = "Open the Watch feed in the console.";
/** What the route hands to the broker's logmd(): logmdEntry() turns it into "**HH:MM Incident report** (agent): incident …",
 *  the records-duty form "**HH:MM Title** (who): text". The restart scan looks for exactly this start of an entry. */
export const REPORT_LOG_PREFIX = "Incident report** (agent): ";

const REPORT_ID = /^r-[a-z0-9]{6,24}$/;
const REPORT_DUTY = /^[a-z-]{2,20}$/;
const KINDS = new Set(["serious", "standard", "maintenance"]);
const MODES = new Set(["on", "observe", "off"]);
/** Caps on what one line may carry (a LOG.md line stays one readable line). */
const MAX_SCOPE_IN = 50, MAX_SCOPE_SHOWN = 10, MAX_DOWN_IN = 50, MAX_DOWN_SHOWN = 20, MAX_COUNT = 1_000_000, CAUSE_MAX = 160, NAME_MAX = 64;

// (No TypeScript parameter properties: Node's type stripping does not support them.)
export class ReportsError extends Error { status: number; constructor(status: number, message: string) { super(message); this.status = status; } }
const bad = (why: string): never => { throw new ReportsError(400, why); };

/** How /v1/notify treats a title: one of the four report titles (exact match, case and spacing included); "refused" for any
 *  other title that starts with "incident" in any case (a fifth report title could carry a VM name or guest text); otherwise
 *  "ordinary" (today's "<level>: <duty>" push rule). */
export function notifyTitleKind(title: string): "report" | "refused" | "ordinary" {
	if (REPORT_PUSH_TITLES.includes(title)) return "report";
	return /^\s*incident/i.test(title) ? "refused" : "ordinary";
}

/** One line of printable text: every control character (and Unicode line separator) becomes a space. */
const oneLine = (s: string) => s.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, " ");
const isCount = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= MAX_COUNT;

/** Validate a /v1/reports/log body and build its line (pure). `vmNames` is the broker's current VM list, or null when it
 *  could not be read: then every VM name reads "a VM" (nothing unchecked reaches LOG.md). `cut` shortens the cause after
 *  it is reduced to its first line (the broker passes its scrubbing cut; the default only cuts). Throws ReportsError 400
 *  for anything outside the two shapes. */
export function reportLogLine(body: unknown, vmNames: readonly string[] | null, cut: (s: string, n: number) => string = (s, n) => s.slice(0, n)): { id: string; shape: "open" | "close"; line: string } {
	if (!body || typeof body !== "object" || Array.isArray(body)) bad("body must be a JSON object");
	const b = body as Record<string, unknown>;
	const id = typeof b.id === "string" && REPORT_ID.test(b.id) ? b.id : bad("id must match r-[a-z0-9]{6,24}");
	const shape = b.shape === "open" || b.shape === "close" ? b.shape : bad("shape must be open or close");
	if (typeof b.observe !== "boolean") bad("observe must be true or false");
	const suffix = b.observe === true ? " (observe)" : "";
	const known = new Set(vmNames ?? []);
	// A name from the list is written as the list has it (one line, bounded); anything else is "a VM".
	const nameOf = (v: unknown) => typeof v === "string" && vmNames !== null && known.has(v) ? oneLine(v).slice(0, NAME_MAX) : "a VM";

	if (shape === "open") {
		const kind = typeof b.kind === "string" && KINDS.has(b.kind) ? b.kind : bad("kind must be serious, standard or maintenance");
		let scope: string;
		if (b.scope === "host") scope = "host";
		else if (Array.isArray(b.scope) && b.scope.length >= 1 && b.scope.length <= MAX_SCOPE_IN && b.scope.every((v) => typeof v === "string" && v.length <= 200)) {
			const names = [...new Set(b.scope.map(nameOf))];
			scope = names.slice(0, MAX_SCOPE_SHOWN).join(", ") + (names.length > MAX_SCOPE_SHOWN ? `, +${names.length - MAX_SCOPE_SHOWN} more` : "");
		} else return bad(`scope must be "host" or a list of 1-${MAX_SCOPE_IN} VM names`);
		const duty = typeof b.firstDuty === "string" && REPORT_DUTY.test(b.firstDuty) ? b.firstDuty : bad("firstDuty must match [a-z-]{2,20}");
		return { id, shape, line: `incident ${id} opened: ${kind}, ${scope}, first alert ${duty}${suffix}` };
	}
	// close: kind and scope are required as for open (the brief's body), though the close line does not print them.
	if (!(typeof b.kind === "string" && KINDS.has(b.kind))) bad("kind must be serious, standard or maintenance");
	if (b.scope !== "host" && !(Array.isArray(b.scope) && b.scope.length >= 1 && b.scope.length <= MAX_SCOPE_IN && b.scope.every((v) => typeof v === "string" && v.length <= 200))) bad(`scope must be "host" or a list of 1-${MAX_SCOPE_IN} VM names`);
	const minutes = isCount(b.minutes) ? b.minutes : bad("minutes must be a whole number from 0");
	const alerts = isCount(b.alerts) ? b.alerts : bad("alerts must be a whole number from 0");
	// Roadmap 2.3 (controller ruling on Task 5): "unknown" when the agent could not read who was down (its facts are
	// incomplete); the line then says "unknown", never "none".
	const gd = b.guestsDown ?? [];
	if (gd !== "unknown" && (!Array.isArray(gd) || gd.length > MAX_DOWN_IN || !gd.every((g) => g && typeof g === "object" && typeof (g as any).vm === "string" && isCount((g as any).minutes))))
		bad(`guestsDown must be "unknown" or a list of at most ${MAX_DOWN_IN} { vm, minutes }`);
	const downs = gd === "unknown" ? [] : (gd as { vm: string; minutes: number }[]).map((g) => `${nameOf(g.vm)} ${g.minutes}`);
	const down = gd === "unknown" ? "unknown" : downs.length === 0 ? "none" : downs.slice(0, MAX_DOWN_SHOWN).join(", ") + (downs.length > MAX_DOWN_SHOWN ? `, +${downs.length - MAX_DOWN_SHOWN} more` : "");
	if (b.cause !== undefined && b.cause !== null && typeof b.cause !== "string") bad("cause must be text");
	// The first line only (the agent sends its first fact-checked cause line), cut, then made printable and trimmed.
	const first = typeof b.cause === "string" ? b.cause.split(/\r\n|\r|\n|\u2028|\u2029/)[0] : "";
	const cause = oneLine(cut(first, CAUSE_MAX)).slice(0, CAUSE_MAX).trim() || "none";
	return { id, shape, line: `incident ${id} closed after ${minutes} min: ${alerts} alerts, guests down: ${down}, cause (probably): ${cause}${suffix}` };
}

/** True when LOG.md text holds, under today's "## <day>" heading, an entry that STARTS with this report's open or close line
 *  as this route writes it ("**HH:MM Incident report** (agent): incident <id> opened|closed"). Anchored at the start of the
 *  entry, so a cause text quoting another report's id does not count, and another day's section is not read. */
export function loggedInDay(logText: string, day: string, id: string, shape: "open" | "close"): boolean {
	if (!REPORT_ID.test(id)) return false;
	const want = new RegExp(`^\\*\\*\\d{2}:\\d{2} ${REPORT_LOG_PREFIX.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}incident ${id} ${shape === "open" ? "opened:" : "closed after "}`);
	let inDay = false;
	for (const line of logText.split("\n")) {
		if (line.startsWith("## ")) { inDay = line.slice(3).trim() === day; continue; }
		if (inDay && want.test(line)) return true;
	}
	return false;
}

export type ReportsLogDeps = {
	/** the broker's current VM names (its cached VM list); a throw means "unreadable": every name then reads "a VM" */
	vms: () => Promise<readonly string[]>;
	/** the broker's LOG.md appender (logmd); true only when the entry was really appended */
	append: (text: string) => Promise<boolean>;
	/** LOG.md's text now, or null when it cannot be read (then only the in-memory record guards against a repeat) */
	readLog: () => string | null;
	/** today's local day (YYYY-MM-DD), as the appender files the entry (logmdEntry) */
	day: () => string;
	/** the cause cut (the broker scrubs known secret and site values as it cuts) */
	cut?: (s: string, n: number) => string;
};
/** The /v1/reports/log route. Idempotent per (id, shape): the pair is reserved BEFORE any await (two calls at once append
 *  once) and released again when the append fails (so the agent's retry can write it). After a restart the in-memory record
 *  is empty, so today's LOG.md section is scanned too (an entry from an earlier day is not looked for: a report open across
 *  midnight could log its close twice only if the broker restarted in between, which is accepted). */
export function createReportsLog(d: ReportsLogDeps) {
	const done = new Set<string>();
	// The append in flight per (id, shape): a second call that arrives meanwhile waits for it and answers "already" only
	// once it has really been written (so a caller is never told "written" for an entry whose append then failed).
	const inflight = new Map<string, Promise<boolean>>();
	return {
		log: async (body: unknown): Promise<{ written: boolean; already?: true }> => {
			// Validate the shape first (with no VM list: the names are filled in below), so a bad body never reserves anything.
			const pre = reportLogLine(body, null);
			const key = `${pre.id}:${pre.shape}`;
			const pending = inflight.get(key);
			if (pending) {
				if (await pending) return { written: false, already: true };
				throw new ReportsError(502, "the LOG.md entry could not be written");
			}
			if (done.has(key)) return { written: false, already: true };
			let text: string | null = null;
			try { text = d.readLog(); } catch { text = null; }
			if (text !== null && loggedInDay(text, d.day(), pre.id, pre.shape)) { done.add(key); return { written: false, already: true }; }
			done.add(key);
			let settle!: (ok: boolean) => void;
			inflight.set(key, new Promise<boolean>((r) => { settle = r; }));
			try {
				let names: readonly string[] | null;
				try { const v = await d.vms(); names = Array.isArray(v) ? v.filter((x) => typeof x === "string") : null; } catch { names = null; }
				const { line } = reportLogLine(body, names, d.cut);
				if (!(await d.append(`${REPORT_LOG_PREFIX}${line}`))) throw new ReportsError(502, "the LOG.md entry could not be written");
				settle(true);
				return { written: true };
			} catch (e) { done.delete(key); settle(false); throw e; }
			finally { inflight.delete(key); }
		},
	};
}

/** The alive gate. alive() records { at, mode } (400 on a mode other than on/observe/off; the gate is then left as it was);
 *  active(now) is true only while the last call is under REPORTS_ALIVE_MS old (an `at` in the future, a clock that went
 *  back, is not proven fresh) AND said "on". Memory only: after a broker restart the gate is inactive until the agent's
 *  next call (at most a minute), which is the safe direction (the monitor pushes as before). */
export function createReportsGate() {
	let last: { at: number; mode: string } | null = null;
	const active = (now: number) => {
		if (!last || last.mode !== "on") return false;
		const age = now - last.at;
		return age >= 0 && age < REPORTS_ALIVE_MS;
	};
	return {
		alive: (body: unknown, now: number): { ok: true; mode: string; gate: boolean } => {
			const mode = body && typeof body === "object" && typeof (body as any).mode === "string" && MODES.has((body as any).mode) ? (body as any).mode as string : bad("mode must be on, observe or off");
			last = { at: now, mode };
			return { ok: true, mode, gate: active(now) };
		},
		active,
		status: (now: number) => ({ last_alive: last ? new Date(last.at).toISOString() : null, mode: last?.mode ?? null, gate: active(now) }),
	};
}
