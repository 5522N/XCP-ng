// Roadmap 2.3 (incident reports), Task 4: self-test of reports-log.ts (the LOG.md route's validation and line builders,
// its idempotency per (id, shape), the "alive" gate and the report push titles). Pure: fakes for the VM list, the LOG.md
// appender and today's LOG text; nothing here touches the live LOG.md or the state folder. Run from broker.ts --selftest
// like the other self-tests (never import broker.ts here: importing it starts a live broker).
import { createReportsGate, createReportsLog, loggedInDay, notifyTitleKind, REPORT_LOG_PREFIX, REPORT_PUSH_BODY, REPORT_PUSH_TITLES, reportLogLine, ReportsError, REPORTS_ALIVE_MS } from "./reports-log.ts";

type Check = (name: string, ok: boolean, detail?: string) => void;

/** The status of a ReportsError thrown by fn (sync or async), "ok" when it returns, or the error text for anything else. */
async function statusOf(fn: () => unknown): Promise<string> {
	try { await fn(); return "ok"; } catch (e: any) { return e instanceof ReportsError ? String(e.status) : `other: ${String(e?.message ?? e).slice(0, 80)}`; }
}
/** One check that cannot stop the self-test: a throw is a FAIL with its message (so the red step lists every case). */
async function safe(check: Check, name: string, fn: () => Promise<[boolean, string?]> | [boolean, string?]) {
	try { const [ok, detail] = await fn(); check(name, ok, detail); } catch (e: any) { check(name, false, `threw: ${String(e?.message ?? e).slice(0, 160)}`); }
}

