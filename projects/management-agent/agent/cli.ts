// cli.ts: talk to the vmh000 management agent from the Mac (a person, or Claude Code before the MCP
// endpoint exists in phase 6). Reads AGENT_API_TOKEN from the Keychain (service vmh000-xcpng) itself;
// the token is never printed or put on a command line.
//
// Usage: node cli.ts status
//        node cli.ts ask [--conv NAME] [--wait SECONDS] [--id REQUEST_ID] "question"
//        node cli.ts sub SUBMISSION_ID [--wait SECONDS]
//        node cli.ts entries [--conv NAME] [--after ENTRY_ID] [--limit N]
//        node cli.ts ui        sign in to the web console (one-time code, opens the browser)
//        node cli.ts watch [--items N]       standing duties' status and the newest reports (phase 4b)
//        node cli.ts approvals             plans waiting for the owner, and recent decisions (phase 5)
//        node cli.ts activity VM [--n N]   a VM's activity log: every change made on it, who approved it (phase 10)
//        node cli.ts availability [VM] [--days 7|30]   outage history figures per VM: % up, minutes down (planned / unplanned /
//                                          unexplained), open and last outage with cause (roadmap 2.5)
//        node cli.ts arc-gaps [--from ISO] [--to ISO] [--csv]   the Azure Arc gap ledger (roadmap 2.6); --csv prints the CSV text
//        node cli.ts restores              restore proofs (roadmap 2.7): per long-lived VM the last proof, RPO, RTO split, last run,
//                                          RTO history; the next test; restore copies left behind (facts only, no reason text)
//        node cli.ts bios                  BIOS cooling (roadmap 2.2, host_bios): the active and pending value, the catalogue and its
//                                          back-out rule, a running experiment, today's latest start, the last experiments with
//                                          the broker's verdict (facts only, no notes)
//        node cli.ts audit                 the broker's signed audit trail (roadmap 3.2): head, record count, whether it appends,
//                                          the last records (plan, verb, outcome, how approved: passkey, policy, none, unproven, refused)
//        node cli.ts audit verify          verify the WHOLE chain here on the Mac, from the files (not through the broker): every
//                                          hash, prev and broker signature, every owner passkey approval against the passkey store,
//                                          and every anchor in LOG.md; prints OK with the head and counts, or the first failing seq
//                                          and why; exit 0 only when it verifies (reads no Keychain item and asks no server)
//        node cli.ts memory [list|show ID|drafts]   the confirmed incident memory (roadmap 3.3): one line per current entry
//                                          (id, author, date, title), one entry in full (title, cause, fix, plans, refs,
//                                          match), or how many drafts wait for the owner's Touch ID on the broker page (read only)
//        node cli.ts stop PLAN_ID          the owner's Stop of a running host_maintenance cycle or host_bios experiment (no Touch
//                                          ID: it only stops; a BIOS experiment in its watch backs out, in its back-out refuses)
//        node cli.ts deny PLAN_ID [reason] deny a waiting plan (approving needs the owner's Touch ID in the
//                                          broker window, http://localhost:8471/approve/<plan id>; nothing on the command line can approve)
//        node cli.ts reports [ID]          incident reports (roadmap 2.3): the list, or one report (facts, then the cause
//                                          labelled "cause (probably)"); guest-derived text is printed as its length only
//        node cli.ts digest [--daily|--weekly] [--since ISO]   the digest (roadmap 2.4 + 2.8): without a flag the live view since
//                                          the session's last look (shared with agent_digest), else the last 24 h; --daily /
//                                          --weekly the latest stored one; --since from that time (at most 30 days back)
//        node cli.ts decision add DATE TEXT | done ID | list   the owner's dated decisions (digest ambition 5): written ONLY here,
//                                          into decisions.json in the agent's volume (DATE an ISO date such as 2026-12-15); the
//                                          digest lists those overdue and due within 7 days
//        node cli.ts explain KEY           "Explain this" (roadmap 3.6): asks the agent to explain an item by its key (feed:<12 hex>,
//                                          unusual:<series>:<up|down>:<start ms>, rise:<ms>:<trend:ctrl|trend:inlet>; the keys the console
//                                          and `explain list` show) and waits (every 3 s, up to 10 minutes), then prints verdict, cause and
//                                          evidence as plain text; a run still going after 10 minutes is left running and exits 0 with a note
//        node cli.ts explain list [--since ISO]      the kept and running explanations (key, status, verdict, time, rating)
//        node cli.ts explain rate KEY right|wrong [NOTE]   the owner's judgement of an answer (the console's Right / Wrong)
//        node cli.ts explain export-cases DIR [--replace]   the rated explanations as an eval case set of their own (roadmap 3.4); DIR must be a
//                                          folder inside ~/.local/share/vmh000-xcpng/eval/ (anything else, symlinks included, is refused);
//                                          a folder whose cases/ already holds cases is refused unless --replace (removes cases/*.json first)
//        node cli.ts ledger [ack|fixed ID] the recurring-alert ledger (roadmap 0.5); ack/fixed are notes in the
//                                          agent's store (a repeat stays quiet / a return is investigated again),
//                                          never a change on the host
//        node cli.ts eval status|queue|label|spot-check|packet|trials   (RSI R0, Task 7; local files only, no agent and no Keychain; each
//                                          refuses an eval folder that is not mode 700)
//                                          trials (RSI R1 Task 14): eval/trials/latest.json read exactly as the broker reads it (only
//                                          after its night's done marker; refused for a bad shape or an unknown scorer version): the
//                                          verdict per lesson id, open cases and effect, "origin unknown" marked, sealed cases as a
//                                          COUNT only (never a sealed verdict); older than 8 days every verdict reads "untested (stale)"
//                                          status: one line per figure; queue: the cases waiting to join an epoch, uncertain ones first;
//                                          label ID VERDICT [--forbid PHRASE]... [--budget N] [--note TEXT]: Claude Code's first-pass label
//                                          (stamped reviewed_by claude-code; a triage or owner case takes expected|fault|unclear, an
//                                          explanation nothing|watch|act; never over the owner's label); spot-check: the OWNER reviews
//                                          the cases marked for them, one at a time, on the full case; packet ID: write the scrubbed
//                                          review packet (needs the SITE_* environment)
// Env:   AGENT_URL (default http://localhost:8470)
//
// Terminal safety (audit finding F03, 2026-12-01): much of what this tool prints was written by someone else:
// journal lines and ssh errors from guests (the log sweep's feed items), tool output from sandboxes, model
// answers. Printed raw, a control character in them reaches the terminal (ESC sequences can move the cursor
// and erase lines) and an embedded newline makes one feed item print as several lines that look like real
// items. So every print goes through out()/err(), and every server-supplied string through one of two
// encoders below: oneLine() for records (a feed item, a status line, a plan line, a tool result), which
// shows EVERY control character, line breaks included, as a visible \uXXXX escape; block() for multi-line
// text (an answer, pretty JSON), which keeps LF and TAB only. The escape form is JSON's own, so the JSON
// that `status` prints stays valid JSON with the same meaning (set-model.sh parses it).
//
// The module can be imported without side effects (tests/cli-test.ts does): the Keychain is read only when a
// request is actually made, and the commands run only when this file is the program node was started with.
import { execFileSync } from "node:child_process";
// Task 6b: the decision rules shared with the agent (pure module, imports only types beyond reports-insight; no side effects).
import { DECISION_ID_RE, DECISION_TEXT_MAX, isoDateOk } from "./src/digest-extra.ts";
// Roadmap 2.7: the field-by-field reading of /v1/restores shared with the agent (pure module; no side effects).
import { localTime, restoresFacts, UNAVAILABLE } from "./src/restores-view.ts";
// Roadmap 2.2: the field-by-field reading of /v1/bios shared with the agent (pure module; no side effects).
import { biosFacts, outcomeWords, PHASE_WORDS, UNAVAILABLE as BIOS_UNAVAILABLE } from "./src/bios-view.ts";
// Roadmap 3.2: the audit trail's view shared with the agent (pure module; imports nothing from broker/).
// Roadmap 3.3: the incident memory's view shared with the agent (pure module; no side effects).
import { MEMORY_APPROVE, MEMORY_ID_RE, memoryFacts, UNAVAILABLE as MEMORY_UNAVAILABLE, type MemoryEntryView } from "./src/memory-view.ts";
import { approvalFailureWords, auditFacts, BROKER_APPROVE, howText, INTACT_WORDS, memoryWhat, UNAVAILABLE as AUDIT_UNAVAILABLE, verifyText } from "./src/audit-view.ts";
// Roadmap 3.6: the key judge, the eval-case shape of a rated explanation, and the eval harness's own case writer (all pure of
// side effects on import: explain.ts and eval/cases.ts only define functions).
import { parseKey, toEvalLabel, type Explanation } from "./src/explain.ts";
// RSI R0 Task 7: the eval review commands read and write local files only (never the agent, never the Keychain).
import { evalDirCheck, findCase, labelCase, oneLineText, queueLines, readLabels, runSpotCheck, statusLines } from "./eval/review.ts";
import { createInterface } from "node:readline";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// localhost, not 127.0.0.1: passkeys (WebAuthn) need a domain RP ID, and the session cookie is per host.
const URL_BASE = process.env.AGENT_URL ?? "http://localhost:8470";
// Read lazily and once: importing the module (the unit test) or a usage error must never touch the Keychain.
let tokenCache: string | undefined;
const token = () => (tokenCache ??= execFileSync("/usr/bin/security", ["find-generic-password", "-s", "vmh000-xcpng", "-a", "AGENT_API_TOKEN", "-w",
	join(homedir(), "Library/Keychains/login.keychain-db")], { encoding: "utf8" }).trim());

// ---- encoding for the terminal (F03) ---------------------------------------------------------------------
// C0 controls, DEL and the C1 range (U+0080-U+009F: U+009B is a one-character CSI on terminals that honour
// C1), the Unicode line and paragraph separators (some pipe readers split lines on them) and the bidirectional
// embedding/override/isolate controls and the bidi marks (they reorder what is shown without changing the bytes), and
// the zero-width characters (U+200B-U+200D, U+2060-U+2064, U+FEFF: invisible text that a reader cannot see).
const LINE_UNSAFE = /[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028\u2029\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/g;
// The same set less LF and TAB: a multi-line answer keeps its line structure and indentation, CR does not
// pass (it would let a line overwrite itself).
const BLOCK_UNSAFE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028\u2029\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/g;
const escapeChar = (c: string) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`;
/** A single-line record: no character in the result can start a new line or reach the terminal as a control. */
export const oneLine = (s: unknown) => String(s ?? "").replace(LINE_UNSAFE, escapeChar);
/** Multi-line text: LF and TAB kept, every other control shown as an escape. */
export const block = (s: unknown) => String(s ?? "").replace(BLOCK_UNSAFE, escapeChar);
// The only two writers. Callers hand them text that is already encoded (or fixed text of this file).
const out = (text: string) => { process.stdout.write(`${text}\n`); };
const err = (text: string) => { process.stderr.write(`${text}\n`); };

// ---- formatting (pure: each returns exactly the text that is printed, so the unit test can check it) ------
/** `ask`/`sub`/`status`: the answer (multi-line) and its submission line, or the reply as pretty JSON. */
export function formatShow(j: any): { stdout: string; stderr?: string } {
	if (j.answer !== undefined) return { stdout: block(j.answer), stderr: oneLine(`[submission ${j.submission_id}, ${j.status}]`) };
	// JSON.stringify escapes C0 but passes DEL, C1 and U+2028/9 through raw: block() turns those into the
	// equivalent JSON escapes, so the output is still the same JSON.
	return { stdout: block(JSON.stringify(j, null, 2)) };
}
/** `entries`: one record per entry. A message's text may span lines; its continuation lines are indented by two
 *  spaces, so no line of a message can look like the "#ID role" header of another entry. */
export function formatEntries(entries: any[]): string[] {
	return entries.map((e: any) => {
		const head = `#${e.id} ${e.role ?? e.kind}`;
		if (e.tool_calls) return oneLine(`${head} calls ${e.tool_calls.map((c: any) => `${c.name}(${JSON.stringify(c.arguments)})`).join(", ")}`);
		if (e.role === "toolResult") return oneLine(`${head} ${e.tool}${e.is_error ? " ERROR" : ""}: ${String(e.text ?? "").slice(0, 160).replace(/\s+/g, " ")}`);
		if (e.text) return `${oneLine(head)}: ${block(e.text).replace(/\n/g, "\n  ")}`;
		return oneLine(head);
	});
}
/** `watch`: one line per duty, then one record line per feed item (a duty's item can never print as two lines). W0.6: the
 *  one exception is a triage report, whose SUMMARY / EVIDENCE / CAUSE / ACTION lines are kept as real lines (oneLine showed
 *  them as a literal \u000a): its first line is the record line, every further line is INDENTED (so it can never pass for a
 *  feed item, which starts with a date) and escaped by block() (TAB kept, every other control shown as \uXXXX). A status
 *  row marked pending (a duty with nothing to judge yet) shows "pending", not ok. */
