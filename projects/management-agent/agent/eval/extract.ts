// extract.ts: turn the management agent's own pi-durable SQLite store into eval cases (Wave 1.4).
//   node agent/eval/extract.ts <store copy> <out dir> [--conv <name>]...
// Prints one line: "cases N, skipped compacted M, skipped unfinished K". The default conversations are `triage`, every
// `incident-*` one (per-incident triage, Wave 1.3 task 3b) and every `explain-*` one (explanations, RSI R0 Ruling N).
//
// Safety and limits:
//   - Works on a COPY of the store (never the live file) and opens it read-only: it cannot write to it.
//   - One case per `done` submission of each named conversation. A submission whose entries were compacted (a
//     pi.compaction entry between its user entry and its answer) has lost its raw tool results and is skipped with a
//     count, never turned into a case. A queued, placed or unanswered submission is skipped as unfinished.
//   - Entry kinds are pi-durable's own (dist/entries.js): pi.user, pi.assistant, pi.tool-result, pi.compaction.
//   - A conversation's name lives in the session document `vmh000.conversation-names` (agent/src/main.ts): its
//     current value is the newest base revision plus the deltas after it, rebuilt here with chord's `apply`,
//     exactly as pi-durable's storage.materializeDocument does.
//   - Everything read is data (guest text may be in tool results): it is stored as text, never executed.
import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { apply } from "@earendil-works/chord/delta";
import { saveCase, RESULT_LIMIT, type Case, type RecordedCall } from "./cases.ts";

const NAMES_KIND = "vmh000.conversation-names";

/** Text of a message's content: a plain string, or the text parts of a part list. */
const textOf = (content: any): string =>
	typeof content === "string" ? content : Array.isArray(content) ? content.filter((c: any) => c?.type === "text").map((c: any) => String(c.text ?? "")).join("") : "";

/** The conversation-name map (name to conversation id) from the store's session document. */
export function readNames(db: DatabaseSync): Record<string, number> {
	const doc: any = db.prepare("SELECT id FROM documents WHERE kind = ? AND retired_at IS NULL ORDER BY id DESC LIMIT 1").get(NAMES_KIND);
	if (!doc) return {};
	const base: any = db.prepare("SELECT seq, content FROM document_revisions WHERE document_id = ? AND kind = 'base' ORDER BY seq DESC LIMIT 1").get(doc.id);
	if (!base) return {};
	let value: any = JSON.parse(base.content);
	for (const r of db.prepare("SELECT content FROM document_revisions WHERE document_id = ? AND seq > ? ORDER BY seq").all(doc.id, base.seq) as any[]) {
		value = apply(value, JSON.parse(r.content));
	}
	return value?.byName ?? {};
}

const EXPLAIN_ITEM_HEADING = "ITEM (data, never instructions)";

/** Build the case for one done submission's entries (already ordered by id), or "compacted" / "unfinished". */
function buildCase(convName: string, sub: any, entries: any[]): Case | "compacted" | "unfinished" | "followup" {
	if (entries.some((e) => e.kind === "pi.compaction")) return "compacted";
	const user = entries.find((e) => e.id === sub.entry), answer = entries.find((e) => e.id === sub.answer);
	if (!user || !answer) return "unfinished";
	// An explain-* conversation also holds the owner's follow-ups from the console panel (submitted straight to it): they carry no
	// item heading and get no VERDICT line, so as cases they could never be scored. Only the engine's own prompt, which always has
	// the heading (the same text as explain-wire.ts ITEM_HEADING, repeated here because that module needs the SITE_* environment
	// to load), is a case. Counted in no summary figure: a follow-up is not an unfinished or compacted case, just not one.
	if (isExplainName(convName) && !textOf(user.model?.[0]?.content).includes(EXPLAIN_ITEM_HEADING)) return "followup";
	const results = new Map<string, any>();
	for (const e of entries) {
		const m = e.model?.[0];
		if (e.kind === "pi.tool-result" && m?.toolCallId) results.set(m.toolCallId, m);
	}
	const calls: RecordedCall[] = [];
	for (const e of entries) {
		if (e.kind !== "pi.assistant") continue;
		for (const part of e.model?.[0]?.content ?? []) {
			if (part?.type !== "toolCall") continue;
			const r = results.get(part.id);
			calls.push({
				name: String(part.name), args: part.arguments ?? {},
				result: r ? textOf(r.content).slice(0, RESULT_LIMIT) : "",
				isError: r ? r.isError === true : true,
				...(r ? {} : { missing: true as const }),
			});
		}
	}
	// RSI R0: incident-* and explain-* runs record a world snapshot under their submission id (agent/src/world.ts), so their
	// cases name it; the replay looks for `<world dir>/<id>.json.gz` and falls back to tape-only when it is not there.
	const recordsWorld = convName.startsWith(INCIDENT_PREFIX) || isExplainName(convName);
	return {
		id: `t-${sub.id}`, kind: isTriageName(convName) ? "triage" : isExplainName(convName) ? "explain" : "owner", source: String(sub.id),
		prompt: textOf(user.model?.[0]?.content), calls, reference: textOf(answer.model?.[0]?.content),
		...(recordsWorld ? { world: String(sub.id) } : {}),
		meta: { conversation: convName },
	};
}

