// logsweep.ts: the broker's half of the agent's LOG SWEEP duty (owner's request, 2026-11-30: "build the local log
// sweep first, keep Jev out"). The broker collects; the agent judges (agent/src/logsweep.ts) with the LOCAL model.
//
// What it collects: the systemd journal of every running Linux guest it can reach with the admin key (not sandboxes,
// which trust only the sandbox key and hold another agent's output; not Windows, which has no journal), priority
// warning and worse, for the last 65 minutes (the duty runs hourly: five minutes of overlap, removed by the agent).
// dom0 is NOT swept: its journal is not persistent and stays empty (systemd 219; its logs are syslog files without a
// priority field, measured 2026-11-30), so reading it would report "clean" falsely. The summary says so.
//
// Safety, the same rules as guest_diag (GUEST_DIAG in broker.ts):
//   - one FIXED read-only script, no arguments reach the guest, so nothing can be injected;
//   - every source has its own status, so one unreachable VM does not fail the sweep;
//   - each record is cut to a bounded size ON THE GUEST side (line count) and in parsing (message length), so a
//     JSON record is never cut in half; the reply is scrubbed by the broker's send() like every route;
//   - lines starting "agw-" (agent-gw's nftables log of sandbox traffic) are dropped on the guest: the guard reads
//     those (guard.ts), and they would flood the sweep.

/** Lines per source, at most (head on the guest). A noisy hour beyond this is reported as truncated. */
export const SWEEP_MAX_LINES = 3000;
/** Characters kept of one message (journal messages can be long dumps). */
export const SWEEP_MAX_MSG = 400;

/** The fixed script run on each guest (bash). `-o json` gives one object per line; --output-fields keeps it small
 *  (systemd 236+: every swept guest has 252 or newer). sudo -n for non-root users (ops, xoadmin): passwordless. */
export const JOURNAL_SWEEP = `j="journalctl"; [ "$(id -u)" = 0 ] || j="sudo -n journalctl"
$j -p warning --since -65min -o json --no-pager --output-fields=PRIORITY,MESSAGE,SYSLOG_IDENTIFIER,_SYSTEMD_UNIT 2>/dev/null | grep -v '"MESSAGE":"agw-' | head -n ${SWEEP_MAX_LINES + 1}
`;

export type JournalLine = { t: string; prio: number; unit: string; msg: string };

/** On the sandbox gateway, the kernel's martian-source drops (and the "ll header" dump printed with each) are sandbox
 *  traffic that the guard already counts (guard.ts, rule G1): left to the guard, as the agw- lines are, so the sweep
 *  does not report the same traffic twice. On every other VM they are kept. */
export function dropGuardLines(vmName: string, lines: JournalLine[]): JournalLine[] {
	if (vmName !== "agent-gw") return lines;
	return lines.filter((l) => !(l.unit === "kernel" || l.unit === "") || !/^(IPv4: martian source |ll header: )/.test(l.msg));
}

/** Guest text made safe to show (F03, ingress half): white space, line breaks included, folds to one space, and every
 *  other C0 control, DEL and C1 control (ESC, BEL, BS, U+009B, the one-byte CSI ...) is written as a visible "\xNN"
 *  escape. Journal text from a guest ends up in the Watch feed, the judge's prompt and the operator's terminal (agent
 *  cli.ts prints it raw), where a raw ESC could move the cursor or erase a line and a line break could forge a feed item.
 *  Encoded rather than dropped, so the evidence stays readable. Cut AFTER this: a cut can at worst shorten an escape's
 *  text, never let a raw control through. */
export function printable(s: string): string {
	return s.replace(/\s+/g, " ").replace(/[\x00-\x1f\x7f-\x9f]/g, (c) => `\\x${c.charCodeAt(0).toString(16).padStart(2, "0")}`).trim();
}

/** One journal field as journalctl's JSON gives it: a string, or an array of bytes when the value holds bytes that are
 *  not printable or not valid UTF-8 (decoded leniently). Any other value is returned as it is. Shared by MESSAGE and the
 *  unit fields, so a unit in byte-array form is a name and not a list of numbers (E104). */
function journalText(v: unknown): unknown {
	return Array.isArray(v) ? Buffer.from(v.filter((b: unknown) => Number.isInteger(b)) as number[]).toString("utf8") : v;
}

/** Parse the guest's `journalctl -o json` output into bounded records. Lines that are not JSON, or have no usable
 *  message, are counted in `bad` (never thrown: one odd record must not lose the rest). MESSAGE can be an array of
 *  bytes when the text is not valid UTF-8: decoded leniently. */
export function parseJournal(out: string): { lines: JournalLine[]; bad: number; truncated: boolean } {
	const raw = out.split("\n").filter((l) => l.trim());
	const truncated = raw.length > SWEEP_MAX_LINES;
	const lines: JournalLine[] = [];
	let bad = 0;
	for (const l of raw.slice(0, SWEEP_MAX_LINES)) {
		let o: any;
		try { o = JSON.parse(l); } catch { bad++; continue; }
		const msg = journalText(o?.MESSAGE);
		const us = Number(o?.__REALTIME_TIMESTAMP);
		const prio = Number(o?.PRIORITY);
		if (typeof msg !== "string" || !msg.trim() || !Number.isFinite(us) || !Number.isInteger(prio)) { bad++; continue; }
		// A finite number can still lie outside the range of a Date (about 8.64e18 microseconds either way), and then
		// toISOString() throws RangeError: one such record from one guest failed the whole sweep for every guest (F04).
		const when = new Date(Math.floor(us / 1000));
		if (Number.isNaN(when.getTime())) { bad++; continue; }
		lines.push({
			t: when.toISOString(),
			prio: Math.min(Math.max(prio, 0), 7),
			unit: printable(String(journalText(o?._SYSTEMD_UNIT) ?? journalText(o?.SYSLOG_IDENTIFIER) ?? "")).slice(0, 80),
			msg: printable(msg).slice(0, SWEEP_MAX_MSG),
		});
	}
	return { lines, bad, truncated };
}