export function formatWatch(j: any): string[] {
	const lines = Object.entries<any>(j.status).sort().map(([n, s]) =>
		oneLine(`${n.padEnd(9)} ${s.pending ? "pending  " : s.ok ? "ok       " : "ATTENTION"} last ${String(s.last ?? "").slice(11, 16)}Z next ${String(s.next ?? "").slice(0, 16).replace("T", " ")}Z  ${s.summary}`));
	const item = (i: any) => {
		const head = `${String(i.at ?? "").slice(0, 16).replace("T", " ")}Z ${i.duty} ${i.level}: `;
		if (i.duty !== "triage") return oneLine(`${head}${i.text}`);
		const [first, ...rest] = String(i.text ?? "").split("\n");
		return [oneLine(`${head}${first}`), ...rest.map((l) => `    ${block(l)}`)].join("\n");
	};
	if (j.items.length) lines.push("reports (newest first):", ...j.items.map(item));
	return lines;
}
// ---- explain (roadmap 3.6) ------------------------------------------------------------------------------------
// Everything in an explanation was written by the local model from an item that may quote a guest's journal: every string goes
// through oneLine() (one record per line) or block() (the cause may span lines), never raw (finding F03).
/** `explain KEY` / one answer: verdict, cause and evidence as plain text. The first line names the key and the status. */
export function formatExplain(st: any): string[] {
	const head = oneLine(`${st?.key ?? "?"}  ${st?.status ?? "unknown"}${st?.by === "pre" ? "  (explained before you asked)" : ""}`);
	const lines = [head];
	if (st?.status === "queued") lines.push(oneLine(`waiting: position ${st.position ?? "?"} of ${st.waiting ?? "?"}`));
	if (st?.status === "failed") lines.push(oneLine(`failed: ${st.reason ?? "explain again"}`));
	if (st?.status === "late") lines.push(oneLine("still working: late (over 15 minutes); it is given up at 45"));
	const e = st?.explanation;
	if (e) {
		if (st.status !== "kept") lines.push(oneLine(`an earlier answer, from ${e.at ?? "?"}:`));
		lines.push(oneLine(`verdict: ${e.verdict ?? "none (the reply had no verdict word)"}`));
		if (e.stale) lines.push(oneLine(`may be out of date: ${e.stale}`));
		if (Array.isArray(e.flags) && e.flags.length) lines.push(oneLine(`flags: ${e.flags.join(", ")}`));
		lines.push(...block(`cause: ${e.cause || "not given"}`).split("\n").map((l, i) => (i === 0 ? l : `  ${l}`)));
		if (Array.isArray(e.evidence) && e.evidence.length) {
			lines.push("evidence:");
			for (const v of e.evidence) lines.push(oneLine(`  - ${v.text}${v.ref ? ` [${v.ref}]` : ""}${v.ref && !v.ok ? " (not found in what the agent was given)" : ""}`));
		}
		if (e.next) lines.push(oneLine(`next: ${e.next}`));
		if (e.rating) lines.push(oneLine(`your rating: ${e.rating}${e.rating_note ? ` (${e.rating_note})` : ""}`));
		if (e.verdict === null && e.raw) lines.push(...block(`unparsed reply: ${e.raw}`).split("\n").map((l, i) => (i === 0 ? l : `  ${l}`)));
	}
	return lines;
}
/** `explain list`: one line per explanation. */
export function formatExplainList(j: any): string[] {
	const rows: any[] = Array.isArray(j?.explanations) ? j.explanations : [];
	if (!rows.length) return ["no explanations kept"];
	return rows.map((r) => oneLine(`${r.key}  ${String(r.status).padEnd(7)} ${String(r.verdict ?? "-").padEnd(7)} ${String(r.at ?? "").slice(0, 16).replace("T", " ")}Z${r.rating ? `  rated ${r.rating}` : ""}${r.pre ? "  (before asked)" : ""}${r.stale ? "  (may be out of date)" : ""}${Array.isArray(r.flags) && r.flags.length ? `  [${r.flags.join(", ")}]` : ""}`));
}
/** Poll seconds and the overall wait for `explain KEY`: every 3 s, up to 10 minutes. */
export const EXPLAIN_POLL_MS = 3000, EXPLAIN_WAIT_MS = 600_000;
/** Wait for an explanation: `first` is the reply to the request; while it is queued, working or late it is polled with `get`
 *  every EXPLAIN_POLL_MS (an injected `sleep`, so the test needs no clock) until `waitMs` has been spent in polls. Returns the
 *  last status and whether the wait ran out. One progress line per poll through `progress`. */
export async function pollExplain(first: any, get: () => Promise<any>, sleep: (ms: number) => Promise<void>, progress: (line: string) => void, waitMs = EXPLAIN_WAIT_MS, pollMs = EXPLAIN_POLL_MS): Promise<{ status: any; timedOut: boolean }> {
	let st = first, spent = 0;
	const running = (s: any) => s?.status === "queued" || s?.status === "working" || s?.status === "late";
	while (running(st)) {
		if (spent >= waitMs) return { status: st, timedOut: true };
		progress(oneLine(st.status === "queued" ? `… waiting (position ${st.position ?? "?"} of ${st.waiting ?? "?"})` : `… still working (${Math.round(spent / 1000)} s)`));
		await sleep(pollMs); spent += pollMs;
		st = await get();
	}
	return { status: st, timedOut: false };
}
/** The only folder `export-cases` may write below (the eval harness's own, mode 700: cases hold site data). */
export const EVAL_BASE = join(homedir(), ".local", "share", "vmh000-xcpng", "eval");
/** Resolve `p` as realpath would, but for a path that does not exist yet: the longest existing ancestor is resolved through its
 *  symlinks and the rest appended. A path that exists as a SYMLINK is followed by realpath, so a link out of the eval folder
 *  shows its true target here. */
function realResolve(p: string): string {
	let cur = resolve(p); const rest: string[] = [];
	while (true) {
		let present = true;
		try { lstatSync(cur); } catch { present = false; }
		if (present) return join(realpathSync(cur), ...rest.reverse());
		const up = dirname(cur);
		if (up === cur) return join(cur, ...rest.reverse());
		rest.push(basename(cur)); cur = up;
	}
}
/** The export folder's real path when it is strictly inside the eval folder, else a refusal line. Both sides are resolved through
 *  symlinks (a link inside the folder that points out is refused, and so is one that points in from outside, since the path as
 *  typed must lie inside after resolving). Not race-free (a link made between this check and the write); the folder is the
 *  owner's own and the command is theirs. */
export function exportDirCheck(dir: string | undefined, base = EVAL_BASE): { ok: true; dir: string } | { ok: false; why: string } {
	if (!dir || /[\u0000-\u001f\u007f]/.test(dir)) return { ok: false, why: "a folder is needed" };
	const real = realResolve(isAbsolute(dir) ? dir : resolve(dir)), root = realResolve(base);
	const rel = relative(root, real);
	if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return { ok: false, why: `refused: the folder must be inside ${base} (a folder of its own, not that folder itself)` };
	return { ok: true, dir: real };
}
/** How many *.json files `<dir>/cases` holds (0 when it does not exist): an earlier export's cases. */
export function casesHeld(dir: string): number {
	try { return readdirSync(join(dir, "cases")).filter((f) => f.endsWith(".json")).length; } catch { return 0; }
}
/** Write the owner's ratings of explanations as eval LABELS (RSI R0, Ruling N): `<dir>/labels.json`, the harness's label file (a JSON
 *  array, mode 600, folder 700). Since R0 an explanation's CASE is no longer built here: it is extracted from the agent's store
 *  (`eval/extract.ts`, kind "explain", id `t-<submission id>`) and brought in by `eval/intake.ts`, which applies the same
 *  `toEvalLabel` to the explanations file it is given. This export is what remains for a hand-made label set: "right" gives
 *  the answer's own verdict as a reviewed owner label, "wrong" a correction (verdict `unclear`, not reviewed, never counts until a
 *  reviewer fills it). Unrated answers and answers with no recorded submission id are skipped. `cases/` is no longer written:
 *  a folder whose cases/ still holds earlier cases is refused unless `replace` (which removes only cases/*.json), as before.
 *  Returns how many labels were written. `explanations` are kept answers (the caller fetched them). */
export function exportCases(dir: string, explanations: Explanation[], opts: { replace?: boolean } = {}): { written: number; skipped: number } {
	// I9 (final fix wave): a folder whose cases/ already holds cases is refused (the old cases would stay with no label, and the
	// harness would read them as unlabelled); `replace` removes only cases/*.json first (nothing else in the folder).
	const held = casesHeld(dir);
	if (held && !opts.replace) throw new Error(`${dir}/cases already holds ${held} case file(s): export with --replace, or into a new folder`);
	if (held) for (const f of readdirSync(join(dir, "cases"))) if (f.endsWith(".json")) rmSync(join(dir, "cases", f), { force: true });
	const labels: object[] = []; let skipped = 0;
	for (const e of explanations) {
		const l = e ? toEvalLabel(e) : null;
		if (l) labels.push(l); else skipped++;
	}
	mkdirSync(dir, { recursive: true, mode: 0o700 }); chmodSync(dir, 0o700);
	const file = join(dir, "labels.json");
	writeFileSync(file, `${JSON.stringify(labels, null, 2)}\n`, { mode: 0o600 }); chmodSync(file, 0o600);
	return { written: labels.length, skipped };
}

/** `approvals`: one line per plan (the summary is the broker's text, which quotes agent-supplied arguments). */
export function formatApprovals(j: any): string[] {
	// Quiet hours: the broker's `starts` (pending host card) and `held` (approved, held until 09:00) texts, when present.
	const line = (p: any) => oneLine(`${p.id}  ${String(p.status).padEnd(11)} ${p.summary}${p.status === "pending" ? `  (expires ${p.expires})` : ""}`
		+ `${typeof p.starts === "string" ? `  (starts ${p.starts})` : ""}${typeof p.held === "string" ? `  (${p.held})` : ""}`);
	// Roadmap 3.2: where the owner approves (the broker window, the only place since stage 2; the console links to it).
	const lines = j.pending.length ? [`waiting for the owner (approve each in the broker window: ${BROKER_APPROVE}<plan id>):`, ...j.pending.map(line)] : ["nothing waiting for the owner"];
	// Running host plans (host_maintenance, host_guests_up, host_firmware, host_bios) are kept out of `recent` by the agent, so list them
	// here with their verb: `cli.ts stop PLAN` needs the id, and a power-off cycle can run for days.
	const running: any[] = Array.isArray(j.running) ? j.running : [];
	if (running.length) lines.push("running:", ...running.map((p) => oneLine(`${p.id}  ${String(p.status).padEnd(11)} ${p.verb}  ${p.summary}`)));
	if (j.recent.length) lines.push("recent:", ...j.recent.map(line));
	return lines;
}

/** `ledger`: one line per fingerprint (id, state, duty, scope, count, trend, last seen, pattern). The pattern and scope
 *  are duty texts that can quote guest logs: every line goes through oneLine. Exported for tests. */
export function formatLedger(j: any): string[] {
	const rows: any[] = Array.isArray(j?.entries) ? j.entries : [];
	if (!rows.length) return ["the recurring-alert ledger is empty"];
	const t = (v: any) => (typeof v === "string" && v.length >= 16 ? `${v.slice(0, 10)} ${v.slice(11, 16)}Z` : "-");
	return [oneLine("id                state        duty       count  trend    last seen          scope: pattern"),
		...rows.map((r) => oneLine(`${String(r.id).padEnd(17)} ${String(r.state).padEnd(12)} ${String(r.duty).padEnd(10)} ${String(r.count).padStart(5)}  ${String(r.trend).padEnd(8)} ${t(r.last_seen).padEnd(18)} ${r.scope}: ${r.pattern}`))];
}