export async function reportsSelftest(check: Check) {
	const VMS = ["lab-a", "lab-b"];
	const open = { id: "r-abc123", shape: "open", kind: "serious", scope: "host", firstDuty: "hardware", observe: false };
	const close = { id: "r-abc123", shape: "close", kind: "standard", scope: ["lab-a"], minutes: 22, alerts: 20,
		guestsDown: [{ vm: "lab-a", minutes: 12 }, { vm: "lab-b", minutes: 3 }], cause: "Fans ramped after the power-on.", observe: false };

	// ---- the two line shapes (plan, Global Constraints), exact text ----
	await safe(check, "reports LOG: the open line is exact (kind, host scope, first alert duty)", () => {
		const r = reportLogLine(open, VMS);
		return [r.id === "r-abc123" && r.shape === "open" && r.line === "incident r-abc123 opened: serious, host, first alert hardware", r.line];
	});
	await safe(check, "reports LOG: the open line with VM scope and observe ends ' (observe)'; a VM not in the list reads 'a VM'", () => {
		const r = reportLogLine({ ...open, kind: "standard", scope: ["lab-a", "ghost-vm"], firstDuty: "logs", observe: true }, VMS);
		return [r.line === "incident r-abc123 opened: standard, lab-a, a VM, first alert logs (observe)", r.line];
	});
	await safe(check, "reports LOG: the close line is exact (minutes, alerts, guests down with minutes, the cause line)", () => {
		const r = reportLogLine(close, VMS);
		return [r.shape === "close" && r.line === "incident r-abc123 closed after 22 min: 20 alerts, guests down: lab-a 12, lab-b 3, cause (probably): Fans ramped after the power-on.", r.line];
	});
	await safe(check, "reports LOG: the close line with no guests down and no cause, in observe: 'none', 'none', ' (observe)'", () => {
		const r = reportLogLine({ ...close, guestsDown: [], cause: undefined, observe: true }, VMS);
		return [r.line === "incident r-abc123 closed after 22 min: 20 alerts, guests down: none, cause (probably): none (observe)", r.line];
	});
	await safe(check, "reports LOG: guests down 'unknown' when the agent could not read them (never 'none')", () => {
		const r = reportLogLine({ ...close, guestsDown: "unknown" }, VMS);
		return [r.line === "incident r-abc123 closed after 22 min: 20 alerts, guests down: unknown, cause (probably): Fans ramped after the power-on.", r.line];
	});
	await safe(check, "reports LOG: an unknown VM in guests down reads 'a VM'; with no VM list (read failed) every name reads 'a VM'", () => {
		const a = reportLogLine({ ...close, guestsDown: [{ vm: "db-private-host", minutes: 5 }] }, VMS).line;
		const b = reportLogLine({ ...close, scope: ["lab-a"] }, null).line;
		const c = reportLogLine({ ...open, scope: ["lab-a", "lab-b"] }, null).line;
		return [a.includes("guests down: a VM 5,") && !a.includes("db-private") && b.includes("guests down: a VM 12, a VM 3,") && !/lab-/.test(b)
			&& c === "incident r-abc123 opened: serious, a VM, first alert hardware", JSON.stringify([a, b, c])];
	});
	await safe(check, "reports LOG: a 500-character cause is cut to 160 printable characters (first line only, control characters replaced)", () => {
		const cause = "A\tb" + "x".repeat(497) + "\nsecond line";
		const r = reportLogLine({ ...close, cause }, VMS);
		const got = r.line.split("cause (probably): ")[1] ?? "";
		return [got.length === 160 && got.startsWith("A b") && !/[\u0000-\u001f\u007f]/.test(r.line) && !r.line.includes("second"), `${got.length}`];
	});
	await safe(check, "reports LOG: a bad id, shape, kind, duty, count, scope or observe flag is refused (400)", async () => {
		const bad = [
			{ ...open, id: "r-AB" }, { ...open, id: "x-abc123" }, { ...open, id: "r-abc123\n" }, { ...open, shape: "middle" },
			{ ...open, kind: "urgent" }, { ...open, firstDuty: "Hardware!" }, { ...open, firstDuty: undefined }, { ...open, scope: [] },
			{ ...open, scope: "everything" }, { ...open, scope: [42] }, { ...open, observe: "yes" },
			{ ...close, minutes: -1 }, { ...close, minutes: 1.5 }, { ...close, alerts: "20" }, { ...close, guestsDown: [{ vm: "lab-a", minutes: "x" }] },
			{ ...close, guestsDown: "lab-a" }, { ...close, cause: 7 }, { ...close, kind: undefined }, { ...close, scope: undefined }, { ...close, scope: [] }, null, "text", [],
		];
		const got = await Promise.all(bad.map((b) => statusOf(() => reportLogLine(b, VMS))));
		return [got.every((s) => s === "400"), JSON.stringify(got)];
	});

	// ---- the route: one append per (id, shape), retry after a failed append, restart scan of today's section ----
	const fake = (logText: string | null = null) => {
		const e = { appended: [] as string[], fail: false, vmsFail: false, logText,
			d: null as any };
		e.d = { vms: async () => { if (e.vmsFail) throw new Error("XO: no answer"); return VMS; },
			append: async (t: string) => { await Promise.resolve(); if (e.fail) return false; e.appended.push(t); return true; },
			readLog: () => e.logText, day: () => "2026-12-12" };
		return e;
	};
	await safe(check, "reports LOG route: the first call writes one entry (author agent), a second call for the same (id, shape) writes nothing", async () => {
		const e = fake(); const rl = createReportsLog(e.d);
		const a = await rl.log(open), b = await rl.log(open), c = await rl.log({ ...close, id: "r-abc123" });
		return [a.written === true && b.written === false && b.already === true && c.written === true && e.appended.length === 2
			&& e.appended[0] === `${REPORT_LOG_PREFIX}incident r-abc123 opened: serious, host, first alert hardware`, JSON.stringify({ a, b, c, ap: e.appended })];
	});
	await safe(check, "reports LOG route: two calls at once for the same (id, shape) append once", async () => {
		const e = fake(); const rl = createReportsLog(e.d);
		const [a, b] = await Promise.all([rl.log(open), rl.log(open)]);
		return [e.appended.length === 1 && [a.written, b.written].filter(Boolean).length === 1, JSON.stringify({ a, b, n: e.appended.length })];
	});
	await safe(check, "reports LOG route: a call that arrives while the same append is failing gets 502 too (never 'already')", async () => {
		const e = fake(); const rl = createReportsLog(e.d);
		e.fail = true;
		const [a, b] = await Promise.all([statusOf(() => rl.log(open)), statusOf(() => rl.log(open))]);
		e.fail = false; const r = await rl.log(open);
		return [a === "502" && b === "502" && r.written === true && e.appended.length === 1, JSON.stringify({ a, b, r })];
	});
	await safe(check, "reports LOG route: a failed append answers 502 and the agent's retry writes it", async () => {
		const e = fake(); const rl = createReportsLog(e.d);
		e.fail = true; const s = await statusOf(() => rl.log(open));
		e.fail = false; const r = await rl.log(open);
		return [s === "502" && r.written === true && e.appended.length === 1, JSON.stringify({ s, r })];
	});
	await safe(check, "reports LOG route: a bad body is 400 and writes nothing; a failed VM list writes 'a VM' for every name", async () => {
		const e = fake(); const rl = createReportsLog(e.d);
		const s = await statusOf(() => rl.log({ ...open, id: "nope" }));
		e.vmsFail = true; const r = await rl.log({ ...open, id: "r-vmfail1", scope: ["lab-a"] });
		return [s === "400" && r.written === true && e.appended.length === 1 && e.appended[0].endsWith("opened: serious, a VM, first alert hardware"), JSON.stringify({ s, ap: e.appended })];
	});
	const LOG = [
		"# LOG", "", "## 2026-12-11", "", "**23:50 Incident report** (agent): incident r-old001 opened: standard, host, first alert logs", "",
		"## 2026-12-12", "", "**19:18 Incident report** (agent): incident r-abc123 opened: serious, host, first alert hardware", "",
		"**19:40 Incident report** (agent): incident r-other1 closed after 5 min: 2 alerts, guests down: none, cause (probably): see incident r-zzz999 closed after 3 min", "",
	].join("\n");
	await safe(check, "reports LOG: today's section is scanned for the exact entry start (anchored; another day or a cause text does not count)", () => {
		const r = [loggedInDay(LOG, "2026-12-12", "r-abc123", "open"), loggedInDay(LOG, "2026-12-12", "r-abc123", "close"),
			loggedInDay(LOG, "2026-12-12", "r-old001", "open"), loggedInDay(LOG, "2026-12-12", "r-zzz999", "close"), loggedInDay(LOG, "2026-12-12", "r-other1", "close")];
		return [JSON.stringify(r) === "[true,false,false,false,true]", JSON.stringify(r)];
	});
	await safe(check, "reports LOG route: after a broker restart a line already in today's LOG section is not written again", async () => {
		const e = fake(LOG); const rl = createReportsLog(e.d);
		const a = await rl.log(open), b = await rl.log({ ...open, id: "r-old001" });
		const e2 = fake(null); const r2 = await createReportsLog(e2.d).log(open); // an unreadable LOG.md: written (the in-memory set still guards)
		return [a.written === false && a.already === true && b.written === true && e.appended.length === 1 && r2.written === true, JSON.stringify({ a, b })];
	});

	// ---- the alive gate (decision 5): fresh (< 3 min) AND mode on ----
	await safe(check, "reports alive: the gate is active at 2:59 after an 'on' call and inactive at 3:01; 'observe' and 'off' never activate it", () => {
		const T = Date.parse("2026-12-12T19:00:00Z");
		const g = createReportsGate();
		const none = g.active(T);
		const r = g.alive({ mode: "on" }, T);
		const at259 = g.active(T + 179_000), at301 = g.active(T + 181_000), at3 = g.active(T + REPORTS_ALIVE_MS);
		const past = g.active(T - 1000); // a clock that went back: not proven fresh
		g.alive({ mode: "observe" }, T); const obs = g.active(T + 1000);
		g.alive({ mode: "off" }, T); const off = g.active(T + 1000);
		return [none === false && r.ok === true && r.gate === true && at259 && !at301 && !at3 && !past && !obs && !off, JSON.stringify({ none, r, at259, at301, at3, past, obs, off })];
	});
	await safe(check, "reports alive: a bad mode is refused (400) and leaves the gate as it was", async () => {
		const T = Date.parse("2026-12-12T19:00:00Z");
		const g = createReportsGate(); g.alive({ mode: "on" }, T);
		const s = await Promise.all([{ mode: "ON" }, { mode: 1 }, {}, null].map((b) => statusOf(() => g.alive(b, T + 1000))));
		return [s.every((x) => x === "400") && g.active(T + 2000), JSON.stringify(s)];
	});

	// ---- the four report push titles ----
	await safe(check, "reports push titles: exactly the four titles are report titles; any other 'incident…' title is refused; others are ordinary", () => {
		const four = ["incident open: host", "incident open: VM", "incident closed", "incident still open"];
		const kinds = four.map(notifyTitleKind);
		const fifth = ["incident open: lab-a", "incident reopened", "Incident closed", "incident closed "].map(notifyTitleKind);
		const other = ["vmh000 · alert", "vmh000 diagnosis", ""].map(notifyTitleKind);
		return [REPORT_PUSH_TITLES.length === 4 && four.every((t) => REPORT_PUSH_TITLES.includes(t)) && kinds.every((k) => k === "report")
			&& fifth.every((k) => k === "refused") && other.every((k) => k === "ordinary") && REPORT_PUSH_BODY === "Open the Watch feed in the console.",
			JSON.stringify({ kinds, fifth, other })];
	});
}
