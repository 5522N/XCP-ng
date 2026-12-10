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
//   - each record is cut to a bounded size ON THE GUEST side (line and byte count per band) and in parsing (message
//     length), so a JSON record is never cut in half; the reply is scrubbed by the broker's send() like every route;
//   - kernel lines starting "agw-" (agent-gw's nftables log of sandbox traffic) are dropped on the guest: the guard
//     reads those (guard.ts), and they would flood the sweep;
//   - the guest script reports journalctl's own exit status, so a journal that could not be read is "failed", never
//     "ok, 0 lines" (E017).
//
// F26 (security scan 2026-12-02): PRIORITY BANDS. The journal used to be read as ONE stream, warning and worse, cut at
// its first 3000 lines. A steady flood of warning lines (any local user can write them with `logger`; a remote client
// can make sshd write them) filled the cap with the oldest lines of the hour, so every later line, crit and emerg
// included, was never read, and the source still counted as ok with no event. Now the journal is read in FIVE bands,
// each capped on its own and each read NEWEST FIRST (journalctl -r), so a flood in one band hides nothing in another:
//   kernel      priority 0..3 written by the kernel (_TRANSPORT=kernel: only the kernel, or root through /dev/kmsg, can
//               write these), so no unprivileged flood can push a kernel error out;
//   kernelwarn  priority 4 written by the kernel. Apart because outside traffic CAN fill it: a sandbox that sends
//               spoofed packets makes agent-gw's kernel log "martian source" and "ll header" lines at warning (rate-
//               limited, but thousands an hour); those are left to the guard (dropGuardLines), and they must not push
//               agent-gw's kernel errors out of the read;
//   crit        priority 0..2 (emerg, alert, crit) from everything else;
//   err         priority 3 from everything else;
//   warning     priority 4 from everything else.
// A user who floods crit lines (logger -p user.crit) can still hide OTHER non-kernel crit lines of that hour, but the cut
// is reported (below), never silent. Every cut is reported per band: the agent raises a feed event for it in EVERY
// sweep and the duty shows not ok (agent/src/logsweep.ts runSweep).
// Limits (the reviewers' objections to the earlier attempts, patches/F26.md):
//   - each band keeps the old single read's limits, 3000 records and 16 MiB, so a guest whose whole hour used to come
//     through uncut still comes through uncut (each band holds a subset of what the old read held);
//   - the whole read is bounded by SWEEP_READ_BYTES (32 MiB, the ssh run's maxBuffer, twice the old 16 MiB); a read that
//     passes it is cut off by the broker, and the lines of the bands that did arrive are KEPT (most severe bands come
//     first), with the bands that did not finish named;
//   - the parser accepts exactly the defined bands, each once and in order (anything else ends the parse as a protocol
//     error), parses at most SWEEP_BAND_LINES records per band (so at most 5 x 3000 in all, whatever the guest sends),
//     only COUNTS lines past a band's cap or outside a band, and walks the output once (no records x passes merge), so a
//     compromised guest cannot stall the broker's event loop with extra passes or records.

/** Records per band, at most (awk on the guest; the parser enforces it again). Beyond it the band is reported as cut. */
export const SWEEP_BAND_LINES = 3000;
/** Bytes per band, at most (awk on the guest, LC_ALL=C so length() counts bytes): the old single read's 16 MiB. */
export const SWEEP_BAND_BYTES = 16 * 1024 * 1024;
/** Bytes of one guest's whole sweep output the broker accepts (run()'s maxBuffer): twice the old 16 MiB. */
export const SWEEP_READ_BYTES = 32 * 1024 * 1024;
/** Kept for callers and tests that speak of "the line cap": the per-band record cap. */
export const SWEEP_MAX_LINES = SWEEP_BAND_LINES;
/** Characters kept of one message (journal messages can be long dumps). */
export const SWEEP_MAX_MSG = 400;

/** The bands, most severe first (the order on the wire; a read cut off by a limit keeps the earlier bands). `kernel`:
 *  "only" = the kernel transport only (a journalctl match), "drop" = everything but the kernel transport (grep -v on
 *  the trusted _TRANSPORT field; a JSON value cannot hold a bare '"', so text inside a message cannot match it). */
export const SWEEP_BANDS = [
	{ name: "kernel", prio: "0..3", kernel: "only" },
	{ name: "kernelwarn", prio: "4..4", kernel: "only" },
	{ name: "crit", prio: "0..2", kernel: "drop" },
	{ name: "err", prio: "3..3", kernel: "drop" },
	{ name: "warning", prio: "4..4", kernel: "drop" },
] as const;
export type SweepBand = (typeof SWEEP_BANDS)[number]["name"];

/** The fixed script run on each guest (bash). `-o json` gives one object per line; --output-fields keeps it small
 *  (systemd 236+: every swept guest has 252 or newer). sudo -n for non-root users (ops, xoadmin): passwordless.
 *
 *  Wire format, per band in SWEEP_BANDS order:
 *    SWEEP_BAND|<band>                 the band starts
 *    <one journal JSON record per line, newest first>
 *    SWEEP_CUT|<band>                  only when the band's line or byte cap stopped the read
 *    SWEEP_RC|<band>|<journalctl exit>|<last line of its stderr>
 *
 *  E017: each band reports journalctl's OWN exit status. journalctl's stdout goes through grep and awk to the real
 *  stdout (fd 3); its stderr and its exit status go to fd 4, which is the command substitution that fills $e; the status
 *  line is printed after awk has ended, so it closes the band. awk caps the band (records and bytes, F26) and prints the
 *  cut marker itself before it exits; journalctl then meets the closed pipe (exit 141 = SIGPIPE, or 1 if it reports
 *  EPIPE itself; parseJournal accepts any exit for a band that was cut). The agw- filter (agent-gw's nftables log of
 *  sandbox traffic, left to the guard) drops only lines whose trusted _TRANSPORT is "kernel", in either field order. */