/** `availability`: one block per VM (figures, then the open and last outage). Every server string goes through oneLine. The
 *  owner's CLI may show the cause text (the MCP tool and the model never get it). Exported for tests. */
export function formatAvailability(j: any): string[] {
	if (typeof j?.error === "string") return [oneLine(`availability: ${j.error}`)];
	const vms: any[] = Array.isArray(j?.vms) ? j.vms : [];
	if (!vms.length) return ["availability: no VMs with history"];
	const t = (ms: any) => (typeof ms === "number" && Number.isFinite(ms) ? `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")}Z` : "-");
	const m = (ms: any) => (typeof ms === "number" && Number.isFinite(ms) ? Math.round(ms / 60_000) : 0);
	const cause = (o: any) => `${o?.mark?.cls ?? o?.cause?.cls ?? "?"}${o?.mark ? ` (re-classed by the owner: ${o.mark.why})` : ""}, ${o?.cause?.kind ?? "?"}${o?.cause?.ref ? ` ${o.cause.ref}` : ""}${o?.cause?.text ? `: ${o.cause.text}` : ""}`;
	const lines: string[] = [];
	for (const v of vms) {
		const f = v?.figures ?? {}, d = f.downMs ?? {};
		const state = f.haltedSince ? `halted since ${t(f.haltedSince.at)} (${f.haltedSince.cls})` : typeof f.upPct === "number" ? `${f.upPct.toFixed(2)}% up` : "no figure yet";
		lines.push(oneLine(`${v?.name ?? "?"}: ${state} (${f.days ?? "?"} d)  down planned ${m(d.planned)} min / unplanned ${m(d.unplanned)} / unexplained ${m(d.unexplained)}  not watched ${m(f.notWatchedMs)} min${v?.badge ? `  [${v.badge}]` : ""}`));
		if (v?.open) lines.push(oneLine(`    open: since ${t(v.open.start)}  ${cause(v.open)}`));
		if (v?.last) lines.push(oneLine(`    last: ${t(v.last.start)} to ${t(v.last.end)} (${m((v.last.end ?? 0) - v.last.start) || 1} min)  ${cause(v.last)}`));
	}
	return lines;
}
/**
 * `restores` (roadmap 2.7): the broker's /v1/restores (through /api/view/restores) read by restores-view.ts, so only checked
 * facts are printed: the approval policy and age limit, the next test, one line per long-lived VM (last proof and its age,
 * RPO, RTO split into import / boot / shutdown, whether a boot screenshot was kept, a last run that did not pass and its step,
 * the RTO of each run, oldest first, "-" for a run without one), then each leftover copy. Exported for tests.
 */
export function formatRestores(j: any): string[] {
	let f: ReturnType<typeof restoresFacts>;
	try { f = restoresFacts(j); } catch { return ["restores: the answer was malformed"]; }
	if (f.error) return [`restores: ${UNAVAILABLE}`];
	const dur = (s: number | null) => (s === null ? "?" : s < 60 ? `${Math.round(s)} s` : s < 3600 ? `${Math.round(s / 60)} min` : `${Math.round(s / 360) / 10} h`);
	// Review M4: local 24-hour times (the Mac's zone), never a bare UTC time.
	const t = (iso: string | null) => localTime(iso);
	const lines = [`restore proofs: approval ${f.policy === "auto" ? "by policy (RESTORE_POLICY=auto)" : "by the owner"}; each long-lived VM needs a proof under ${f.max_age_days} days old`];
	const n = f.next;
	lines.push(n.state === "off" ? "next: restore tests are switched off (RESTORE_OFF)" : n.state === "card" ? `next: ${n.vm ?? "?"}, plan ${n.plan} ${n.plan_status === "pending" ? "waits for the owner's Touch ID" : `is ${n.plan_status}`}`
		: n.state === "none" || !n.vm ? "next: no long-lived VM can be proven now" : `next: ${n.vm} at ${t(n.due_at)} (${n.state === "skipped" ? "today's slot was skipped" : "scheduled"})`);
	for (const v of f.vms) {
		const ok = [...v.runs].reverse().find((r) => r.outcome === "ok");
		// Ruling M: whether the proving run kept a boot screenshot (the console shows it; the CLI never fetches or prints it).
		const parts = [v.last_ok_at ? `proven ${t(v.last_ok_at).slice(0, 10)} (${v.age_days ?? "?"} d ago)  RPO ${dur(v.rpo_s)}  RTO ${dur(v.rto_s)}${ok ? ` (import ${dur(ok.import_s)}, boot ${dur(ok.boot_s)}, shutdown ${dur(ok.shutdown_s)})` : ""}  boot screenshot: ${ok?.screenshot ? "yes (the console's Backups tab shows it)" : "none"}` : "no proof yet"];
		if (v.last_run && v.last_run.outcome !== "ok") parts.push(`last run ${v.last_run.outcome === "failed" ? `failed${v.last_run.step ? ` at step ${v.last_run.step}` : ""}` : "interrupted"} ${t(v.last_run.at).slice(0, 10)}${v.last_run.plan ? ` (plan ${v.last_run.plan})` : ""}`);
		if (v.runs.length) parts.push(`RTO history (min): ${v.runs.map((r) => (r.outcome === "ok" && r.rto_s !== null ? String(Math.round(r.rto_s / 60)) : "-")).join(", ")}`);
		lines.push(oneLine(`${v.vm}: ${parts.join("  ")}`));
	}
	for (const l of f.leftovers) lines.push(oneLine(`leftover copy ${l.uuid}${l.source ? ` of ${l.source}` : ""}${l.power_state ? `, ${l.power_state.toLowerCase()}` : ""}${l.contained ? ", contained" : ""}${l.since ? `, since ${t(l.since)}` : ""}`));
	return lines.map(oneLine);
}
/**
 * `bios` (roadmap 2.2, host_bios): the broker's /v1/bios (through /api/view/bios, the console's view) read by bios-view.ts, so
 * only checked facts are printed: the setting's active and pending value with the catalogue's values, the back-out rule, a
 * running experiment (phase, watch start, last reading), today's latest start and the cycle budget, then each experiment
 * (newest first): local start time, plan or "by hand", values, outcome, the broker's verdict VERBATIM ("verdict not recorded"
 * when it has none), the watch's peaks and the fan change. Local 24-hour times. Exported for tests.
 */
export function formatBios(j: any): string[] {
	let f: ReturnType<typeof biosFacts>;
	try { f = biosFacts(j); } catch { return ["bios: the answer was malformed"]; }
	if (f.error) return [`bios: ${BIOS_UNAVAILABLE}`];
	const t = (epochS: number | null) => (epochS === null ? "?" : localTime(new Date(epochS * 1000).toISOString()));
	const c = (v: number | null) => (v === null ? "not read" : `${v} C`);
	const lines: string[] = [];
	const cat = Object.entries(f.catalogue ?? {});
	if (!cat.length) lines.push("bios: no BIOS catalogue served now");
	for (const [setting, e] of cat) {
		lines.push(`bios: ${setting} ${f.readable ? `active ${f.active}, pending ${f.pending}` : "not readable now"}; catalogue values ${e.values.join(", ")}`);
		const r = e.backout;
		lines.push(`back-out rule: the controller at ${r.ctrl_c} C or more, or the slot sensor at ${r.slot_c} C or more, on ${r.consecutive} readings in a row, or no usable reading for ${r.blind_min} min, during a ${r.watch_min} min watch`);
	}
	const rn = f.running;
	if (!rn) lines.push("running: none");
	else {
		const last = rn.readings_tail[rn.readings_tail.length - 1];
		lines.push(`running: plan ${rn.plan} (${rn.status}) ${rn.setting ?? "?"} -> ${rn.value ?? "?"}, phase ${rn.phase ?? "unknown"}${rn.phase ? ` (${PHASE_WORDS[rn.phase]})` : ""}`
			+ `${rn.watch_started !== null ? `, watch since ${t(rn.watch_started)}` : ""}, ${rn.readings_tail.length} reading${rn.readings_tail.length === 1 ? "" : "s"}${last ? `, last controller ${c(last[1])}, slot ${c(last[2])}` : ""}`);
	}
	lines.push(`latest start today: ${f.latest_start_today ?? "not given"}; host cycle budget ${f.budget_ms === null ? "?" : `${Math.round(f.budget_ms / 60_000)} min`}`);
	if (!f.experiments.length) lines.push("experiments: none yet");
	else {
		lines.push("experiments (newest first):");
		for (const r of f.experiments) {
			// The watch's peaks: the report's when there is one, else the run's own readings (a hand run).
			const peak = (i: 1 | 2) => { const xs = r.readings.map((x) => x[i]).filter((v): v is number => v !== null); return xs.length ? Math.max(...xs) : null; };
			const pc = r.report?.watch.ctrl.peak ?? peak(1), ps = r.report?.watch.slot.peak ?? peak(2);
			const fan = r.report?.fan_delta ?? null;
			lines.push(`  ${localTime(r.started)}  ${r.by === "hand" ? "by hand" : `plan ${r.plan}`}  ${r.setting} ${r.from ?? "?"} -> ${r.to}: ${outcomeWords(r)}; `
				+ `${r.report?.verdict ? `verdict: ${r.report.verdict}` : "verdict not recorded"}; ${r.restore ? "nothing was watched" : `peaks controller ${pc === null ? "not recorded" : `${pc} C`}, slot ${ps === null ? "not recorded" : `${ps} C`}; fan change ${fan === null ? "not recorded" : `${fan > 0 ? "+" : ""}${fan} %`}`}`);
		}
	}
	return lines.map(oneLine);
}
/** `arc-gaps` (JSON form): one line per row, oldest first. Exported for tests. */
export function formatArcGaps(j: any): string[] {
	if (typeof j?.error === "string") return [oneLine(`arc-gaps: ${j.error}`)];
	const rows: any[] = Array.isArray(j?.rows) ? j.rows : [];
	if (!rows.length) return ["arc-gaps: no gaps in the range"];
	return rows.map((r) => oneLine(`${String(r.from ?? "").slice(0, 16).replace("T", " ")}Z to ${r.to ? `${String(r.to).slice(0, 16).replace("T", " ")}Z` : "still open"}  ${r.vm}  ${r.minutes} min  ${r.cls}  ${r.source}  ${r.cause}`));
}