/** Self-test checks for the parser (run by `node broker.ts --selftest`). */
export function logsweepSelftest(check: (name: string, ok: boolean, detail?: string) => void) {
	const rec = (o: object) => JSON.stringify({ __REALTIME_TIMESTAMP: "1764540000123456", PRIORITY: "3", _SYSTEMD_UNIT: "x.service", MESSAGE: "boom", ...o });
	const a = parseJournal([rec({}), "not json", rec({ MESSAGE: [104, 105] }), rec({ MESSAGE: "" }), rec({ PRIORITY: "9", MESSAGE: "a\n  b" }), ""].join("\n"));
	check("logsweep: JSON records parsed, junk counted not thrown", a.lines.length === 3 && a.bad === 2 && !a.truncated, JSON.stringify(a));
	check("logsweep: timestamp, priority and unit kept", a.lines[0].t === "2025-11-30T22:00:00.123Z" && a.lines[0].prio === 3 && a.lines[0].unit === "x.service", JSON.stringify(a.lines[0]));
	check("logsweep: byte-array MESSAGE decoded; whitespace folded; priority clamped", a.lines[1].msg === "hi" && a.lines[2].msg === "a b" && a.lines[2].prio === 7);
	const long = parseJournal(rec({ MESSAGE: "x".repeat(5000) }));
	check("logsweep: a long message is cut to SWEEP_MAX_MSG", long.lines[0].msg.length === SWEEP_MAX_MSG);
	const many = parseJournal(Array.from({ length: SWEEP_MAX_LINES + 1 }, () => rec({})).join("\n"));
	check("logsweep: more than SWEEP_MAX_LINES is flagged truncated", many.truncated && many.lines.length === SWEEP_MAX_LINES);
	// F04: a finite timestamp beyond the range of a Date (about 8.64e18 microseconds either way) once threw RangeError in
	// toISOString(), which failed the whole sweep for every guest; it must be one bad record, nothing thrown.
	let odd: ReturnType<typeof parseJournal> | undefined, oddErr = "";
	try { odd = parseJournal([rec({ __REALTIME_TIMESTAMP: "8650000000000000000" }), rec({ __REALTIME_TIMESTAMP: "-1e30" }), rec({ __REALTIME_TIMESTAMP: "8640000000000000000" }), rec({})].join("\n")); }
	catch (e: any) { oddErr = String(e?.message ?? e); }
	check("logsweep: a timestamp outside the Date range is a bad record, never thrown", !!odd && odd.bad === 2 && odd.lines.length === 2, oddErr || JSON.stringify(odd));
	// E104: journalctl writes any field with non-printable bytes as an array of bytes, the unit too; String(array) gave
	// "117,110,..." as the unit name. Both unit fields are decoded the same way as MESSAGE.
	const bu = parseJournal([rec({ _SYSTEMD_UNIT: [117, 110, 105, 116] }), rec({ _SYSTEMD_UNIT: undefined, SYSLOG_IDENTIFIER: [107, 101, 114, 110, 101, 108] })].join("\n"));
	check("logsweep: a unit name in byte-array form is decoded, not joined as numbers", bu.lines[0]?.unit === "unit" && bu.lines[1]?.unit === "kernel", JSON.stringify(bu.lines.map((l) => l.unit)));
	// F03 (ingress): guest text reaches the Watch feed and the operator's terminal. ESC, BEL, BS and C1 controls (here
	// U+009B, the one-byte CSI), from the string form and from the byte-array form, and a line break in the unit, must
	// all leave the parser in a visible, encoded form; nothing below 0x20, no DEL, no C1 character.
	const ctl = /[\x00-\x1f\x7f-\x9f]/;
	const hostile = parseJournal([rec({ MESSAGE: "a\x1b[1A\x1b[2K\x07\x08b\u009bc", _SYSTEMD_UNIT: "x\n.service" }), rec({ MESSAGE: [27, 91, 50, 74, 104, 27, 93] })].join("\n"));
	check("logsweep: control characters in a message or unit leave the parser only as visible escapes",
		hostile.lines.length === 2 && hostile.lines.every((l) => !ctl.test(l.msg) && !ctl.test(l.unit)) && hostile.lines[0].msg.startsWith("a\\x1b[1A") && hostile.lines[0].unit === "x .service",
		JSON.stringify(hostile.lines));
	const k = (msg: string) => ({ t: "x", prio: 4, unit: "kernel", msg });
	const gw = dropGuardLines("agent-gw", [k("IPv4: martian source 192.0.2.1 from 10.99.0.5, on dev enX2"), k("ll header: 00000000: 02 00"), k("EXT4-fs error")]);
	check("logsweep: agent-gw's martian lines are left to the guard; other kernel lines kept; other VMs untouched",
		gw.length === 1 && gw[0].msg === "EXT4-fs error" && dropGuardLines("rhel-01", [k("IPv4: martian source 192.0.2.1 from 10.99.0.5, on dev enX2")]).length === 1);
	check("logsweep: the guest script drops agent-gw's nftables lines and caps the line count",
		JOURNAL_SWEEP.includes(`grep -v '"MESSAGE":"agw-'`) && JOURNAL_SWEEP.includes(`head -n ${SWEEP_MAX_LINES + 1}`));
}