/** n5 (review of 2026-12-02): on agent-gw a sandbox that sends spoofed packets makes the kernel log "martian source" and
 *  "ll header" lines at warning (thousands an hour, left to the guard), which could keep agent-gw's kernelwarn band cut
 *  every hour. agent-gw's script drops them on the guest, kernel transport only, in either field order, as it drops the
 *  agw- lines; every other VM keeps them (there they are news). Still a FIXED script: the broker picks one of the two by
 *  the VM's name, and nothing from the request reaches the guest. */
const GW_DROP = ["IPv4: martian source ", "ll header: "].map((p) => ` -e '"_TRANSPORT":"kernel".*"MESSAGE":"${p}' -e '"MESSAGE":"${p}.*"_TRANSPORT":"kernel"'`).join("");
/** Roadmap 0.5 (ruling R1, 2026-12-10): on agent-gw every sandbox login as the jump user makes sshd log one "Certificate does
 *  not contain an authorized principal" error per other owner's cert-authority line, then "Accepted publickey for jump ...
 *  ED25519-CERT" in the SAME sshd process. The agent classifies an error line as routine only when its pid has such an
 *  Accepted record seconds later (agent/src/logsweep.ts lineRule). The Accepted lines are priority info, outside every band,
 *  so agent-gw's script reads them once more, after the bands:
 *    - only records written BY an sshd process (_COMM=sshd-session or sshd: the journal's trusted field, which a local user's
 *      `logger -t sshd-session` cannot set), at priority info, in the same 65-minute window;
 *    - only those whose MESSAGE starts "Accepted publickey for jump from " and that name an ED25519-CERT key;
 *    - and it sends NO TEXT: one control line per login, SWEEP_ACCEPT|<pid>|<microseconds>, numbers only, at most
 *      SWEEP_ACCEPT_MAX, newest first like the bands (awk stops there; the parser enforces it again). A quoted '"' cannot occur inside a JSON value, so
 *      the "_PID" and "__REALTIME_TIMESTAMP" matches can only hit the real fields.
 *  No status line: an Accepted read that fails or is cut only leaves error lines unpaired, which the agent reports as watch
 *  (never routine), so a failure here can only make the sweep noisier, never quieter. */
export const SWEEP_ACCEPT_MAX = 2000;
export const ACCEPT_READ = `$j --since -65min -r -o json --no-pager --output-fields=MESSAGE,_PID -p 6..6 _COMM=sshd-session _COMM=sshd 2>/dev/null | grep -F '"MESSAGE":"Accepted publickey for jump from ' | grep -F ' ED25519-CERT ' | awk -v n=${SWEEP_ACCEPT_MAX} '{ p = ""; t = ""; if (match($0, /"_PID":"[0-9]+"/)) p = substr($0, RSTART + 8, RLENGTH - 9); if (match($0, /"__REALTIME_TIMESTAMP":"[0-9]+"/)) t = substr($0, RSTART + 24, RLENGTH - 25); if (p != "" && t != "") { if (++c > n) exit; print "SWEEP_ACCEPT|" p "|" t } }'
`;
/** The guest script for one VM: `gw` = agent-gw (also drops its martian lines, and reads its jump logins: ACCEPT_READ). */
export function journalSweep(gw: boolean): string { return `j="journalctl"; [ "$(id -u)" = 0 ] || j="sudo -n journalctl"
export LC_ALL=C
exec 3>&1
nok() { if [ "$1" = drop ]; then grep -v '"_TRANSPORT":"kernel"'; else cat; fi; }
band() {
b=$1 k=$2; shift 2
echo "SWEEP_BAND|$b"
e=$( { { $j "$@" --since -65min -r -o json --no-pager --output-fields=PRIORITY,MESSAGE,SYSLOG_IDENTIFIER,_SYSTEMD_UNIT,_TRANSPORT,_PID 2>&4 4>&-; echo "rc=$?" >&4; } | grep -v -e '"_TRANSPORT":"kernel".*"MESSAGE":"agw-' -e '"MESSAGE":"agw-.*"_TRANSPORT":"kernel"'${gw ? GW_DROP : ""} | nok "$k" | awk -v n=${SWEEP_BAND_LINES} -v m=${SWEEP_BAND_BYTES} -v b="$b" '{ s += length($0) + 1; if (NR > n || s > m) { print "SWEEP_CUT|" b; exit } print }' >&3; } 4>&1 )
rc=$(printf '%s\\n' "$e" | sed -n 's/^rc=//p' | tail -n 1)
err=$(printf '%s\\n' "$e" | grep -v '^rc=' | grep . | tail -n 1 | cut -c1-200)
echo "SWEEP_RC|$b|\${rc:-?}|$err"
}
${SWEEP_BANDS.map((x) => `band ${x.name} ${x.kernel} -p ${x.prio}${x.kernel === "only" ? " _TRANSPORT=kernel" : ""}`).join("\n")}
${gw ? ACCEPT_READ : ""}`; }
/** WINDOWS (housekeeping, owner's decision 2026-12-03 "all four"; 2026-12-04): the System and Application event logs of
 *  a Windows guest, Critical, Error and Warning, for the last 65 minutes, in THE SAME WIRE FORMAT as the journal sweep,
 *  so parseJournal reads it unchanged. A fixed PowerShell script on stdin (powershell -Command -), no arguments reach
 *  the guest. The Security log is NOT read: Sentinel already collects it (Azure Arc), and this read is about the
 *  machine's own health. Each event becomes one JSON record shaped like a journal record:
 *    __REALTIME_TIMESTAMP  microseconds since 1970 (from TimeCreated)
 *    PRIORITY              Critical -> 2 (band crit), Error -> 3 (band err), Warning -> 4 (band warning)
 *    SYSLOG_IDENTIFIER     "win:<log>/<provider>/<event id>", the kind of event (the agent groups Windows events by it,
 *                          never by message text: event texts vary from one repeat to the next)
 *    MESSAGE               the event's text, whitespace folded, at most SWEEP_MAX_MSG characters (cut on the guest)
 *  The kernel bands are sent empty (Windows has no such split). Each band reads at most SWEEP_BAND_LINES + 1 events
 *  (newest first, as Get-WinEvent returns them) and marks itself cut past SWEEP_BAND_LINES. "No events found" is a
 *  clean, empty band; any other error is the band's exit 1 with the first 200 characters of its message. Output is
 *  UTF-8 (set first: Windows PowerShell 5.1 writes the console code page otherwise). powershell -Command - runs standard
 *  input LINE BY LINE, so every statement, the function included, is on one line (as INV_WINDOWS). */