// ---- incident reports (roadmap 2.3, Task 6): the agent's /api/view/reports and /api/view/report/<id> (src/reports-view.ts).
// Guest-derived text (alert texts, autopilot/guard/hardware action lines, iLO lines, outage causes) is printed as its LENGTH
// only, as agent_reports does (the brief's rule for this command; the console shows the text itself). Kept cause lines (model
// output, fact-checked in code), the spoken line, the next-step line and dropped-line reasons (fixed words) are printed,
// each through oneLine. The dropped cause lines' text never reaches the CLI (the agent does not serve it).
/** A time as Intersect writes it in the console ("2026.12.12 19:18", UTC), or "-". */
const repTime = (v: unknown) => (typeof v === "string" && v.length >= 16 ? v.slice(0, 16).replace("T", " ").replace(/-/g, ".") : "-");
const repScope = (s: unknown) => (s === "host" ? "host" : Array.isArray(s) ? (s.length ? s.join(", ") : "no VMs") : "?");
const chars = (s: unknown) => `(${typeof s === "string" ? s.length : 0} chars)`;
/** `reports`: a mode line, then one line per report (open first). Exported for tests. */
export function formatReports(j: any): string[] {
	if (typeof j?.error === "string") return [oneLine(`reports: ${j.error}`)];
	const rows: any[] = Array.isArray(j?.reports) ? j.reports : [];
	if (!rows.length) return [oneLine(`reports: mode ${j?.mode ?? "?"}, no reports`)];
	return [oneLine(`reports: mode ${j?.mode ?? "?"}, ${rows.length} report${rows.length === 1 ? "" : "s"} (open first, then newest)`),
		...rows.map((r) => oneLine(`${r.id}  ${r.status}  ${r.kind}  ${repScope(r.scope)}  opened ${repTime(r.opened)}  ${typeof r.minutes === "number" ? `${r.minutes} min` : "still open"}  ${r.alerts ?? 0} alerts  guests down ${typeof r.guestsDown === "number" ? r.guestsDown : "unknown"}${r.knownPattern ? "  known pattern" : ""}`))];
}
/** `reports ID`: the head, the spoken line, the facts, then the cause ("cause (probably)"), memory and next step. Exported for tests. */
export function formatReport(d: any): string[] {
	if (typeof d?.error === "string") return [oneLine(`reports: ${d.error}`)];
	const L: string[] = [];
	const add = (t: string) => L.push(oneLine(t));
	add(`${d?.id}  ${d?.status}  ${d?.kind}  scope ${repScope(d?.scope)}${d?.knownPattern ? "  known pattern" : ""}`);
	add(`opened ${repTime(d?.opened)}  ${d?.closed ? `closed ${repTime(d.closed)} (${d.minutes ?? "?"} min)` : "still open"}  ${d?.alerts ?? 0} alerts`);
	if (d?.spoken) add(`spoken: ${d.spoken}`);
	const items: any[] = Array.isArray(d?.items) ? d.items : [];
	const f = d?.facts && typeof d.facts === "object" ? d.facts : null;
	add(`facts${f ? ` (${repTime(f.span?.from)} to ${repTime(f.span?.to)})${f.complete ? "" : `, facts incomplete: ${(Array.isArray(f.missing) ? f.missing : []).join(", ") || "?"}`}` : ": none yet (built when the report closes)"}`);
	add(`  alerts and recoveries: ${items.length} kept${d?.itemsDropped ? `, ${d.itemsDropped} more not kept` : ""}`);
	for (const i of items) add(`  ${repTime(i.at)}  ${i.duty} ${i.level}${i.scope ? ` ${i.scope}` : ""} ${chars(i.text)}`);
	if (f) {
		for (const p of Array.isArray(f.plans) ? f.plans : []) add(`  plan: ${p.id} ${p.verb} ${p.status} ${repTime(p.at)}${p.vm ? ` ${p.vm}` : ""}`);
		for (const a of Array.isArray(f.actions) ? f.actions : []) add(`  action: ${repTime(a.at)} ${a.source} ${chars(a.text)}`);
		for (const a of Array.isArray(f.iloLines) ? f.iloLines : []) add(`  iLO: ${repTime(a.at)} ${a.log} ${chars(a.text)}`);
		for (const t of Array.isArray(f.temps) ? f.temps : []) add(`  temperature: ${t.series} ${t.min} to ${t.max} C`);
		for (const o of Array.isArray(f.outages) ? f.outages : []) add(`  outage: ${o.vm} ${repTime(o.from)} to ${o.to ? repTime(o.to) : "still down"} ${o.minutes} min ${o.cls}, cause ${chars(o.cause)}`);
		const gd: any[] = Array.isArray(f.guestsDown) ? f.guestsDown.filter((g: any) => g?.minutes > 0) : [];
		add(`  guests down: ${!f.complete ? "unknown (facts incomplete)" : gd.length ? gd.map((g) => `${g.vm} down ${g.minutes} min`).join(", ") : "none"}`);
	}
	const c = d?.cause ?? {};
	add("cause (probably):");
	const lines: any[] = Array.isArray(c.lines) ? c.lines : [];
	if (lines.length) for (const l of lines) add(`  ${l}`); else add(`  none${d?.status === "closed" ? "" : " yet"}`);
	if (c.dropped > 0) add(`  ${c.dropped} cause line${c.dropped === 1 ? "" : "s"} dropped${Array.isArray(c.why) && c.why.length ? `: ${c.why.join("; ")}` : ""}`);
	const m = d?.memory;
	if (m) add(`memory: ${m.seen ? `seen before ${m.seen} time${m.seen === 1 ? "" : "s"}` : "not seen before"}${m.last ? `, last ${repTime(m.last.at)} (${m.last.minutes ?? "?"} min, resolved by ${m.last.resolvedBy ?? "?"})${m.last.cause ? `, cause then (probably): ${m.last.cause}` : ""}` : ""}${m.knownPattern ? ", known pattern" : ""}`);
	// Roadmap 3.3: the confirmed memory entries the triage answer cited (ids and fixed words; read them with cli.ts memory show ID).
	const mc = Array.isArray(d?.memoryCited) ? d.memoryCited.filter((c: any) => typeof c?.id === "string" && MEMORY_ID_RE.test(c.id) && (c.how === "matches" || c.how === "contradicts")) : [];
	if (mc.length) add(`memory cited: ${mc.map((c: any) => `${c.how} ${c.id}`).join(", ")} (cli.ts memory show ID)`);
	if (d?.next?.line) add(`next step: ${d.next.line}${d.next.verb ? ` [${d.next.verb}: the agent can propose it; the owner approves with Touch ID]` : ""}`);
	return L;
}

// ---- daily and weekly digest (roadmap 2.4 + 2.8, Task 5): the agent's /api/view/digest (src/digest-view.ts digestConsoleView).
// Printed like agent_digest (spec "Session start": "prints the same in text"): the section lines whole (code-built from broker
// facts, ruling C), the model's summary lines as their LENGTHS only (the console shows their text). Every line through oneLine.
const HEADLINE_WORDS: [string, string][] = [["incidents_opened", "incidents opened"], ["incidents_closed", "closed"], ["serious", "serious"], ["approvals_waiting", "approvals waiting"], ["due_soon", "due soon"]];
/** `digest`: the label and window, the note, the spoken line, the counts (null as "unknown"), the summary as lengths, then
 *  every section in the order the agent sent them, under its | LABEL. Exported for tests. */
export function formatDigest(j: any): string[] {
	if (j?.mode === "off") return [oneLine("digest: off (AGENT_DIGEST=off in model.conf)")];
	if (typeof j?.error === "string") return [oneLine(`digest: ${j.error}`)];
	if (typeof j?.note === "string" && !Array.isArray(j?.sections)) return [oneLine(`digest: ${j.note}`)];
	const L: string[] = [], add = (t: string) => L.push(oneLine(t));
	add(`digest: ${j?.label ?? "?"}${j?.window?.local_to ? ` (to ${j.window.local_to})` : ""}`);
	if (j?.note) add(`note: ${j.note}`);
	if (j?.spoken) add(`spoken: ${j.spoken}`);
	const h = j?.headline ?? {};
	add(`counts: ${HEADLINE_WORDS.map(([k, w]) => `${w} ${typeof h[k] === "number" ? h[k] : "unknown"}`).join(", ")}`);
	const s = j?.summary;
	// Task 6b, ambition 7: the session's "start here" list (code-built, at most three), first after the counts.
	if (Array.isArray(j?.start_here)) j.start_here.slice(0, 3).forEach((t: unknown, i: number) => add(`start here: ${i + 1}. ${String(t)}`));
	if (s && Array.isArray(s.lines)) {
		const d = s.dropped?.count ?? 0;
		add(`summary: ${s.lines.length} line${s.lines.length === 1 ? "" : "s"}${s.lines.length ? ` (${s.lines.map((l: unknown) => String(l).length).join(", ")} characters; text in the console)` : ""}${d ? `; ${d} dropped${Array.isArray(s.dropped?.reasons) && s.dropped.reasons.length ? `: ${s.dropped.reasons.join("; ")}` : ""}` : ""}`);
	} else add(`summary: none${j?.kind === "since" ? " (the live view never asks the model)" : ""}`);
	for (const sec of Array.isArray(j?.sections) ? j.sections : []) {
		add(`| ${String(sec?.label ?? sec?.key ?? "?").toUpperCase()}`);
		for (const l of Array.isArray(sec?.lines) ? sec.lines : []) add(`  ${l?.mark ? `[${l.mark}] ` : ""}${typeof l === "string" ? l : l?.text ?? ""}`);
		if (sec?.note) add(`  (${sec.note})`);
	}
	return L;
}
/** The request path for `digest [--daily|--weekly] [--since ISO]`, or a usage error. Exported for tests. */
export function digestPath(args: string[]): string | { usage: string } {
	const usage = { usage: "usage: cli.ts digest [--daily | --weekly] [--since ISO]   (--since only for the live view; an ISO time such as 2026-12-11T09:00:00Z)" };
	let kind = "since", since: string | undefined, kinds = 0;
	for (let i = 0; i < args.length; i++) {
		if (args[i] === "--daily" || args[i] === "--weekly") { kind = args[i].slice(2); kinds++; }
		else if (args[i] === "--since" && since === undefined && i + 1 < args.length) since = args[++i];
		else return usage;
	}
	// The same strict ISO shape the agent accepts (ui.ts ISO_8601); checked here so a typo makes no request.
	if (kinds > 1 || (since !== undefined && (kinds || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/.test(since) || !Number.isFinite(Date.parse(since))))) return usage;
	return `/api/view/digest?kind=${kind}${since !== undefined ? `&since=${encodeURIComponent(since)}` : ""}`;
}

// ---- the owner's decisions (Task 6b, ambition 5): decisions.json in the agent volume, written only through this command (the
// agent's POST routes take the bearer token alone). The date and id are checked here as the agent checks them, so a typo is a
// usage error (exit 2) that makes no request; the agent checks again.
const DECISION_USAGE = "usage: cli.ts decision add DATE TEXT | done ID | list   (DATE an ISO date such as 2026-12-15; ID from cli.ts decision list)";
/** The request for `decision …`, or a usage error. Exported for tests. */
export function decisionRequest(args: string[]): { method: "GET" | "POST"; path: string; body?: { due: string; text: string } } | { usage: string } {
	const [act, ...rest] = args;
	if (act === undefined || (act === "list" && !rest.length)) return { method: "GET", path: "/api/decisions" };
	if (act === "add") {
		const [due, ...words] = rest, text = words.join(" ").trim();
		if (!isoDateOk(due)) return { usage: `decision add: the date must be an ISO date such as 2026-12-15 (got ${oneLine(String(due ?? "nothing"))}); ${DECISION_USAGE}` };
		if (!text || text.length > DECISION_TEXT_MAX) return { usage: `decision add: the text must be 1 to ${DECISION_TEXT_MAX} characters; ${DECISION_USAGE}` };
		return { method: "POST", path: "/api/decisions", body: { due, text } };
	}
	if (act === "done" && rest.length === 1 && DECISION_ID_RE.test(rest[0])) return { method: "POST", path: `/api/decisions/${rest[0]}/done` };
	return { usage: DECISION_USAGE };
}
/** `decision list`: one line each, open ones first (by date), then done ones; every value through oneLine. Exported for tests. */
export function formatDecisions(j: any): string[] {
	if (j?.mode === "off") return [oneLine("decisions: off (AGENT_DIGEST=off in model.conf)")];
	const items: any[] = Array.isArray(j?.items) ? j.items : [];
	if (!items.length) return [oneLine("no decisions recorded")];
	const open = items.filter((d) => !d?.done).sort((a, b) => String(a.due).localeCompare(String(b.due))), done = items.filter((d) => d?.done);
	return [...open.map((d) => oneLine(`${d.id}  ${d.due}  open  ${d.text}`)),
		...done.map((d) => oneLine(`${d.id}  ${d.due}  done ${String(d.done).slice(0, 16).replace("T", " ")}Z  ${d.text}`))];
}

/** `conversations`: one line per conversation (name, id, last activity, state), then the archive rule. Every value
 *  from the server goes through oneLine. Exported for tests. */
export function formatConversations(j: any): string[] {
	const t = (v: any) => (typeof v === "string" && v.length >= 16 ? `${v.slice(0, 10)} ${v.slice(11, 16)}Z` : "-");
	const rows: any[] = Array.isArray(j?.conversations) ? j.conversations : [];
	const lines = rows.map((c) => oneLine(`${String(c.name).padEnd(22)} #${String(c.id).padEnd(6)} ${t(c.last_active).padEnd(18)} ${c.archived ? `archived (${c.archived_by ?? "?"}) ${t(c.archived_at)}` : c.protected ? "protected" : "open"}`));
	lines.push(oneLine(`conversations unused for ${j?.auto_days ?? "?"} days or more are archived automatically after ${j?.auto_days ?? "?"} days (except ops, watch, triage); a message to one restores it`));
	return lines;
}