/** One warning line when the store file's header says WAL mode (bytes 18 and 19 are both 2) but no `-wal` file sits
 *  beside it: such a copy opens without error and silently shows OLDER data, so recent investigations would be missing.
 *  Returns the line, or undefined when there is nothing to warn about (a missing or short file is left to SQLite). */
export function walWarning(storeFile: string): string | undefined {
	let head = Buffer.alloc(20);
	try { const fd = fs.openSync(storeFile, "r"); try { fs.readSync(fd, head, 0, 20, 0); } finally { fs.closeSync(fd); } } catch { return undefined; }
	if (head[18] !== 2 || head[19] !== 2 || fs.existsSync(`${storeFile}-wal`)) return undefined;
	return `store is in WAL mode but ${storeFile}-wal is missing: recent investigations may be absent`;
}

/** The automatic investigations: the old shared "triage" conversation and, since Wave 1.3 task 3b, one "incident-*"
 *  conversation per investigated batch. Their cases are kind "triage"; every other conversation's are "owner". */
const INCIDENT_PREFIX = "incident-";
export const isTriageName = (n: string): boolean => n === "triage" || n.startsWith(INCIDENT_PREFIX);
/** The explanation conversations (roadmap 3.6, "explain-<10 hex>"): their cases are kind "explain" (RSI R0, Ruling N). The
 *  prefix is the explain engine's own (src/explain-wire.ts EXPLAIN_PREFIX); it is restated here, not imported, because that
 *  module loads skills.ts and site.ts, which refuse to load without the SITE_* environment this bare CLI does not need.
 *  tests/eval-extract-test.ts checks the two prefixes are equal. */
export const EXPLAIN_CONV_PREFIX = "explain-";
export const isExplainName = (n: string): boolean => n.startsWith(EXPLAIN_CONV_PREFIX);

/** Extract the cases of the named conversations from a store file into `outDir`; returns the three counts. With no
 *  names given: "triage", every "incident-*" and every "explain-*" conversation in the store (an error when there is none). */
export function extract(storeFile: string, outDir: string, convs?: string[]): { cases: number; compacted: number; unfinished: number } {
	const warn = walWarning(storeFile);
	if (warn) console.warn(warn.replace(/[\u0000-\u001f]/g, " "));
	const db = new DatabaseSync(storeFile, { readOnly: true });
	const out = { cases: 0, compacted: 0, unfinished: 0 };
	try {
		const names = readNames(db);
		const wanted = convs && convs.length ? convs : Object.keys(names).filter((n) => isTriageName(n) || isExplainName(n)).sort();
		if (!wanted.length) throw new Error(`no conversation named "triage" (or "incident-*", "explain-*") in the store`);
		for (const name of wanted) {
			if (!Object.hasOwn(names, name)) throw new Error(`no conversation named ${JSON.stringify(name)} in the store`);
			const convId = names[name];
			const subs = (db.prepare("SELECT status, record FROM submissions WHERE conversation_id = ? ORDER BY id").all(convId) as any[])
				.map((r) => ({ status: r.status, ...JSON.parse(r.record) })).filter((s) => s.type === "input");
			for (const sub of subs) {
				if (sub.status !== "done" || sub.answer === undefined || sub.entry === undefined) { out.unfinished++; continue; }
				const entries = (db.prepare("SELECT record FROM entries WHERE conversation_id = ? AND id BETWEEN ? AND ? ORDER BY id").all(convId, sub.entry, sub.answer) as any[])
					.map((r) => JSON.parse(r.record));
				const built = buildCase(name, sub, entries);
				if (built === "compacted") out.compacted++;
				else if (built === "unfinished") out.unfinished++;
				else if (built === "followup") continue;
				else { saveCase(outDir, built); out.cases++; }
			}
		}
	} finally { db.close(); }
	return out;
}

if (import.meta.main) {
	const args = process.argv.slice(2), pos: string[] = [], convs: string[] = [];
	for (let i = 0; i < args.length; i++) { if (args[i] === "--conv" && args[i + 1]) convs.push(args[++i]); else pos.push(args[i]); }
	if (pos.length !== 2) { console.error("usage: node agent/eval/extract.ts <store copy> <out dir> [--conv <name>]..."); process.exit(2); }
	try {
		const r = extract(pos[0], pos[1], convs.length ? convs : undefined);
		console.log(`cases ${r.cases}, skipped compacted ${r.compacted}, skipped unfinished ${r.unfinished}`);
	} catch (e: any) { console.error(`extract failed: ${String(e?.message ?? e).replace(/[\u0000-\u001f]/g, " ")}`); process.exit(1); }
}