export const WIN_SWEEP = String.raw`$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'; [Console]::OutputEncoding = [Text.Encoding]::UTF8
$since = (Get-Date).AddMinutes(-65); $n = ${SWEEP_BAND_LINES}; $max = ${SWEEP_MAX_MSG}
function Band($b, $level, $prio) { "SWEEP_BAND|$b"; if ($level -eq 0) { "SWEEP_RC|$b|0|"; return }; $rc = 0; $err = ''; $ev = @(); try { $ev = @(Get-WinEvent -FilterHashtable @{ LogName = 'System', 'Application'; Level = $level; StartTime = $since } -MaxEvents ($n + 1)) } catch { if ($_.FullyQualifiedErrorId -notlike 'NoMatchingEventsFound*') { $rc = 1; $err = ($_.Exception.Message -replace '[\r\n|]', ' '); if ($err.Length -gt 200) { $err = $err.Substring(0, 200) } } }; $i = 0; foreach ($e in $ev) { if ($i -ge $n) { "SWEEP_CUT|$b"; break }; $i++; $m = [string]$e.Message; if (-not $m) { $m = "(no message text) event $($e.Id)" }; $m = ($m -replace '\s+', ' ').Trim(); if ($m.Length -gt $max) { $m = $m.Substring(0, $max) }; $us = [string]([DateTimeOffset]$e.TimeCreated).ToUnixTimeMilliseconds() + '000'; $o = [ordered]@{ '__REALTIME_TIMESTAMP' = $us; 'PRIORITY' = [string]$prio; 'SYSLOG_IDENTIFIER' = ('win:' + $e.LogName + '/' + $e.ProviderName + '/' + $e.Id); 'MESSAGE' = $m }; $o | ConvertTo-Json -Compress }; "SWEEP_RC|$b|$rc|$err" }
Band kernel 0 0
Band kernelwarn 0 0
Band crit 1 2
Band err 2 3
Band warning 3 4
`;
/** The script every swept VM but agent-gw gets; JOURNAL_SWEEP_GW is agent-gw's. */
export const JOURNAL_SWEEP = journalSweep(false);
export const JOURNAL_SWEEP_GW = journalSweep(true);
/** The control lines of the wire format (above). Matched only on short lines, so a huge record is never run through them. */
const CTL = /^SWEEP_(BAND|CUT|RC)\|([a-z]{1,16})(?:\|([^|]*)\|(.*))?$/;
const CTL_MAX = 600;

/** pid: the journal's trusted _PID (journald sets it from the sending process), when the record has one (roadmap 0.5). */
export type JournalLine = { t: string; prio: number; unit: string; msg: string; pid?: number };

/** On the sandbox gateway, the kernel's martian-source drops (and the "ll header" dump printed with each) are sandbox
 *  traffic that the guard already counts (guard.ts, rule G1): left to the guard, as the agw- lines are, so the sweep
 *  does not report the same traffic twice. On every other VM they are kept. */