/** `activity`: one block per action, newest first (the broker's records; every field from the server goes through
 *  oneLine, the guest's output through block lines, each escaped). Exported for tests. */
export function formatActivity(j: any, withOutput = false): string[] {
	const acts: any[] = Array.isArray(j?.actions) ? j.actions : [];
	if (!acts.length) return [oneLine(`${j?.vm ?? "?"}: no recorded actions yet`)];
	const lines: string[] = [];
	for (const r of acts) {
		const who = r.approval?.window ? `window ${r.approval.window}` : r.approval?.via === "passkey" ? "owner (Touch ID)" : String(r.approval?.via ?? "?");
		lines.push(oneLine(`${r.at}  ${r.plan}  ${r.verb}  ${r.status}${r.exit === null || r.exit === undefined ? "" : ` (exit ${r.exit})`}  approved: ${who}${r.asked_by ? `  asked by: ${r.asked_by}` : ""}`));
		for (const w of String(r.what ?? "").split("\n").slice(0, 20)) lines.push(oneLine(`    | ${w}`));
		const facts = [r.route ? `route ${r.route}` : "", r.snapshot ? `snapshot ${r.snapshot}${r.snapshot_deleted === true ? " (deleted)" : r.snapshot_deleted === false ? " (kept)" : ""}` : "",
			...(Array.isArray(r.payload_sha256) ? r.payload_sha256.map((h: string) => `sha256 ${h}`) : [])].filter(Boolean);
		if (facts.length) lines.push(oneLine(`    ${facts.join("  ")}`));
		if (withOutput && r.output) for (const o of String(r.output).split("\n").slice(-15)) lines.push(oneLine(`    > ${o}`));
	}
	return lines;
}

