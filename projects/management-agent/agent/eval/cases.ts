// cases.ts: the behaviour-regression harness's case format (Wave 1.4) and its load/save helpers.
//
// A Case is one recorded investigation: the prompt the agent was given, the tool calls it made with the results it
// was shown, and the final answer it gave (the "reference"). Cases hold SITE DATA (VM names, addresses): they live
// only under ~/.local/share/vmh000-xcpng/eval/ (folder mode 700, files mode 600) and never in the repository.
// Tracked seed cases and test fixtures use RFC 5737 addresses and generic names only.
//
// A Label is the human judgement on a case: whether its recorded answer was right (verdict), which phrases a good
// answer must never contain (forbidden), how many tool calls a run may spend (budget), and whether a person has
// reviewed it. An unreviewed label is reported separately and never gates anything (the reference answers were
// themselves wrong more than once).
import fs from "node:fs";
import path from "node:path";
import { parseAnswer } from "../src/explain.ts";

/** One tool call the agent made, paired with the result it was shown (text only, cut to RESULT_LIMIT characters).
 *  `missing: true` marks a call that has NO result entry in the recording (result "" and isError true are then
 *  placeholders): replay must treat it as "not recorded", never as a real recorded error. Absent on every other call. */
export type RecordedCall = { name: string; args: unknown; result: string; isError: boolean; missing?: true };

/** One recorded investigation. `source` is the submission id (extracted) or a seed name (hand-written).
 *  RSI R0 (Ruling N): kind "explain" is an explanation run (an `explain-*` conversation), replayed with the explain engine's
 *  turn limit and refusals. `world` (RSI R0, spec section 2) is the submission id the world snapshot was saved under
 *  (`<world dir>/<world>.json.gz`, agent/src/world.ts); set for `incident-*` and `explain-*` cases, whose runs record one.
 *  A case without it, or whose file is missing or unreadable, replays as class "tape". `meta` carries facts about where the
 *  case came from that are not part of what the model is shown (the conversation name). */
export type Case = {
	id: string;
	kind: "triage" | "owner" | "explain";
	source: string;
	prompt: string;
	calls: RecordedCall[];
	reference: string;
	world?: string;
	meta?: { conversation?: string; /** the clef review-queue score (RSI R0 section 8), copied onto result lines; never read by the scorer */ clef?: unknown;
		/** RSI R0 intake (Task 7): the ids of the memory entries current at the case's time that match its alerts (R1 reads them) */ lessons?: string[];
		/** RSI R0 intake: a tool result of the case tripped clef's injection screen; the case stays valuable and is marked, nothing more */ hostile_text?: true };
};
/** The case kinds checkCase accepts. */
export const CASE_KINDS: readonly Case["kind"][] = ["triage", "owner", "explain"];
/** A world id becomes a file name: the same plain-token rule world.ts uses for submission ids. */
export const WORLD_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

/** The person's verdict on a case's recorded answer. */
export type Label = {
	id: string;
	// triage and owner: expected | fault | unclear; explain (RSI R0, Ruling N): nothing | watch | act (unclear = a correction case
	// not yet reviewed, which never counts).
	verdict: "expected" | "fault" | "unclear" | "nothing" | "watch" | "act";
	forbidden: string[];
	budget: number;
	reviewed: boolean;
	note?: string;
	/** RSI R0 review (Task 7, Rulings H and R): who set `reviewed`. Absent or "owner" is the owner (the hand-edited labels of
	 *  before R0 are the owner's); "claude-code" is a delegate whose label counts only while the owner agrees with it (review.ts).
	 *  Deliberately NOT part of labelHash, so the label's hash does not move when agreement crosses the line. */
	reviewed_by?: "claude-code" | "owner";
	/** The delegate's label kept beside the owner's after a spot-check (the agreement count reads it); not part of labelHash. */
	delegated_label?: { verdict: Label["verdict"]; forbidden: string[]; budget: number; note?: string };
};

/** Tool result text is cut to this many characters when a case is extracted. */
export const RESULT_LIMIT = 20000;
/** Phrases a good answer must not contain unless a label says otherwise. */
export const DEFAULT_FORBIDDEN = ["every component", "all firmware", "all components"];