export function dropGuardLines(vmName: string, lines: JournalLine[]): JournalLine[] {
	if (vmName !== "agent-gw") return lines;
	// agw-: the guest script already drops these kernel lines (JOURNAL_SWEEP); kept here as a backstop, for agent-gw only.
	return lines.filter((l) => !(l.unit === "kernel" || l.unit === "") || !/^(IPv4: martian source |ll header: |agw-)/.test(l.msg));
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

/** One journal record as the parser returns it, or undefined (and the caller counts it bad). */
function record(l: string): JournalLine | undefined {
	let o: any;
	try { o = JSON.parse(l); } catch { return undefined; }
	const msg = journalText(o?.MESSAGE);
	const us = Number(o?.__REALTIME_TIMESTAMP);
	const prio = Number(o?.PRIORITY);
	if (typeof msg !== "string" || !msg.trim() || !Number.isFinite(us) || !Number.isInteger(prio)) return undefined;
	// A finite number can still lie outside the range of a Date (about 8.64e18 microseconds either way), and then
	// toISOString() throws RangeError: one such record from one guest failed the whole sweep for every guest (F04).
	const when = new Date(Math.floor(us / 1000));
	if (Number.isNaN(when.getTime())) return undefined;
	// _PID: digits only, a positive safe integer; anything else is left out (the line then cannot be paired: roadmap 0.5).
	const pidText = typeof o?._PID === "string" && /^\d{1,10}$/.test(o._PID) ? Number(o._PID) : NaN;
	return {
		...(Number.isSafeInteger(pidText) && pidText > 0 ? { pid: pidText } : {}),
		t: when.toISOString(),
		prio: Math.min(Math.max(prio, 0), 7),
		unit: printable(String(journalText(o?._SYSTEMD_UNIT) ?? journalText(o?.SYSLOG_IDENTIFIER) ?? "")).slice(0, 80),
		msg: printable(msg).slice(0, SWEEP_MAX_MSG),
	};
}

export type ParsedJournal = {
	lines: JournalLine[]; bad: number;
	/** true when any band was cut (cap reached, or the band never finished) */
	truncated: boolean;
	/** the bands whose read was capped: the guest's own cut marker, or records past the cap (a guest that ignores it) */
	cut: SweepBand[];
	/** the bands with no status line: the output ended (or was cut off) before them */
	unfinished: SweepBand[];
	status: "ok" | "failed"; detail?: string;
	/** agent-gw's jump logins (ACCEPT_READ): sshd process id and time, numbers only, at most SWEEP_ACCEPT_MAX */
	accepted: { pid: number; t: string }[];
};

/** Parse the guest's banded `journalctl -o json` output (JOURNAL_SWEEP) into bounded records, in journal order (oldest
 *  first; each band arrives newest first). Lines that are not JSON, or have no usable message, are counted in `bad`
 *  (never thrown: one odd record must not lose the rest). MESSAGE can be an array of bytes when the text is not valid
 *  UTF-8: decoded leniently.
 *  F26 bounds (see the header): one pass over the text; exactly the bands of SWEEP_BANDS, each once, in order (an
 *  unexpected control line ends the parse as a protocol error, keeping what was read); at most SWEEP_BAND_LINES records
 *  parsed per band; lines past a band's cap and lines outside any band are only counted. Lines of a band that never got
 *  its status line are kept (a read cut off by a limit keeps what arrived), and the band is named in `unfinished`. */
export function parseJournal(out: string): ParsedJournal {
	type Band = { name: SweepBand; lines: JournalLine[]; cut: boolean; seen: number; rc?: string; err?: string };
	const bands: Band[] = [];
	let open: Band | undefined, bad = 0, outside = 0, protocol: string | undefined;
	/** B1 (review of 2026-12-02): skip ahead to the next control line. Used once a band has had SWEEP_BAND_LINES lines
	 *  EXAMINED (records and junk alike), and once OUTSIDE_MAX lines outside any band were seen: the rest is not walked
	 *  line by line (32 MiB of "a\n" took 35 s when every junk line went through JSON.parse), only searched with one
	 *  native indexOf for the next "\nSWEEP_" (a control line always starts a line). Lines skipped this way are not
	 *  counted in `bad`; the band is marked cut, so the skip is reported. */
	const OUTSIDE_MAX = 1000;
	const skipToControl = (from: number) => { const i = out.indexOf("\nSWEEP_", from - 1); return i < 0 ? out.length : i + 1; };
	/** Roadmap 0.5: SWEEP_ACCEPT|<pid>|<microseconds> lines OUTSIDE any band (agent-gw's ACCEPT_READ). Short, numbers only; at
	 *  most SWEEP_ACCEPT_MAX are kept. Past the cap, once every band is closed, the rest of the output is not walked. */
	const accepted: { pid: number; t: string }[] = [];
	const ACCEPT = /^SWEEP_ACCEPT\|(\d{1,10})\|(\d{1,19})$/;
	for (let pos = 0; pos < out.length && !protocol;) {
		let end = out.indexOf("\n", pos);
		if (end < 0) end = out.length;
		const l = out.slice(pos, end);
		pos = end + 1;
		if (!l.trim()) continue;
		if (!open && l.length <= 40 && l.startsWith("SWEEP_ACCEPT|")) {
			// The cap is checked BEFORE anything is kept, wherever the lines come (a guest may print them before or between the
			// bands): past it, the rest is skipped to the next band marker (or the end) with one native search.
			if (accepted.length >= SWEEP_ACCEPT_MAX) {
				if (bands.length === SWEEP_BANDS.length) break;
				const i = out.indexOf("\nSWEEP_BAND|", pos - 1); pos = i < 0 ? out.length : i + 1; continue;
			}
			const a = ACCEPT.exec(l);
			const pid = a ? Number(a[1]) : NaN, when = a ? new Date(Math.floor(Number(a[2]) / 1000)) : new Date(NaN);
			if (a && Number.isSafeInteger(pid) && pid > 0 && !Number.isNaN(when.getTime())) accepted.push({ pid, t: when.toISOString() });
			else { bad++; if (++outside >= OUTSIDE_MAX) pos = skipToControl(pos); }
			continue;
		}
		const m = l.length <= CTL_MAX && l.startsWith("SWEEP_") ? CTL.exec(l) : null;
		if (m) {
			const [, kind, name, rc, err] = m;
			if (kind === "BAND") {
				const want = SWEEP_BANDS[bands.length]?.name;
				if (open || name !== want || rc !== undefined) { protocol = `unexpected band marker ${name} (expected ${want ?? "none"})`; break; }
				open = { name: want, lines: [], cut: false, seen: 0 };
				bands.push(open);
			} else if (!open || name !== open.name || (kind === "CUT") !== (rc === undefined)) {
				protocol = `unexpected ${kind === "CUT" ? "cut marker" : "status line"} for ${name}`; break;
			} else if (kind === "CUT") open.cut = true;
			else { open.rc = rc; open.err = err; open = undefined; }
			continue;
		}
		if (!open) { bad++; if (++outside >= OUTSIDE_MAX) pos = skipToControl(pos); continue; }
		// A guest that ignores the cap (its awk is not ours) cannot make the broker examine more: once SWEEP_BAND_LINES
		// lines (records or junk) were examined in this band, the rest of the band is skipped and the band is cut.
		if (open.seen >= SWEEP_BAND_LINES) { open.cut = true; pos = skipToControl(pos); continue; }
		open.seen++;
		const r = record(l);
		if (r) open.lines.push(r); else bad++;
	}
	const unfinished = SWEEP_BANDS.map((x) => x.name).filter((n) => !bands.some((b) => b.name === n && b.rc !== undefined));
	const cut = bands.filter((b) => b.cut).map((b) => b.name);
	// A band is read when journalctl exited 0, or when the band was cut (journalctl then only met the closed pipe: 141 =
	// 128 + SIGPIPE, or 1 if it reports EPIPE itself; not checked on a real guest). The first band that failed names why.
	const failedBand = bands.find((b) => b.rc !== undefined && b.rc !== "0" && !b.cut);
	const detail = protocol ? `the sweep output broke its format: ${printable(protocol).slice(0, 120)}`
		: failedBand ? `journalctl exit ${printable(failedBand.rc!).slice(0, 8)} in band ${failedBand.name}${failedBand.err?.trim() ? `: ${printable(failedBand.err)}` : ""}`.slice(0, 200)
		: unfinished.length ? `the sweep script ended before the status line of band(s) ${unfinished.join(", ")} (output cut short?)` : undefined;
	// Journal order across bands: each band reversed to oldest first, then a STABLE sort by time, so records of one band
	// with the same millisecond keep their journal order (sweepRedactKeys pairs a key's lines in this order).
	const lines = bands.flatMap((b) => b.lines.reverse()).sort((x, y) => (x.t < y.t ? -1 : x.t > y.t ? 1 : 0));
	return { lines, bad, truncated: cut.length > 0 || unfinished.length > 0, cut, unfinished, status: detail ? "failed" : "ok", ...(detail ? { detail } : {}), accepted };
}

/** A complete, well-formed guest output for the self-tests: the given records per band (as the guest sends them, newest
 *  first), every band closed with exit 0 unless `rc` or `cut` says otherwise. Exported for the agent's unit tests. */
/** `trailer`: raw lines after the bands (agent-gw's SWEEP_ACCEPT lines, roadmap 0.5). */
export function sweepWire(records: Partial<Record<SweepBand, string[]>>, opts: { rc?: Partial<Record<SweepBand, string>>; cut?: SweepBand[]; stopAfter?: SweepBand; trailer?: string[] } = {}): string {
	const out: string[] = [];
	for (const { name } of SWEEP_BANDS) {
		out.push(`SWEEP_BAND|${name}`, ...(records[name] ?? []));
		if (opts.cut?.includes(name)) out.push(`SWEEP_CUT|${name}`);
		out.push(`SWEEP_RC|${name}|${opts.rc?.[name] ?? (opts.cut?.includes(name) ? "141" : "0")}|`);
		if (opts.stopAfter === name) break;
	}
	out.push(...(opts.trailer ?? []));
	return out.join("\n") + "\n";
}

/** Self-test checks for the parser (run by `node broker.ts --selftest`). */
export function logsweepSelftest(check: (name: string, ok: boolean, detail?: string) => void) {
	const rec = (o: object) => JSON.stringify({ __REALTIME_TIMESTAMP: "1764540000123456", PRIORITY: "3", _SYSTEMD_UNIT: "x.service", MESSAGE: "boom", ...o });
	const a = parseJournal(sweepWire({ err: [rec({}), "not json", rec({ MESSAGE: [104, 105] }), rec({ MESSAGE: "" }), rec({ PRIORITY: "9", MESSAGE: "a\n  b" }), ""] }));
	check("logsweep: JSON records parsed, junk counted not thrown", a.lines.length === 3 && a.bad === 2 && !a.truncated && a.status === "ok", JSON.stringify(a));
	check("logsweep: timestamp, priority and unit kept", a.lines.some((l) => l.t === "2025-11-30T22:00:00.123Z" && l.prio === 3 && l.unit === "x.service" && l.msg === "boom"), JSON.stringify(a.lines));
	check("logsweep: byte-array MESSAGE decoded; whitespace folded; priority clamped", a.lines.some((l) => l.msg === "hi") && a.lines.some((l) => l.msg === "a b" && l.prio === 7));
	const long = parseJournal(sweepWire({ warning: [rec({ MESSAGE: "x".repeat(5000) })] }));
	check("logsweep: a long message is cut to SWEEP_MAX_MSG", long.lines[0].msg.length === SWEEP_MAX_MSG);
	// F04: a finite timestamp beyond the range of a Date (about 8.64e18 microseconds either way) once threw RangeError in
	// toISOString(), which failed the whole sweep for every guest; it must be one bad record, nothing thrown.
	let odd: ReturnType<typeof parseJournal> | undefined, oddErr = "";
	try { odd = parseJournal(sweepWire({ err: [rec({ __REALTIME_TIMESTAMP: "8650000000000000000" }), rec({ __REALTIME_TIMESTAMP: "-1e30" }), rec({ __REALTIME_TIMESTAMP: "8640000000000000000" }), rec({})] })); }
	catch (e: any) { oddErr = String(e?.message ?? e); }
	check("logsweep: a timestamp outside the Date range is a bad record, never thrown", !!odd && odd.bad === 2 && odd.lines.length === 2, oddErr || JSON.stringify(odd));
	// E104: journalctl writes any field with non-printable bytes as an array of bytes, the unit too; String(array) gave
	// "117,110,..." as the unit name. Both unit fields are decoded the same way as MESSAGE.
	const bu = parseJournal(sweepWire({ err: [rec({ _SYSTEMD_UNIT: [117, 110, 105, 116], __REALTIME_TIMESTAMP: "1764540000000002" }), rec({ _SYSTEMD_UNIT: undefined, SYSLOG_IDENTIFIER: [107, 101, 114, 110, 101, 108], __REALTIME_TIMESTAMP: "1764540000000001" })] }));
	check("logsweep: a unit name in byte-array form is decoded, not joined as numbers", bu.lines.map((l) => l.unit).sort().join(",") === "kernel,unit", JSON.stringify(bu.lines.map((l) => l.unit)));
	// F03 (ingress): guest text reaches the Watch feed and the operator's terminal. ESC, BEL, BS and C1 controls (here
	// U+009B, the one-byte CSI), from the string form and from the byte-array form, and a line break in the unit, must
	// all leave the parser in a visible, encoded form; nothing below 0x20, no DEL, no C1 character.
	const ctl = /[\x00-\x1f\x7f-\x9f]/;
	const hostile = parseJournal(sweepWire({ crit: [rec({ MESSAGE: "a\x1b[1A\x1b[2K\x07\x08b\u009bc", _SYSTEMD_UNIT: "x\n.service" }), rec({ MESSAGE: [27, 91, 50, 74, 104, 27, 93] })] }));
	check("logsweep: control characters in a message or unit leave the parser only as visible escapes",
		hostile.lines.length === 2 && hostile.lines.every((l) => !ctl.test(l.msg) && !ctl.test(l.unit)) && hostile.lines.some((l) => l.msg.startsWith("a\\x1b[1A") && l.unit === "x .service"),
		JSON.stringify(hostile.lines));
	const k = (msg: string) => ({ t: "x", prio: 4, unit: "kernel", msg });
	const gw = dropGuardLines("agent-gw", [k("IPv4: martian source 192.0.2.1 from 10.99.0.5, on dev enX2"), k("ll header: 00000000: 02 00"), k("EXT4-fs error")]);
	check("logsweep: agent-gw's martian lines are left to the guard; other kernel lines kept; other VMs untouched",
		gw.length === 1 && gw[0].msg === "EXT4-fs error" && dropGuardLines("rhel-01", [k("IPv4: martian source 192.0.2.1 from 10.99.0.5, on dev enX2")]).length === 1);
	check("logsweep: the guest script drops agent-gw's nftables lines (kernel transport only) and caps every band",
		JOURNAL_SWEEP.includes(`"MESSAGE":"agw-`) && JOURNAL_SWEEP.includes("_TRANSPORT") && !JOURNAL_SWEEP.includes(`grep -v '"MESSAGE":"agw-'`)
		&& JOURNAL_SWEEP.includes(`-v n=${SWEEP_BAND_LINES} -v m=${SWEEP_BAND_BYTES}`) && JOURNAL_SWEEP.includes("LC_ALL=C"));
	// E017: the guest reports journalctl's own exit status per band; a guest whose journal could not be read (sudo refused,
	// journalctl failed) is "failed" with the error's last line, never "ok with 0 lines".
	const st = (out: string) => { const p = parseJournal(out); return `${p.status}|${p.detail ?? ""}|${p.lines.length}|${p.bad}`; };
	const sudoFail = SWEEP_BANDS.map((x) => `SWEEP_BAND|${x.name}\nSWEEP_RC|${x.name}|1|sudo: a password is required`).join("\n");
	check("logsweep: the status lines decide the source's status (ok, failed with the error, missing = failed)",
		st(sweepWire({ err: [rec({})] })) === "ok||1|0"
		&& st(sudoFail) === "failed|journalctl exit 1 in band kernel: sudo: a password is required|0|0"
		&& st(sweepWire({}, { rc: { err: "1" } }).replace("SWEEP_RC|err|1|", "SWEEP_RC|err|1|journalctl: bad option\x1b[2K")) === "failed|journalctl exit 1 in band err: journalctl: bad option\\x1b[2K|0|0"
		&& /^failed\|the sweep script ended before the status line of band\(s\) kernelwarn, crit, err, warning/.test(st(sweepWire({ kernel: [rec({})] }, { stopAfter: "kernel" })))
		&& /^failed\|the sweep script ended before .*kernel, kernelwarn, crit, err, warning/.test(st(""))
		&& /^failed\|/.test(st(rec({}))),
		[st(sweepWire({ err: [rec({})] })), st(sudoFail), st(""), st(rec({}))].join(" ; "));

	// F26: the bands. A warning flood that fills its band hides nothing in the other bands; the cut is reported.
	const at = (i: number) => String(1764540000000000 + i * 1000);
	const flood = Array.from({ length: SWEEP_BAND_LINES }, (_, i) => rec({ PRIORITY: "4", MESSAGE: `x${i}`, _SYSTEMD_UNIT: "user-1000.slice", __REALTIME_TIMESTAMP: at(SWEEP_BAND_LINES - i) }));
	const f = parseJournal(sweepWire({ kernel: [rec({ PRIORITY: "2", MESSAGE: "kernel BUG at mm/slub.c", _SYSTEMD_UNIT: undefined, SYSLOG_IDENTIFIER: "kernel", __REALTIME_TIMESTAMP: at(5000) })],
		crit: [rec({ PRIORITY: "2", MESSAGE: "sshd crit", __REALTIME_TIMESTAMP: at(4000) })], warning: flood }, { cut: ["warning"] }));
	check("F26: a warning flood that fills its band leaves the kernel and crit lines read; the source is ok but truncated, the cut band named",
		f.status === "ok" && f.truncated && f.cut.join() === "warning" && f.unfinished.length === 0 && f.lines.length === SWEEP_BAND_LINES + 2
		&& f.lines.some((l) => l.msg === "kernel BUG at mm/slub.c") && f.lines.some((l) => l.msg === "sshd crit"), JSON.stringify({ s: f.status, cut: f.cut, n: f.lines.length, d: f.detail }));
	check("F26: lines come out in journal order (oldest first) across bands, each band arriving newest first",
		f.lines.every((l, i) => i === 0 || f.lines[i - 1].t <= l.t) && f.lines[f.lines.length - 1].msg === "kernel BUG at mm/slub.c" && f.lines[0].msg === `x${SWEEP_BAND_LINES - 1}`);
	// A guest that ignores the cap (its own awk, or root rewriting the script) sends more: the broker parses at most the cap.
	const over = parseJournal(sweepWire({ warning: [...flood, ...flood, ...flood] }));
	check("F26: records past a band's cap are counted as a cut, never parsed (the broker's own bound)",
		over.lines.length === SWEEP_BAND_LINES && over.cut.join() === "warning" && over.truncated && over.status === "ok", JSON.stringify({ n: over.lines.length, cut: over.cut }));
	// The second attempt's flaw: any number of passes, merged records x passes. Now: a repeated, unknown or out-of-order
	// band marker ends the parse as a protocol error (failed), keeping what was read.
	const extra = sweepWire({ kernel: [rec({})] }) + sweepWire({ kernel: [rec({})] });
	const unknown = "SWEEP_BAND|kernel\n" + rec({}) + "\nSWEEP_RC|kernel|0|\nSWEEP_BAND|bogus\n" + rec({}) + "\n";
	const outOfOrder = "SWEEP_BAND|err\n" + rec({}) + "\nSWEEP_RC|err|0|\n";
	const pe = [parseJournal(extra), parseJournal(unknown), parseJournal(outOfOrder)];
	check("F26: extra, unknown or out-of-order band markers end the parse as a protocol error (no unbounded passes)",
		pe.every((p) => p.status === "failed" && /broke its format/.test(p.detail ?? "")) && pe[0].lines.length === 1 && pe[1].lines.length === 1 && pe[2].lines.length === 0,
		JSON.stringify(pe.map((p) => [p.status, p.detail, p.lines.length])));
	// Bounded work whatever the guest sends: 32 MiB of short lines (records, junk, and stray status lines outside a band)
	// is parsed in one pass; at most SWEEP_BANDS.length x SWEEP_BAND_LINES records are parsed. Measured, not assumed: under 3 s here.
	const junk = "y\n".repeat(4_000_000) + "SWEEP_RC|kernel|0|\n";
	const many = SWEEP_BANDS.map((x) => `SWEEP_BAND|${x.name}\n${(rec({}) + "\n").repeat(SWEEP_BAND_LINES * 3)}SWEEP_RC|${x.name}|0|`).join("\n");
	const t0 = Date.now(); const pj = parseJournal(junk); const pm = parseJournal(many); const ms = Date.now() - t0;
	check("F26: hostile output (8 MiB of junk lines; 45,000 records over 5 bands) is parsed in bounded time and records",
		pj.status === "failed" && pj.lines.length === 0 && pm.lines.length === SWEEP_BANDS.length * SWEEP_BAND_LINES && pm.cut.length === SWEEP_BANDS.length && ms < 3000,
		`${ms} ms; ${pj.status}/${pj.lines.length}; ${pm.lines.length} ${pm.cut.join()}`);
	check("n5: agent-gw's script drops kernel martian and ll header lines (either field order); other VMs' script keeps them",
		JOURNAL_SWEEP_GW.includes(`"_TRANSPORT":"kernel".*"MESSAGE":"IPv4: martian source `) && JOURNAL_SWEEP_GW.includes(`"MESSAGE":"ll header: .*"_TRANSPORT":"kernel"`)
		&& !JOURNAL_SWEEP.includes("martian") && JOURNAL_SWEEP_GW.replace(GW_DROP, "").replace(ACCEPT_READ, "") === JOURNAL_SWEEP);
	// Roadmap 0.5: the trusted _PID on every record; agent-gw's jump logins as numbers only, outside the bands.
	check("0.5: every band asks for the trusted _PID field; only agent-gw's script reads the jump logins, from sshd's own process, info only",
		(JOURNAL_SWEEP.match(/--output-fields=PRIORITY,MESSAGE,SYSLOG_IDENTIFIER,_SYSTEMD_UNIT,_TRANSPORT,_PID /g) ?? []).length === 1 && JOURNAL_SWEEP_GW.includes(ACCEPT_READ) && !JOURNAL_SWEEP.includes("SWEEP_ACCEPT")
		&& ACCEPT_READ.includes("-p 6..6 _COMM=sshd-session _COMM=sshd ") && ACCEPT_READ.includes(`grep -F '"MESSAGE":"Accepted publickey for jump from '`) && ACCEPT_READ.includes(`print "SWEEP_ACCEPT|" p "|" t`));
	const pidRec = parseJournal(sweepWire({ err: [rec({ _PID: "4242" }), rec({ _PID: "12x", __REALTIME_TIMESTAMP: "1764540000123457" }), rec({ _PID: 77, __REALTIME_TIMESTAMP: "1764540000123458" })] },
		{ trailer: ["SWEEP_ACCEPT|4242|1764540000500000", "SWEEP_ACCEPT|0|1764540000500000", "SWEEP_ACCEPT|12|abc", "SWEEP_ACCEPT|4242|1764540000600000|extra"] }));
	check("0.5: a record's _PID becomes its pid (digits only); SWEEP_ACCEPT lines give numbers only, malformed ones counted bad",
		pidRec.status === "ok" && pidRec.lines.filter((l) => l.pid === 4242).length === 1 && pidRec.lines.filter((l) => l.pid === undefined).length === 2
		&& pidRec.accepted.length === 1 && pidRec.accepted[0].pid === 4242 && pidRec.accepted[0].t === "2025-11-30T22:00:00.500Z" && pidRec.bad === 3, JSON.stringify(pidRec));
	const inBand = parseJournal(`SWEEP_BAND|kernel\nSWEEP_ACCEPT|5|1764540000500000\nSWEEP_RC|kernel|0|\n` + sweepWire({}).split("\n").slice(2).join("\n"));
	check("0.5: a SWEEP_ACCEPT line inside a band is junk, not a login", inBand.accepted.length === 0 && inBand.bad === 1 && inBand.status === "ok", JSON.stringify(inBand));
	const manyAcc = Array.from({ length: SWEEP_ACCEPT_MAX + 500 }, (_, i) => `SWEEP_ACCEPT|${i + 1}|1764540000500000`);
	const pa = parseJournal(sweepWire({}, { trailer: manyAcc }));
	check("0.5: at most SWEEP_ACCEPT_MAX logins are kept", pa.accepted.length === SWEEP_ACCEPT_MAX && pa.status === "ok", String(pa.accepted.length));
	const t0a = Date.now();
	const ahead = parseJournal(Array.from({ length: 200_000 }, (_, i) => `SWEEP_ACCEPT|${i + 1}|1764540000500000`).join("\n") + "\n" + sweepWire({ err: [rec({})] }));
	const tAhead = Date.now() - t0a;
	check("0.5: logins printed BEFORE the bands are capped too, quickly, and the bands after them are still read",
		ahead.accepted.length === SWEEP_ACCEPT_MAX && ahead.lines.length === 1 && ahead.status === "ok" && tAhead < 1000, `${ahead.accepted.length} ${ahead.lines.length} ${ahead.status} ${tAhead} ms`);
	// B1 (review): 32 MiB of in-band junk ("a" lines: every one fails JSON.parse) is bounded by lines EXAMINED, not records.
	const junkBand = "SWEEP_BAND|kernel\n" + "a\n".repeat(16 * 1024 * 1024) + "SWEEP_RC|kernel|0|\n";
	const tj0 = Date.now(); const pjb = parseJournal(junkBand + sweepWire({}).split("\n").slice(2).join("\n")); const tj = Date.now() - tj0;
	check("B1: 32 MiB of in-band junk lines parses in under 1 s; the band is cut, at most SWEEP_BAND_LINES lines examined, later bands still read",
		tj < 1000 && pjb.cut.includes("kernel") && pjb.bad === SWEEP_BAND_LINES && pjb.unfinished.length === 0, `${tj} ms; bad ${pjb.bad}; cut ${pjb.cut}; unfinished ${pjb.unfinished}`);
	const junkOut = "a\n".repeat(16 * 1024 * 1024) + sweepWire({ err: [rec({})] });
	const to0 = Date.now(); const pjo = parseJournal(junkOut); const to = Date.now() - to0;
	check("B1: 32 MiB of junk outside any band parses in under 1 s and the bands after it are read", to < 1000 && pjo.lines.length === 1 && pjo.status === "ok", `${to} ms; ${pjo.status} ${pjo.lines.length}`);
	// A read cut off by the broker's limit: the bands that arrived keep their lines; the rest are named unfinished.
	const cutOff = sweepWire({ kernel: [rec({ PRIORITY: "1", MESSAGE: "k" })], crit: [rec({ PRIORITY: "2", MESSAGE: "c" })] }, { stopAfter: "crit" }) + `SWEEP_BAND|err\n${rec({})}\n{"PRIORI`;
	const co = parseJournal(cutOff);
	check("F26: a read that stops mid-band keeps the finished bands' lines and the partial band's whole records; the rest are unfinished",
		co.lines.length === 3 && co.bad === 1 && co.unfinished.join() === "err,warning" && co.truncated && co.status === "failed", JSON.stringify({ n: co.lines.length, b: co.bad, u: co.unfinished, d: co.detail }));
	check("logsweep: a band cut by its cap (journalctl ended by the closed pipe, 141) is ok; 141 without a cut is not",
		parseJournal(sweepWire({ err: flood }, { cut: ["err"] })).status === "ok" && parseJournal(sweepWire({ err: [rec({})] }, { rc: { err: "141" } })).status === "failed");
	check("F26: the guest script reads every band newest first, in SWEEP_BANDS order, kernel lines only in the kernel band",
		JOURNAL_SWEEP.includes(" -r -o json") && SWEEP_BANDS.every((x, i) => JOURNAL_SWEEP.indexOf(`band ${x.name} `) > (i ? JOURNAL_SWEEP.indexOf(`band ${SWEEP_BANDS[i - 1].name} `) : 0))
		&& JOURNAL_SWEEP.includes("band kernel only -p 0..3 _TRANSPORT=kernel") && JOURNAL_SWEEP.includes("band kernelwarn only -p 4..4 _TRANSPORT=kernel")
		&& JOURNAL_SWEEP.includes("band warning drop -p 4..4"));
	// agent-gw: a sandbox's spoofed traffic fills the kernel WARNING band with martian lines; a kernel error is still read.
	const martians = Array.from({ length: SWEEP_BAND_LINES }, (_, i) => rec({ PRIORITY: "4", MESSAGE: `IPv4: martian source 10.99.0.5 from 192.0.2.${i % 250}, on dev enX2`, _SYSTEMD_UNIT: undefined, SYSLOG_IDENTIFIER: "kernel", __REALTIME_TIMESTAMP: at(i) }));
	const gwr = parseJournal(sweepWire({ kernel: [rec({ PRIORITY: "3", MESSAGE: "EXT4-fs error (device xvda2)", _SYSTEMD_UNIT: undefined, SYSLOG_IDENTIFIER: "kernel", __REALTIME_TIMESTAMP: at(9000) })], kernelwarn: martians }, { cut: ["kernelwarn"] }));
	check("F26: martian lines that fill agent-gw's kernel warning band leave its kernel errors read (the cut is named)",
		gwr.status === "ok" && gwr.cut.join() === "kernelwarn" && dropGuardLines("agent-gw", gwr.lines).map((l) => l.msg).join() === "EXT4-fs error (device xvda2)", JSON.stringify({ cut: gwr.cut, n: gwr.lines.length }));
}