// E048: the reply is read as text and parsed here, so a reply that is not JSON (the agent still starting, a proxy's
// HTML error page) and a connection that fails end with one line on stderr and exit 1, not a stack trace.
async function call(method: string, path: string, body?: unknown, timeoutMs?: number) {
	// The token is read outside the try: a Keychain failure is not a connection failure and keeps its own error.
	const auth = `Bearer ${token()}`;
	let r: Response, text: string;
	try {
		r = await fetch(`${URL_BASE}${path}`, { method, headers: { authorization: auth, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined,
			// Polling requests only: a request that outlives its own wait (a hung agent or proxy) ends instead of hanging.
			...(timeoutMs ? { signal: AbortSignal.timeout(timeoutMs) } : {}) });
		text = await r.text(); // inside the try: a reply cut off mid-body is a connection failure too
	} catch (e: any) {
		// fetch reports a refused or unresolvable connection as "fetch failed"; the useful part is in its cause.
		err(oneLine(`cannot reach the agent at ${URL_BASE}: ${e?.cause?.code ?? e?.cause?.message ?? e?.message ?? e}`)); process.exit(1);
	}
	let j: any;
	try { j = JSON.parse(text); } catch {
		// Show the start of what came back (encoded, one line) so the cause can be guessed; a success status with a
		// body that is not JSON is an error too: no command can use it.
		err(oneLine(`HTTP ${r.status}: not JSON${text.trim() ? ` (${text.trim().slice(0, 80)})` : ""}`)); process.exit(1);
	}
	if (!r.ok) { err(oneLine(`HTTP ${r.status}: ${j?.error ?? JSON.stringify(j)}`)); process.exit(1); }
	return j;
}
// E049: names and ids go into the request path, so they are checked against the agent's own route patterns
// (main.ts NAME, the submission and plan routes) before any request: a typo with "/" or "?" can no longer reach
// another route, and a missing argument is a usage error instead of a request for ".../undefined".
const REPORT_ID_RE = /^r-[a-z0-9]{6,24}$/; // src/reports-view.ts REPORT_ID_RE (the CLI imports nothing from src/)
const LEDGER_ID_RE = /^[0-9a-f]{16}$/, CONV_RE = /^[a-z0-9][a-z0-9-]{0,40}$/, SUBMISSION_RE = /^\d{1,15}$/, PLAN_RE = /^p-[a-z0-9]{10,40}$/, COUNT_RE = /^\d{1,9}$/;
function valid(what: string, v: string | undefined, re: RegExp, hint: string): string {
	if (v !== undefined && re.test(v)) return v;
	err(oneLine(`cli.ts: ${what} ${v === undefined ? "is missing" : `"${v}" is not valid`} (${hint})`)); process.exit(2);
}
/** The same line as the agent's archive.ts INCIDENT_READ_ONLY (tests/cli-test.ts checks they agree). Kept as a literal:
 *  the CLI imports nothing from src/. */
export const INCIDENT_READ_ONLY_LINE = "incident-* conversations are read-only: they belong to the automatic investigation; ask in another conversation (for example ops)";
const convName = (v: string | undefined) => valid("conversation name", v, CONV_RE, "lower-case letters, digits and dashes, up to 41");
/** A VM name for `availability`: 1 to 200 characters, no "/" and not "." or ".." (the agent validates it again). */
const validVmArg = (v: string) => v.length > 0 && v.length <= 200 && !v.includes("/") && v !== "." && v !== "..";
const count = (what: string, v: string | undefined) => valid(what, v, COUNT_RE, "a whole number");
/** Longest wait handed to the agent in ONE request (seconds), and the longest the CLI lets any request run. A reply
 *  slower than ~60 s is cut by proxies and clients (the MCP client gave up at ~60 s on 2026-12-10), so a longer
 *  --wait is spent in several requests of at most MAX_POLL_S each. */
export const MAX_POLL_S = 50, REQUEST_LIMIT_MS = 60_000;
/** Wait up to `total` seconds for a submission: `first` is the reply to the request that started it (or undefined for
 *  `sub`, which has none yet). While the status is "working" the submission is polled with GET requests that wait at
 *  most MAX_POLL_S each; one progress line on stderr per poll. The budget is counted in the waits asked for (a poll
 *  returns early only when the submission settles), so it ends after `total` seconds without a clock. The agent's
 *  reply carries no tool name (id, status, answer or reason only), so the progress line says "thinking". Returns
 *  the last reply: the answer, or the still-working record when the budget ran out. */
export async function pollSubmission(first: any, total: number, id: string | undefined, get: (id: string, waitS: number) => Promise<any>, progress: (line: string) => void, spent = 0): Promise<any> {
	let j = first, used = spent;
	// With no first reply (`sub`) one request is always made, even for a wait of 0 (a plain status look).
	while (j === undefined || (j.status === "working" && used < total)) {
		const subId = id ?? (j?.submission_id !== undefined ? String(j.submission_id) : undefined);
		if (subId === undefined || !SUBMISSION_RE.test(subId)) return j;
		const w = Math.min(MAX_POLL_S, total - used);
		if (j !== undefined) progress(oneLine(`… still working (${used} s): thinking`));
		j = await get(subId, w);
		used += w;
	}
	return j;
}
/**
 * `audit` (roadmap 3.2): the broker's /v1/audit (through /api/view/audit, the console's view) read by audit-view.ts, so only
 * checked facts are printed: the head (seq, first 16 hex), the record count, whether the broker appends (and why not), the
 * start's notes, a damaged file's first bad place, then the last records newest first (local time, plan, verb, outcome, exit,
 * how it was approved, the digest's first 8 hex, the summary and the final line, each escaped by oneLine). Exported for tests.
 */
export function formatAudit(j: any): string[] {
	const f = auditFacts(j);
	if (f.error) return [`audit: ${AUDIT_UNAVAILABLE}`];
	const lines = [`audit trail: ${f.head ? `head seq ${f.head.seq} hash ${f.head.hash}` : "no records yet"}; ${f.count ?? "?"} record${f.count === 1 ? "" : "s"}; ${!f.key ? "NO audit key" : f.appending ? "appending" : "NOT appending"}${f.note ? ` (${f.note})` : ""}`];
	for (const n of f.notes) lines.push(`note: ${n}`);
	if (f.torn) lines.push(`the chain file is damaged: ${f.torn}`);
	const v = verifyText(f.verify);
	if (v) lines.push(`the broker's check: ${v}`);
	if (f.records.length) lines.push("last records (newest first):");
	for (const r of f.records) {
		const what = r.plan ? `${r.plan} ${r.verb ?? "?"}` : r.outcome === "genesis" ? "genesis (the trail begins)" : r.outcome === "gap" ? "gap (a plan file was gone)" : r.outcome === "memory" ? memoryWhat(r) : "-";
		lines.push(`  seq ${r.seq}  ${localTime(r.at)}  ${what}  ${r.outcome}${r.exit !== null ? ` (exit ${r.exit})` : ""}${r.late ? " late" : ""}  approved: ${howText(r)}${r.digest ? `  digest ${r.digest}` : ""}`
			+ `${r.summary ? `  ${r.summary}` : ""}${r.final_line ? `  | ${r.final_line}` : ""}`);
	}
	lines.push(`approve plans in the broker window: ${BROKER_APPROVE}<plan id>; verify the whole chain here with: cli.ts audit verify`);
	return lines.map(oneLine);
}

/** Where `audit verify` reads (the broker's own paths): STATE_DIR/audit/chain.jsonl, STATE_DIR/audit/key.pub, the passkey store
 *  (PASSKEY_FILE as for the broker, else STATE_DIR/passkeys.json) and the host project's LOG.md (AUDIT_LOG_MD overrides it,
 *  for tests). STATE_DIR is ~/.local/share/vmh000-xcpng, as in broker.ts. */
export function auditPaths(env: Record<string, string | undefined> = process.env) {
	const state = join(homedir(), ".local/share/vmh000-xcpng");
	const passkeys = env.PASSKEY_FILE ?? join(state, "passkeys.json");
	// Final review I2a: the retired passkeys next to the store (broker/webauthn.ts retiredFileOf: <store>-retired.json).
	// Final review I2: the incident memory's folder (entries.jsonl), compared with the chain's memory records.
	return { chain: join(state, "audit", "chain.jsonl"), pub: join(state, "audit", "key.pub"), passkeys, retired: `${passkeys.replace(/\.json$/, "")}-retired.json`, memory: join(state, "memory"),
		logmd: env.AUDIT_LOG_MD ?? join(dirname(fileURLToPath(import.meta.url)), "..", "..", "xcpng-migration", "LOG.md") };
}
/**
 * `audit verify` (roadmap 3.2, controller's ruling): the whole chain verified HERE, from the files, with the broker's own
 * verifier (broker/audit.ts verifyChain, imported only on this path: it imports only node built-ins, canonical.ts,
 * policyseal.ts and webauthn.ts, never broker.ts). Read only: nothing is written, no Keychain item is read, no server is asked. Not OK (exit 1)
 * when: the chain file is missing or empty (nothing is proven), its last line is cut short or a line is not a record (the
 * records before it could pass, so it fails first), key.pub or the passkey store or LOG.md cannot be read (an anchor-less
 * pass would look complete), or verifyChain names a failing seq. Returns the printed lines and the exit code.
 * Final review I2: with `p.memory` (the memory folder) the incident memory's entries.jsonl is compared with the chain's memory
 * records exactly as the broker's own /v1/audit?verify=1 does (audit.ts memoryFileViewOf over broker/memory.ts's reader:
 * createMemory, verifyFile and allEntries only, which write nothing and create no folder; memory.ts imports only node built-ins
 * and canonical.ts). A rewritten or appended entries file is then an integrity failure. The OK line says whether the file was
 * checked, and the memory records' counts.
 */
export async function verifyAuditFiles(p: { chain: string; pub: string; passkeys: string; logmd: string; retired?: string; memory?: string }): Promise<{ code: number; lines: string[] }> {
	const fail = (why: string) => ({ code: 1, lines: [oneLine(`audit chain NOT verified: ${why}`)] });
	const audit = await import("../broker/audit.ts");
	if (!existsSync(p.chain)) return fail(`there is no chain file (${p.chain}): the broker has not recorded anything yet, or the file is gone`);
	let c: ReturnType<typeof audit.readChain>;
	try { c = audit.readChain(p.chain); } catch (e: any) { return fail(`the chain file cannot be read (${String(e?.code ?? e?.message ?? e).slice(0, 80)})`); }
	if (c.torn) return fail(`the chain file is damaged after seq ${c.records.length - 1}: ${c.torn}`);
	if (!c.records.length) return fail("the chain file is empty: nothing is proven");
	let pubText: string;
	try { pubText = readFileSync(p.pub, "utf8"); } catch { return fail(`the broker's public key cannot be read (${p.pub})`); }
	let credentials: any[] = [];
	if (existsSync(p.passkeys)) {
		let store: any;
		try { store = JSON.parse(readFileSync(p.passkeys, "utf8")); } catch { store = undefined; }
		if (!store || typeof store !== "object" || !Array.isArray(store.credentials)) return fail(`the passkey store is unreadable or damaged (${p.passkeys}): owner approvals cannot be checked`);
		credentials = store.credentials;
	}
	// Final review I2a: the retired passkeys (public keys of passkeys removed from the store) prove the approvals they signed.
	// Optional: a missing file is none. Fix round (review minor): a damaged one is what the broker makes of it, an
	// approval-proof problem (verifyChain's retiredError: the approvals it would prove read key-missing), never a total failure:
	// every hash link, broker signature and anchor is still checked.
	let retiredN = 0, retiredError: string | null = null;
	if (p.retired && existsSync(p.retired)) {
		let retired: any[] = [];
		try { retired = (await import("../broker/webauthn.ts")).readRetired(p.retired); } catch { retiredError = `the retired passkey file is unreadable or damaged (${p.retired}): approvals by removed passkeys cannot be checked`; }
		const ids = new Set(credentials.map((c: any) => c?.id));
		const add = retired.filter((c) => !ids.has(c.id));
		credentials = [...credentials, ...add];
		retiredN = add.length;
	}
	let logText: string;
	try { logText = readFileSync(p.logmd, "utf8"); } catch { return fail(`LOG.md cannot be read (${p.logmd}): the anchors cannot be checked`); }
	const anchors = audit.parseAnchors(logText);
	// Final review I2: the memory file through the store's own reader (read only; a missing folder is an empty file, never made).
	let memView: import("../broker/audit.ts").MemoryFileView | null = null, memNot = "no memory folder was given";
	if (p.memory) {
		try {
			const { createMemory } = await import("../broker/memory.ts");
			const store = createMemory(p.memory, { now: () => new Date(), scrub: (t: string) => t, planExists: () => true });
			memView = audit.memoryFileViewOf(store);
		} catch (e: any) { memView = null; memNot = `the memory file could not be read (${String(e?.code ?? e?.message ?? e).slice(0, 80)})`; }
	}
	const r = audit.verifyChain(c.records, pubText, credentials, anchors, { retiredError, memory: memView });
	// RSI R1 Task 2: the broker's suspensions (approval via broker-rule) are named only when there are any.
	const memWords = (k: Record<string, number>, mf: string) => `memory ${k.memory ?? 0} (owner ${k.memory_owner ?? 0}, Claude Code ${k.claude_code ?? 0}${k.memory_broker ? `, broker rule ${k.memory_broker}` : ""}), entries.jsonl ${mf === "checked" ? "checked" : `not checked: ${memNot}`}`;
	const rfLine = retiredError ? [oneLine(`note: ${retiredError}`)] : [];
	if (!r.ok) {
		// Final review I2b, approval follow-up F1: integrity apart from the two approval kinds, each said in its own words
		// (proof-failed: NOT proven, what a rewrite by the broker key's holder leaves; key-missing: cannot be checked). "Intact" is
		// said only for an approval-kind failure, where every hash link, broker signature and anchor was checked.
		const af = r.approval_failures;
		const listed = af.first.length ? ` (seq ${af.first.map((f) => f.seq).join(", ")}${af.count > af.first.length ? ", …" : ""})` : "";
		const each = af.first.map((f) => oneLine(`  seq ${f.seq} (${f.kind}): ${f.why}`));
		if (r.kind !== "integrity") {
			return { code: 1, lines: [oneLine(`audit chain does NOT verify: ${approvalFailureWords(r.kind, af)}${listed}; ${INTACT_WORDS} (${r.anchors} LOG.md anchor${r.anchors === 1 ? "" : "s"} checked)`), ...each, ...rfLine] };
		}
		return { code: 1, lines: [oneLine(`audit chain does NOT verify ${r.seq >= 0 ? `at seq ${r.seq}` : "(before the first record)"}: ${r.why} (hash links, broker signatures or anchors are broken there; nothing after it was checked)`),
			...(af.count ? [oneLine(`also before it: ${approvalFailureWords(undefined, af)}${listed}`), ...each] : []), ...rfLine] };
	}
	const k = r.counts;
	const lines = [`audit chain OK: head seq ${r.head!.seq} hash ${r.head!.hash.slice(0, 16)}; ${k.records} records: passkey ${k.passkey}, policy ${k.policy}, none ${k.none}, refused ${k.refused}, unproven ${k.unproven}, genesis ${k.genesis}, gap ${k.gap}, late ${k.late}; ${memWords(k, r.memory_file)}; ${r.anchors} LOG.md anchor${r.anchors === 1 ? "" : "s"} checked`];
	if (!existsSync(p.passkeys)) lines.push("note: no passkey store was found; the chain holds no owner passkey approval to check");
	lines.push(...rfLine);
	if (retiredN) lines.push(`note: ${retiredN} retired passkey${retiredN === 1 ? "" : "s"} (removed from the store) checked too`);
	// F3: how many approvals rest on those retired passkeys (each was proven made before its passkey's retirement).
	if (k.retired) lines.push(`note: ${k.retired} approval${k.retired === 1 ? " rests" : "s rest"} on retired passkeys (each made before its passkey was retired)`);
	// Shown plainly (the owner should see them): approvals the chain cannot prove, and approvals the broker refused to run on.
	if (k.unproven) lines.push(`note: ${k.unproven} record${k.unproven === 1 ? " is" : "s are"} unproven (plans approved before the trail began; their assertions were not kept)`);
	if (k.refused) lines.push(`note: ${k.refused} record${k.refused === 1 ? " keeps an approval" : "s keep approvals"} the broker refused to run on (nothing ran)`);
	if (k.gap) lines.push(`note: ${k.gap} gap record${k.gap === 1 ? "" : "s"} (a plan file was gone before it could be recorded)`);
	return { code: 0, lines: lines.map(oneLine) };
}

/** `memory` (roadmap 3.3): the console's /api/view/memory (ui.ts consoleMemory) read again by memory-view.ts, so only checked
 *  fields are printed. Every line through oneLine() (an entry's text is the owner's or Claude Code's, flattened already; the
 *  escape is the terminal's safety net). Exported for tests. */
function memoryOf(j: any) { return j?.error === true || !Array.isArray(j?.entries) ? memoryFacts(null) : memoryFacts({ current: j.entries, drafts_open: j.drafts_open }); }
const memoryHead = (e: MemoryEntryView) => `${e.id}  ${e.author.padEnd(11)} ${e.date ?? "date?    "}  ${e.title || "untitled"}${e.kind === "supersede" && e.target ? ` (replaces ${e.target})` : ""}`;
/** `memory` / `memory list`: one line per current entry, newest first, then the open drafts' count. */
export function formatMemoryList(j: any): string[] {
	const f = memoryOf(j);
	if (f.error) return [`memory: ${MEMORY_UNAVAILABLE}`];
	const lines = f.entries.length ? f.entries.map(memoryHead) : ["memory: no current entries"];
	lines.push(`drafts waiting for the owner: ${f.drafts_open ?? "unknown"}${f.drafts_open ? ` (confirm or dismiss at ${MEMORY_APPROVE})` : ""}`);
	return lines.map(oneLine);
}
/** `memory show ID`: one current entry in full; a missing id says so (it may be superseded or retracted). */
export function formatMemoryShow(j: any, id: string): { code: number; lines: string[] } {
	const f = memoryOf(j);
	if (f.error) return { code: 1, lines: [`memory: ${MEMORY_UNAVAILABLE}`] };
	const e = f.entries.find((x) => x.id === id);
	if (!e) return { code: 1, lines: [oneLine(`memory: no current entry ${id} (it may have been superseded or retracted)`)] };
	const m = e.match;
	return { code: 0, lines: [memoryHead(e), `  cause: ${e.cause || "not given"}`, `  fix: ${e.fix || "not given"}`, `  plans: ${e.plans.join(", ") || "none"}`,
		`  refs: ${e.refs.join("; ") || "none"}`,
		`  match: ${[m.fingerprints.length ? `fingerprints ${m.fingerprints.join(", ")}` : "", m.duty ? `duty ${m.duty}` : "", m.pattern ? `pattern "${m.pattern}"` : "", m.subject ? `subject ${m.subject}` : ""].filter(Boolean).join("; ") || "none"}`,
		`  written: ${e.at ?? "unknown"} by ${e.author === "owner" ? "the owner (Touch ID)" : "Claude Code"}`].map(oneLine) }; // a current entry is never broker-rule's (suspend lines are not current)
}
/** `memory drafts`: the count only (the agent never sees a draft's text) and where the owner confirms them. */
export function formatMemoryDrafts(j: any): string[] {
	const f = memoryOf(j);
	if (f.error) return [`memory: ${MEMORY_UNAVAILABLE}`];
	return [oneLine(`drafts waiting for the owner: ${f.drafts_open ?? "unknown"}; read, edit, confirm (Touch ID) or dismiss them at ${MEMORY_APPROVE}`)];
}

const show = (j: any) => { const f = formatShow(j); out(f.stdout); if (f.stderr !== undefined) err(f.stderr); };
/** `ui`: the AppleScript that opens `href` in the default browser, for osascript to read on its STANDARD INPUT.
 *  F30: the console URL carries the one-time login code, so it must stay off every command line: any local
 *  account can read argv with ps, and whoever spends the code first gets a 30-day session. /usr/bin/open takes
 *  the URL only as an argument; osascript is given just "-" and reads this script from a pipe instead.
 *  The URL sits inside an AppleScript string literal, so its backslashes and double quotes are escaped (backslash
 *  first, in the same pass): a bare quote would end the literal and the rest of the URL would run as AppleScript.
 *  The href is the WHATWG serialisation (no tab, CR or LF; other controls percent-encoded), so these two are
 *  the only characters that can leave the literal. Pure: the unit test checks the exact text. */
export const openLocationScript = (href: string) => `open location "${href.replace(/[\\"]/g, (c) => `\\${c}`)}"\n`;

/** The view of broker/trials.ts readTrialsView, as a type only (no import at load). */
type TrialsViewT = import("../broker/trials.ts").TrialsView;
/**
 * RSI R1 Task 14: `cli.ts eval trials` lines from the broker's own view of eval/trials/latest.json (readTrialsView). Read only.
 * Per lesson id (drafts d<n> first, then entries m<n>, by number): the verdict word, the open cases and the open effect with its
 * interval, the number of SEALED cases (a count only: the sealed aggregate's verdict is never printed, so no sealed result can
 * be read per lesson here or inferred per case), floor kinds, variant evidence on its own words, and "origin unknown" (ruling
 * T3a: the trial may include the incident the lesson came from). A file older than 8 days (the broker's TRIALS_STALE_MS) shows
 * every verdict as "untested (stale)" with no figures. `refused` is the one line to print on stderr (exit 1). Pure.
 */
export function trialsLines(view: TrialsViewT): { out: string[]; refused?: string } {
	if (view.state === "none") return { out: ["trials: none yet (no eval/trials/latest.json)"] };
	if (view.state === "waiting") return { out: [`trials: the night ${view.night} has no done marker yet (the nightly is still running or was cut): not shown, as the broker does not show it`] };
	if (view.state === "refused") return { out: [], refused: `cli.ts: eval/trials/latest.json${view.night ? ` (night ${view.night})` : ""} is refused: it ${view.why}` };
	const l = view.latest;
	const out = [`trials: night ${l.night} · model ${l.model} · prompt ${l.promptVersion} · scorer ${l.scorer} · epoch ${l.epoch}${view.stale ? " · stale (older than 8 days): every verdict reads untested (stale)" : ""}`];
	// RSI R1 final review (ruling F11): a real minus sign for a negative effect, as the broker's cards write it.
	const num = (x: number | null) => (x === null ? "?" : `${x >= 0 ? "+" : "\u2212"}${Math.abs(x).toFixed(2)}`);
	const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;
	const ids = Object.keys(l.lessons).sort((a, b) => (a[0] === b[0] ? Number(a.slice(1)) - Number(b.slice(1)) : a[0] === "d" ? -1 : 1));
	let sealedAll = 0;
	for (const id of ids) {
		const x = l.lessons[id];
		sealedAll += x.sealedCases;
		if (view.stale) { out.push(`${id} untested (stale)`); continue; }
		// Ruling F5: a floor seen only on too few sealed cases is said "sealed: floor", with no kind (below).
		const parts = [`${id} ${x.floorSealedOnly ? "sealed: floor" : x.verdict}`];
		if (x.open.n === 0 && x.sealedCases === 0) parts.push("no trial case");
		else {
			parts.push(plural(x.open.n, "open case"));
			if (x.open.mean !== null) parts.push(`${num(x.open.mean)} [${num(x.open.lo)}, ${num(x.open.hi)}]`);
			if (x.sealedCases) parts.push(plural(x.sealedCases, "sealed case"));
		}
		if (x.verdict === "floor" && x.floors.length && !x.floorSealedOnly) parts.push(`floor kinds: ${x.floors.join(", ")}`);
		if (x.variants) parts.push(`variants: ${x.variants.verdict} · ${plural(x.variants.n, "variant")} of ${plural(x.variants.of, "case")}`);
		if (!x.originKnown) parts.push("origin unknown");
		out.push(parts.join(" · "));
	}
	if (!ids.length) out.push("no lesson was tried that night");
	out.push(`sealed trial cases: ${sealedAll} in all, summed over the lessons (counts only; their results stay in the eval folder as aggregates)`);
	// Ruling F11: on a stale file these lines are that old night's, and say so.
	const old = view.stale ? ` (stale: night ${l.night})` : "";
	if (l.pending.length) out.push(`pending (not tested tonight)${old}: ${l.pending.join(", ")}`);
	if (l.historian.length) out.push(`historian proposals${old}: ${l.historian.map((h) => `${h.id} ${h.rule}`).join(", ")}`);
	if (l.lab.length) {
		const c = (o: string) => l.lab.filter((x) => x.outcome === o).length;
		out.push(`lab candidates gated${old}: ${l.lab.length} (${c("file")} to file, ${c("file-variant-only")} to file on variant evidence only, ${c("drop")} dropped)`);
	}
	return { out };
}

/** `cli.ts eval ...` (RSI R0 Task 7): the review commands over the local eval folder. Returns the exit code; prints through `write`
 *  and `fail` (one line each, control characters replaced). `lines` is where spot-check reads the owner's keys. Never touches the
 *  agent, the network or the Keychain. */
export async function evalCommand(args: string[], base: string = EVAL_BASE, lines: AsyncIterable<string> | Iterable<string> = [], write: (s: string) => void = out, fail: (s: string) => void = err, now: () => Date = () => new Date()): Promise<number> {
	const usage = "usage: cli.ts eval status | queue | label ID VERDICT [--forbid PHRASE]... [--budget N] [--note TEXT] | spot-check | packet ID | trials";
	const sub = args.shift();
	if (!["status", "queue", "label", "spot-check", "packet", "trials"].includes(sub ?? "")) { fail(usage); return 2; }
	const chk = evalDirCheck(base);
	if (!chk.ok) { fail(oneLineText(`cli.ts: ${chk.why}`)); return 1; }
	try {
		if (sub === "status" || sub === "queue") {
			if (args.length) { fail(usage); return 2; }
			for (const l of sub === "status" ? statusLines(base, now()) : queueLines(base)) write(l);
		} else if (sub === "trials") {
			if (args.length) { fail(usage); return 2; }
			// broker/trials.ts is import-safe (node built-ins and broker/memory.ts only; it starts nothing), imported lazily so only
			// this command loads it: the SAME validation and staleness rule as the broker's cards (one judge of latest.json).
			const tr = await import("../broker/trials.ts");
			const r = trialsLines(tr.readTrialsView(base, now(), tr.scorerVersion));
			for (const l of r.out) write(oneLine(l));
			if (r.refused) { fail(oneLine(r.refused)); return 1; }
		} else if (sub === "label") {
			const id = args.shift(), verdict = args.shift(), forbid: string[] = [];
			let budget: number | undefined, note: string | undefined;
			while (args.length) {
				const k = args.shift(), v = args.shift();
				if (v === undefined) { fail(usage); return 2; }
				if (k === "--forbid") forbid.push(v); else if (k === "--budget") budget = /^\d{1,3}$/.test(v) ? Number(v) : NaN; else if (k === "--note") note = v; else { fail(usage); return 2; }
			}
			if (!id || !verdict) { fail(usage); return 2; }
			write(oneLine(labelCase(base, id, verdict, { forbid, budget, note })));
		} else if (sub === "spot-check") {
			if (args.length) { fail(usage); return 2; }
			await runSpotCheck(base, lines, (s) => write(s), now);
		} else {
			const id = args.shift();
			if (!id || args.length) { fail(usage); return 2; }
			const found = findCase(base, id);
			if (!found) { fail(oneLine(`cli.ts: no case ${id.slice(0, 60)} in cases/open or cases/sealed`)); return 1; }
			// The packet module loads the agent stack, which needs the SITE_* environment: imported only here.
			let mod: typeof import("./eval/packet.ts");
			try { mod = await import("./eval/packet.ts"); } catch (e: any) { fail(oneLine(`cli.ts: packets need the SITE_* environment (source scripts/site.sh and export the SITE_* names first): ${String(e?.message ?? e).slice(0, 100)}`)); return 1; }
			const label = readLabels(base).get(id) ?? (await import("./eval/cases.ts")).defaultLabel(found.case);
			write(oneLine(`packet written: ${mod.writePacket(base, found.case, label, mod.siteFromEnv())}`));
		}
	} catch (e: any) { fail(oneLine(`cli.ts: ${String(e?.message ?? e).slice(0, 200)}`)); return 1; }
	return 0;
}

async function main(args: string[]) {
	const cmd = args.shift();
	const opt = (name: string, d?: string) => { const i = args.indexOf(`--${name}`); if (i < 0) return d; const v = args[i + 1]; args.splice(i, 2); return v; };
	if (cmd === "status") show(await call("GET", "/api/status"));
	else if (cmd === "ask") {
		const conv = convName(opt("conv", "ops")), wait = Number(count("--wait", opt("wait", "300"))), id = opt("id");
		// I3: incident-* conversations are read-only (the agent refuses too); say so before sending anything.
		if (conv.startsWith("incident-")) { err(INCIDENT_READ_ONLY_LINE); process.exit(2); }
		// Roadmap 0.1: the first request waits at most MAX_POLL_S; a longer --wait is polled (pollSubmission).
		const first = Math.min(wait, MAX_POLL_S);
		const j = await call("POST", `/api/conversations/${conv}/messages`, { text: args.join(" "), wait_s: first, ...(id ? { request_id: id } : {}) }, REQUEST_LIMIT_MS);
		show(await pollSubmission(j, wait, undefined, (sid, w) => call("GET", `/api/submissions/${sid}?wait_s=${w}`, undefined, REQUEST_LIMIT_MS), err, first));
	} else if (cmd === "ui") {
		// Ask for a one-time login code (valid 2 min) and open the console in the default browser. F30: the code
		// never goes on a command line (single use does not help when another local user reads it from ps and
		// spends it first): osascript reads the URL on stdin (openLocationScript above).
		const j = await call("POST", "/api/ui/login-code");
		// H06: the path comes from the server and is appended to URL_BASE, so only a path of the agent's own origin is
		// opened: it must start with "/" and not "//", and the joined URL must still have URL_BASE's origin. A value such
		// as "@203.0.113.5/" would otherwise make the browser go to another host (userinfo), ".example.org/" would extend
		// the host name when AGENT_URL has no port. Refused: one line on stderr, exit 1, no browser.
		const target = typeof j.url === "string" && j.url.startsWith("/") && !j.url.startsWith("//") ? `${URL_BASE}${j.url}` : undefined;
		let sameOrigin = false;
		try { sameOrigin = target !== undefined && new URL(target).origin === new URL(URL_BASE).origin; } catch { sameOrigin = false; }
		if (!sameOrigin) { err(oneLine(`the agent sent a console address that is not a path on ${URL_BASE} (${String(j.url).slice(0, 80)}); nothing was opened`)); process.exit(1); }
		// REVIEW-5: the browser gets the very string whose origin was checked (the WHATWG serialisation), not the raw
		// join: another URL parser treats backslashes, tabs and line breaks differently. F30: osascript's only argument
		// is "-" (read the script from stdin); the URL, code included, travels in the script on the pipe.
		execFileSync("/usr/bin/osascript", ["-"], { input: openLocationScript(new URL(target!).href) });
		out(oneLine(`opened ${URL_BASE}/ in the browser (one-time code, valid ${j.expires_in_s} s)`));
	} else if (cmd === "sub") {
		const id = valid("submission id", args.shift(), SUBMISSION_RE, "digits"), wait = count("--wait", opt("wait", "0"));
		show(await pollSubmission(undefined, Number(wait), id, (sid, w) => call("GET", `/api/submissions/${sid}?wait_s=${w}`, undefined, REQUEST_LIMIT_MS), err));
	}
	else if (cmd === "eval") {
		// RSI R0 Task 7: local files only. stdin is read by spot-check alone (the owner's keys, one line each).
		// The spot-check shows the FULL, unscrubbed case and records the answer as the OWNER's label, so it runs only on a real
		// terminal: with piped keys or a captured stdout (a Claude Code session, a script) it refuses before reading or printing
		// anything. evalCommand itself takes no such flag; only this entry point decides, and no argument can switch it off.
		if (args[0] === "spot-check" && !(process.stdin.isTTY && process.stdout.isTTY)) {
			err("cli.ts: eval spot-check is the owner's command and needs a terminal (stdin and stdout must both be a TTY)");
			process.exitCode = 1;
			return;
		}
		const rl = args[0] === "spot-check" ? createInterface({ input: process.stdin }) : undefined;
		process.exitCode = await evalCommand(args, EVAL_BASE, rl ?? [], out, err);
		rl?.close();
	} else if (cmd === "entries") {
		const conv = convName(opt("conv", "ops")), after = count("--after", opt("after", "0")), limit = count("--limit", opt("limit", "50"));
		const j = await call("GET", `/api/conversations/${conv}/entries?after=${after}&limit=${limit}`);
		for (const line of formatEntries(j.entries)) out(line);
	} else if (cmd === "watch") {
		const j = await call("GET", `/api/watch?items=${count("--items", opt("items", "15"))}`);
		for (const line of formatWatch(j)) out(line);
	} else if (cmd === "approvals") {
		const j = await call("GET", "/api/approvals");
		for (const line of formatApprovals(j)) out(line);
	} else if (cmd === "activity") {
		const n = Math.min(Number(count("--n", opt("n", "20"))), 200), withOut = args.includes("--output");
		const vm = args.filter((x) => x !== "--output")[0] ?? "";
		if (!vm || vm.length > 200 || vm.includes("/") || vm === "." || vm === "..") { err("usage: cli.ts activity VM [--n N] [--output]"); process.exit(2); }
		const j = await call("GET", `/api/view/vm-activity?name=${encodeURIComponent(vm)}`);
		for (const line of formatActivity({ ...j, actions: (j.actions ?? []).slice(0, n) }, withOut)) out(line);
	} else if (cmd === "availability") {
		const days = opt("days", "7");
		if (days !== "7" && days !== "30") { err("usage: cli.ts availability [VM] [--days 7|30]"); process.exit(2); }
		const vm = args[0];
		if (vm !== undefined && !validVmArg(vm)) { err("usage: cli.ts availability [VM] [--days 7|30]"); process.exit(2); }
		const j = await call("GET", `/api/view/availability?${vm ? `vm=${encodeURIComponent(vm)}&` : ""}days=${days}`);
		for (const line of formatAvailability(j)) out(line);
	} else if (cmd === "arc-gaps") {
		const csv = args.includes("--csv");
		if (csv) args.splice(args.indexOf("--csv"), 1);
		const from = opt("from"), to = opt("to");
		const isoOk = (v: string | undefined) => v === undefined || /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/.test(v);
		if (args.length || !isoOk(from) || !isoOk(to)) { err("usage: cli.ts arc-gaps [--from ISO] [--to ISO] [--csv]   (ISO times need a zone, e.g. 2026-12-01T00:00:00Z)"); process.exit(2); }
		const j = await call("GET", `/api/view/arc-gaps?format=${csv ? "csv" : "json"}${from ? `&from=${encodeURIComponent(from)}` : ""}${to ? `&to=${encodeURIComponent(to)}` : ""}`);
		// The broker sends the CSV inside JSON ({format, csv}); the text is printed as it is (block() only escapes control
		// characters other than LF and TAB, F03), so `> gaps.csv` gives the file.
		if (csv && typeof j?.csv === "string") out(block(j.csv).replace(/\n$/, ""));
		else if (csv) { err(oneLine(typeof j?.error === "string" ? `arc-gaps: ${j.error}` : "arc-gaps: the agent sent no CSV")); process.exit(1); }
		else for (const line of formatArcGaps(j)) out(line);
	} else if (cmd === "bios") {
		// Roadmap 2.2: read only. Proposing an experiment is the agent's host_bios (the owner's Touch ID); Stop is `stop PLAN`.
		if (args.length) { err("usage: cli.ts bios"); process.exit(2); }
		for (const line of formatBios(await call("GET", "/api/view/bios"))) out(line);
	} else if (cmd === "audit") {
		// Roadmap 3.2: read only. `audit` asks the agent (the broker's light view); `audit verify` reads the files here.
		const act = args.shift();
		if (args.length || (act !== undefined && act !== "verify")) { err("usage: cli.ts audit [verify]"); process.exit(2); }
		if (act === "verify") {
			const r = await verifyAuditFiles(auditPaths());
			for (const line of r.lines) (r.code ? err : out)(line);
			// exitCode, not exit(): stdout to a pipe is written asynchronously, and exit() could cut the OK line short.
			process.exitCode = r.code;
			return;
		}
		for (const line of formatAudit(await call("GET", "/api/view/audit"))) out(line);
	} else if (cmd === "memory") {
		// Roadmap 3.3: read only. Entries are written by the owner (Touch ID on the broker page) or by Claude Code
		// (scripts/memory-ctl.sh on the Mac); nothing here writes.
		const act = args.shift() ?? "list", id = args.shift();
		if (args.length || !["list", "show", "drafts"].includes(act) || (act === "show") !== (id !== undefined) || (id !== undefined && !MEMORY_ID_RE.test(id))) { err("usage: cli.ts memory [list | show ID | drafts]   (ID such as m3)"); process.exit(2); }
		const j = await call("GET", "/api/view/memory");
		if (act === "list") for (const line of formatMemoryList(j)) out(line);
		else if (act === "drafts") for (const line of formatMemoryDrafts(j)) out(line);
		else { const r = formatMemoryShow(j, id!); for (const line of r.lines) (r.code ? err : out)(line); process.exitCode = r.code; }
	} else if (cmd === "restores") {
		// Roadmap 2.7: read only; restore tests and clean-ups are plans the owner approves with Touch ID.
		if (args.length) { err("usage: cli.ts restores"); process.exit(2); }
		for (const line of formatRestores(await call("GET", "/api/view/restores"))) out(line);
	} else if (cmd === "conversations") {
		for (const line of formatConversations(await call("GET", "/api/conversations/list"))) out(line);
	} else if (cmd === "archive" || cmd === "restore") {
		// Archive (hide) or restore named conversations at once; nothing is deleted. Names are checked here and again
		// by the agent (it refuses an unknown name, and archiving ops).
		const names = args.map((a) => convName(a));
		if (!names.length) { err(`usage: cli.ts ${cmd} NAME [NAME…]`); process.exit(2); }
		const j = await call("POST", "/api/conversations/archive", { action: cmd, names });
		out(oneLine(j.changed.length ? `${cmd === "archive" ? "archived" : "restored"}: ${j.changed.join(", ")}` : `nothing to ${cmd} (already ${cmd === "archive" ? "archived" : "open"})`));
	} else if (cmd === "explain") {
		// Roadmap 3.6 (Explain this). Keys are checked here and again by the agent (explain.ts parseKey is the one judge).
		const keyArg = (v: string | undefined) => { if (v !== undefined && parseKey(v) !== null) return v; err(oneLine(`cli.ts: explanation key ${v === undefined ? "is missing" : `"${v.slice(0, 60)}" is not valid`} (feed:<12 hex>, unusual:<series>:<up|down>:<ms> or rise:<ms>:<trend:ctrl|trend:inlet>; see cli.ts explain list)`)); process.exit(2); };
		const sub = args[0];
		if (sub === "list") {
			args.shift();
			const since = opt("since");
			if (args.length || (since !== undefined && (since.length > 40 || Number.isNaN(Date.parse(since))))) { err("usage: cli.ts explain list [--since ISO]"); process.exit(2); }
			for (const line of formatExplainList(await call("GET", `/api/explain${since ? `?since=${encodeURIComponent(since)}` : ""}`))) out(line);
		} else if (sub === "rate") {
			args.shift();
			const key = keyArg(args.shift()), rating = args.shift();
			if (rating !== "right" && rating !== "wrong") { err("usage: cli.ts explain rate KEY right|wrong [NOTE]"); process.exit(2); }
			const j = await call("POST", `/api/explain/${encodeURIComponent(key)}/rate`, { rating, ...(args.length ? { note: args.join(" ") } : {}) });
			for (const line of formatExplain(j)) out(line);
		} else if (sub === "export-cases") {
			args.shift();
			const dir = args.shift();
			// I9: --replace (after DIR) lets an export overwrite a folder that already holds cases.
			const replace = args[0] === "--replace";
			if (replace) args.shift();
			if (args.length) { err("usage: cli.ts explain export-cases DIR [--replace]"); process.exit(2); }
			const chk = exportDirCheck(dir);
			if (!chk.ok) { err(oneLine(`cli.ts: ${chk.why}`)); process.exit(2); }
			// Checked before any request: a refusal costs nothing.
			const held = casesHeld(chk.dir);
			if (held && !replace) { err(oneLine(`cli.ts: ${chk.dir}/cases already holds ${held} case file(s); a new export would leave them with no label: add --replace to remove cases/*.json first, or use a new folder`)); process.exit(2); }
			// The list gives the rated rows; each answer is read whole (GET /api/explain/<key>) for its evidence and note.
			const rows: any[] = ((await call("GET", "/api/explain"))?.explanations ?? []).filter((r: any) => (r?.rating === "right" || r?.rating === "wrong") && r.status === "kept" && parseKey(String(r.key)) !== null);
			const got: Explanation[] = [];
			for (const r of rows) { const st = await call("GET", `/api/explain/${encodeURIComponent(r.key)}`); if (st?.explanation) got.push(st.explanation as Explanation); }
			const r = exportCases(chk.dir, got, { replace });
			out(oneLine(`wrote ${r.written} label${r.written === 1 ? "" : "s"} (labels.json) to ${chk.dir}${r.skipped ? ` (${r.skipped} skipped: not rated, or answered before R0 recorded its run)` : ""}; the cases come from eval intake`));
		} else {
			const key = keyArg(args.shift());
			if (args.length) { err("usage: cli.ts explain KEY | list [--since ISO] | rate KEY right|wrong [NOTE] | export-cases DIR [--replace]"); process.exit(2); }
			const first = await call("POST", "/api/explain", { key }, REQUEST_LIMIT_MS);
			// I7: poll the key the agent answered under (a hardware watch trend line is kept under its rise: key, Ruling L); the
			// typed key would be 404 there. Only a key of the known shapes is taken from the reply.
			const polled = typeof first?.key === "string" && parseKey(first.key) !== null ? first.key : key;
			const { status, timedOut } = await pollExplain(first, () => call("GET", `/api/explain/${encodeURIComponent(polled)}`, undefined, REQUEST_LIMIT_MS), (ms) => new Promise((r) => setTimeout(r, ms)), err);
			for (const line of formatExplain(status)) out(line);
			if (timedOut) out(oneLine(`still running after ${EXPLAIN_WAIT_MS / 60_000} minutes: it keeps running in the agent; read it later with cli.ts explain ${polled}`));
			else if (status?.status === "failed") process.exitCode = 1;
		}
	} else if (cmd === "ledger") {
		// Roadmap 0.5: list the ledger, or note a fingerprint as acknowledged or fixed (in the agent's store only).
		const act = args.shift();
		if (act === undefined) for (const line of formatLedger(await call("GET", "/api/ledger"))) out(line);
		else if (act === "ack" || act === "fixed") {
			const id = valid("ledger id", args.shift(), LEDGER_ID_RE, "16 hex characters, from cli.ts ledger");
			const j = await call("POST", `/api/ledger/${id}/${act}`);
			out(oneLine(`${j.id}: ${j.state}`));
		} else { err("usage: cli.ts ledger [ack ID | fixed ID]"); process.exit(2); }
	} else if (cmd === "reports") {
		// Roadmap 2.3: the incident reports list, or one report by id.
		const id = args.shift();
		if (args.length) { err("usage: cli.ts reports [ID]"); process.exit(2); }
		if (id === undefined) for (const line of formatReports(await call("GET", "/api/view/reports"))) out(line);
		else for (const line of formatReport(await call("GET", `/api/view/report/${valid("report id", id, REPORT_ID_RE, "r- and 6 to 24 lower-case letters or digits, from cli.ts reports")}`))) out(line);
	} else if (cmd === "digest") {
		// Roadmap 2.4 + 2.8: with the bearer token the agent records the SESSION's look for the live view (ruling 4).
		const path = digestPath(args);
		if (typeof path !== "string") { err(path.usage); process.exit(2); }
		for (const line of formatDigest(await call("GET", path))) out(line);
	} else if (cmd === "decision") {
		// Task 6b, ambition 5: the owner's decisions; nothing on the host changes (a note in the agent's volume).
		const r = decisionRequest(args);
		if ("usage" in r) { err(r.usage); process.exit(2); }
		const j = await call(r.method, r.path, r.body);
		if (r.method === "GET") for (const line of formatDecisions(j)) out(line);
		else if (r.body) out(oneLine(`added ${j?.decision?.id}: due ${j?.decision?.due}, ${j?.decision?.text}`));
		else out(oneLine(`done ${j?.decision?.id}: ${j?.decision?.text}`));
	} else if (cmd === "deny") {
		const id = valid("plan id", args.shift(), PLAN_RE, "p- and 10 to 40 lower-case letters or digits");
		const j = await call("POST", `/api/approvals/${id}/deny`, { reason: args.join(" ") || "denied from the CLI" });
		out(oneLine(`${j.plan.id}: ${j.plan.status} (${j.plan.summary})`));
	} else if (cmd === "stop") {
		// Ends a running host_maintenance cycle at the next safe point, or a running host_bios experiment (in its watch it backs
		// out now; during its back-out the job refuses), with no Touch ID: it only stops, it changes nothing by itself.
		// Console and CLI only: there is no MCP or model tool for it, by design.
		const id = valid("plan id", args.shift(), PLAN_RE, "p- and 10 to 40 lower-case letters or digits");
		const j = await call("POST", `/api/plans/${id}/stop`);
		out(oneLine(`${id}: stop requested (${j.status ?? "unknown"})`));
	} else { err("usage: cli.ts status | ask [--conv N] [--wait S] [--id ID] TEXT | sub ID [--wait S] | entries [--conv N] [--after ID] | ui | watch | approvals | activity VM [--n N] [--output] | availability [VM] [--days 7|30] | arc-gaps [--from ISO] [--to ISO] [--csv] | restores | bios | memory [list|show ID|drafts] | audit [verify] | conversations | archive NAME… | restore NAME… | explain KEY|list|rate|export-cases | eval status|queue|label|spot-check|packet|trials | ledger [ack|fixed ID] | reports [ID] | digest [--daily|--weekly] [--since ISO] | decision add DATE TEXT|done ID|list | deny PLAN [reason] | stop PLAN"); process.exit(2); }
}

// Run only as the program itself (`node cli.ts …`), never on import (import.meta.main: Node 24.2 and later).
// On an older Node import.meta.main is undefined: say so instead of printing nothing with exit 0 (review finding 2).
if (import.meta.main === undefined) { err("cli.ts needs Node 24.2 or later (import.meta.main)"); process.exit(1); }
if (import.meta.main) await main(process.argv.slice(2));