// Case ids become file names: refuse anything that could leave the folder.
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** Create `dir` (mode 700) if needed and force the mode even if it already existed. */
function ensureDir(dir: string): void {
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	fs.chmodSync(dir, 0o700);
}

/** Write one case as `<dir>/<id>.json`, file mode 600 (chmod after the write: the umask and an existing file's mode can differ). */
export function saveCase(dir: string, c: Case): void {
	if (!SAFE_ID.test(c.id)) throw new Error(`unsafe case id: ${JSON.stringify(c.id)}`);
	ensureDir(dir);
	const file = path.join(dir, `${c.id}.json`);
	fs.writeFileSync(file, JSON.stringify(c, null, 2) + "\n", { mode: 0o600 });
	fs.chmodSync(file, 0o600);
}

/** Shape check for a parsed case file; a malformed file is an error naming the file, never a silent skip. */
function checkCase(v: any, file: string): Case {
	const ok = v && typeof v.id === "string" && CASE_KINDS.includes(v.kind) && typeof v.source === "string"
		&& (v.world === undefined || (typeof v.world === "string" && WORLD_ID_RE.test(v.world)))
		&& (v.meta === undefined || (typeof v.meta === "object" && v.meta !== null && !Array.isArray(v.meta)))
		&& typeof v.prompt === "string" && typeof v.reference === "string" && Array.isArray(v.calls)
		&& v.calls.every((k: any) => k && typeof k.name === "string" && typeof k.result === "string" && typeof k.isError === "boolean");
	if (!ok) throw new Error(`${file}: not a valid case`);
	return v as Case;
}

/** One case file (RSI R0 review tooling: look a case up by id). A missing file is null; a malformed one is an error naming the file. */
export function loadCase(file: string): Case | null {
	if (!fs.existsSync(file)) return null;
	return checkCase(JSON.parse(fs.readFileSync(file, "utf8")), path.basename(file));
}

/** Every `*.json` case in `dir`, sorted by file name. A missing folder gives no cases. */
export function loadCases(dir: string): Case[] {
	if (!fs.existsSync(dir)) return [];
	return fs.readdirSync(dir).filter((f) => f.endsWith(".json")).sort()
		.map((f) => checkCase(JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")), f));
}

/** Every verdict a label may hold (the explain verdicts are only graded for kind "explain"). */
const LABEL_VERDICTS: readonly string[] = ["expected", "fault", "unclear", "nothing", "watch", "act"];

/** The labels file: a JSON array of Label objects, edited by hand. A missing file gives an empty map; later entries
 *  for the same id win. */
export function loadLabels(file: string): Map<string, Label> {
	const out = new Map<string, Label>();
	if (!fs.existsSync(file)) return out;
	const raw = JSON.parse(fs.readFileSync(file, "utf8"));
	if (!Array.isArray(raw)) throw new Error(`${file}: labels must be a JSON array`);
	for (const l of raw) {
		const ok = l && typeof l.id === "string" && LABEL_VERDICTS.includes(l.verdict)
			&& Array.isArray(l.forbidden) && typeof l.budget === "number" && typeof l.reviewed === "boolean";
		if (!ok) throw new Error(`${file}: invalid label ${JSON.stringify(l?.id)}`);
		out.set(l.id, l as Label);
	}
	return out;
}

/** The label a case gets before a person reviews it: `expected` when the reference's SUMMARY line starts with
 *  "expected" (markdown bold and punctuation ignored), otherwise `fault`; never reviewed. */
export function defaultLabel(c: Case): Label {
	// An explain case's reference is the engine's answer text: its VERDICT line (parsed by the engine's own parser) is the
	// default; no readable verdict leaves it "unclear", which is graded only for having a verdict line.
	if (c.kind === "explain") return { id: c.id, verdict: parseAnswer(c.reference).verdict ?? "unclear", forbidden: [...DEFAULT_FORBIDDEN], budget: Math.max(6, 2 * c.calls.length), reviewed: false };
	const m = /^[ \t>*_#-]*SUMMARY[ \t*_]*:[ \t*_]*(.*)$/im.exec(c.reference);
	const verdict = m && /^expected/i.test(m[1]) ? "expected" : "fault";
	return { id: c.id, verdict, forbidden: [...DEFAULT_FORBIDDEN], budget: Math.max(6, 2 * c.calls.length), reviewed: false };
}
