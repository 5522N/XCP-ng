// ledger-test.ts: unit tests for the recurring-alert ledger (src/ledger.ts, roadmap 0.5), with no broker, no model and
// no durable store: the ledger is a plain object here, as the runner's commit hands it over.
// Run: node projects/management-agent/agent/tests/ledger-test.ts   (PASS/FAIL per check; exit 1 on a failure)
import { fingerprint, LEDGER_WINDOW_MS, newLedger, normaliseAlert, recordAlert, recurringForMcp, recurringSection, setLedgerState, triageTakes, ledgerFeedItems, ledgerList, pruneLedger } from "../src/ledger.ts";
import { formatLedger } from "../cli.ts";

let fails = 0;
const check = (name: string, ok: boolean, detail = "") => { if (!ok) fails++; console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : `: ${detail}`}`); };
const T0 = Date.parse("2026-12-10T15:10:00Z"), HOUR = 3600_000, DAY = 24 * HOUR;

// ---- normalisation: what varies between repeats of ONE problem becomes a placeholder
{
	const a = normaliseAlert("storage Local RAID is 81 % used (alert at 80 %)"), b = normaliseAlert("storage Local RAID is 82.5 % used (alert at 80 %)");
	check("normalise: a changing percentage is one pattern", a === b, `${a} | ${b}`);
	const c = normaliseAlert("log gw-host: [act] ssh.service: error: x from 192.0.2.5 port 50122 (x8 in the hour)");
	const d = normaliseAlert("log gw-host: [act] ssh.service: error: x from 198.51.100.7 port 4022 (x1128 in the hour)");
	check("normalise: addresses, ports and line counts become placeholders", c === d, `${c} | ${d}`);
	const e = normaliseAlert("backup nightly: last run failed (2026-12-09 03:00)"), f = normaliseAlert("backup nightly: last run failed (2026-12-10T04:15:09.123Z)");
	check("normalise: timestamps become placeholders", e === f, `${e} | ${f}`);
	check("normalise: IPv6, MAC, UUID and hex ids become placeholders",
		normaliseAlert("from 2001:db8::1 mac 02:00:00:00:00:01 id 0b8f1c2e-1a2b-4c3d-9e8f-0123456789ab hash 0xdeadbeef blob 4f3a2b1c9d8e") === "from <ip6> mac <mac> id <uuid> hash <hex> blob <hex>",
		normaliseAlert("from 2001:db8::1 mac 02:00:00:00:00:01 id 0b8f1c2e-1a2b-4c3d-9e8f-0123456789ab hash 0xdeadbeef blob 4f3a2b1c9d8e"));
	check("normalise: a clock time alone becomes a placeholder", normaliseAlert("at 03:30:01 it failed") === normaliseAlert("at 21:05 it failed"));
	// Review Focus 4: digits that are PART OF A NAME are kept, so two VMs or two units never share one pattern.
	check("normalise: digits inside names are kept (guest-a1 vs guest-a2, sda1 vs sda2, tty1)",
		normaliseAlert("guest-a1 does not answer") !== normaliseAlert("guest-a2 does not answer") && normaliseAlert("sda1 errors") !== normaliseAlert("sda2 errors"),
		normaliseAlert("guest-a1 does not answer"));
	check("normalise: ordinary text is unchanged", normaliseAlert("the guard works again") === "the guard works again");
	check("normalise: status and exit codes are identities, kept (HTTP 401 vs HTTP 502, exit 1 vs exit 2)",
		normaliseAlert("storage: could not check (HTTP 401)") !== normaliseAlert("storage: could not check (HTTP 502)") && normaliseAlert("x: exit 1") !== normaliseAlert("x: exit 2"),
		normaliseAlert("storage: could not check (HTTP 401)"));
}

// ---- fingerprint: duty + normalised message + scope (+ an exact identity key where the duty has one); never counts or times
{
	const t1 = "storage Local RAID is 81 % used (alert at 80 %)", t2 = "storage Local RAID is 90 % used (alert at 80 %)";
	check("fingerprint: same duty, pattern and scope -> same id", fingerprint("storage", t1) === fingerprint("storage", t2));
	check("fingerprint: is 16 hex characters", /^[0-9a-f]{16}$/.test(fingerprint("storage", t1)));
	check("fingerprint: another duty -> another id", fingerprint("storage", t1) !== fingerprint("health", t1));
	check("fingerprint: another scope -> another id", fingerprint("logs", "x failed", "guest-a") !== fingerprint("logs", "x failed", "guest-b"));
	check("fingerprint: default scope is host", fingerprint("logs", "x failed") === fingerprint("logs", "x failed", "host"));
	// Two different fans whose names differ only by a free-standing number: the exact key keeps them apart.
	check("fingerprint: hardware keys differing by one digit stay apart (exact subject)",
		fingerprint("hardware", "hardware alert fan:Fan 3: Fan 3 health Degraded", "host", "fan:Fan 3") !== fingerprint("hardware", "hardware alert fan:Fan 4: Fan 4 health Degraded", "host", "fan:Fan 4"));
	check("fingerprint: same hardware key with changing readings is one id",
		fingerprint("hardware", "hardware alert temp:CPU 1: CPU 1 at 81 C, 90 % of its 90 C limit", "host", "temp:CPU 1") === fingerprint("hardware", "hardware alert temp:CPU 1: CPU 1 at 84 C, 93 % of its 90 C limit", "host", "temp:CPU 1"));
	check("fingerprint: the parts cannot run into each other (JSON, not a separator)", fingerprint("a|b", "c") !== fingerprint("a", "b|c"));
	// Review Focus 4: the log sweep's pattern is its own template; a Windows event id in it is the kind and must not fold.
	check("fingerprint: a supplied pattern is used as given (two Windows event ids stay two fingerprints)",
		fingerprint("logs", "x", "win-a", undefined, "[act] win:System/Service Control Manager/7031: Windows event") !== fingerprint("logs", "x", "win-a", undefined, "[act] win:System/Service Control Manager/7034: Windows event"));
	check("fingerprint: an explicit pattern replaces the text",
		fingerprint("logs", "log guest-a: [act] u: boom 7", "guest-a", undefined, "[act] u: boom #") === fingerprint("logs", "log guest-a: [act] u: boom 9", "guest-a", undefined, "[act] u: boom #"));
}

// ---- recordAlert: new, repeat (no triage), rate doubled (one triage), returned after 7 days or after "fixed"
{
	const L = newLedger();
	const ev = (w: number) => ({ level: "alert" as const, text: `log gw-host: [act] ssh.service: error: cert (x${w} in the hour)`, scope: "gw-host", pattern: "[act] ssh.service: error: cert", weight: w });
	const d1 = recordAlert(L, "logs", ev(8), T0);
	check("recordAlert: first sighting is new (triage)", d1.kind === "new" && L.byId[d1.id].count === 1 && L.byId[d1.id].state === "open", JSON.stringify(d1));
	const d2 = recordAlert(L, "logs", ev(10), T0 + 2 * DAY);
	check("recordAlert: a repeat within 7 days at a similar rate is a repeat (no triage)", d2.kind === "repeat" && d2.id === d1.id && L.byId[d1.id].count === 2, JSON.stringify(d2));
	const d3 = recordAlert(L, "logs", ev(1128), T0 + 3 * DAY);
	check("recordAlert: the hourly rate doubled against the baseline -> rate-doubled", d3.kind === "rate-doubled" && d3.rate === 1128 && d3.base === 8, JSON.stringify(d3));
	const d4 = recordAlert(L, "logs", ev(1200), T0 + 4 * DAY);
	check("recordAlert: after a re-triage the baseline is the new rate (1200 vs 1128: repeat)", d4.kind === "repeat", JSON.stringify(d4));
	const d5 = recordAlert(L, "logs", ev(8), T0 + 12 * DAY);
	check("recordAlert: a recurrence more than 7 days after the last is triaged again (returned)", d5.kind === "returned", JSON.stringify(d5));
	check("recordAlert: hour buckets keep only the last 7 days", Object.keys(L.byId[d1.id].hours).every((h) => Date.parse(`${h}:00:00Z`) > T0 + 12 * DAY - LEDGER_WINDOW_MS - HOUR), JSON.stringify(L.byId[d1.id].hours));
	check("recordAlert: the stored pattern carries no counts", !/\d/.test(L.byId[d1.id].pattern), L.byId[d1.id].pattern);
	// Unweighted alerts (most duties): two in one hour are rate 2 against a baseline of 1 -> doubled once, then not again.
	const M = newLedger();
	const u = { level: "alert" as const, text: "agent: LLM is down or unreachable" };
	recordAlert(M, "self", u, T0);
	const m2 = recordAlert(M, "self", u, T0 + 5 * 60_000), m3 = recordAlert(M, "self", u, T0 + 10 * 60_000);
	check("recordAlert: unweighted: a second sighting in the same hour doubles, a third does not", m2.kind === "rate-doubled" && m3.kind === "repeat", JSON.stringify([m2, m3]));
	// fixed is a note: the same problem coming back is a regression and is triaged; acknowledged repeats stay quiet.
	const id = fingerprint("self", u.text);
	check("setLedgerState: fixed on a known id", setLedgerState(M, id, "fixed", T0 + HOUR) && M.byId[id].state === "fixed");
	check("setLedgerState: unknown id refused", !setLedgerState(M, "0000000000000000", "fixed", T0));
	const m4 = recordAlert(M, "self", u, T0 + 2 * HOUR);
	check("recordAlert: an alert marked fixed that comes back is triaged and reopened", m4.kind === "returned" && M.byId[id].state === "open", JSON.stringify(m4));
	setLedgerState(M, id, "acknowledged", T0 + 2 * HOUR);
	const m5 = recordAlert(M, "self", u, T0 + 5 * HOUR);
	check("recordAlert: acknowledged stays acknowledged and its repeat is quiet", m5.kind === "repeat" && M.byId[id].state === "acknowledged", JSON.stringify(m5));
}

// ---- feed items and the triage predicate
{
	const L = newLedger();
	const evs = [{ level: "alert" as const, text: "storage sr-a is 81 % used (alert at 80 %)", subject: "sr-a" }, { level: "info" as const, text: "guard mode for sandboxes: observe -> act" }];
	const i1 = ledgerFeedItems(L, "storage", evs, T0, "2026-12-10T15:10:00.000Z");
	check("ledgerFeedItems: a new alert is not marked repeat and carries its fingerprint", i1.length === 2 && i1[0].fp && !i1[0].repeat && triageTakes({ ...i1[0], duty: "storage" }), JSON.stringify(i1));
	check("ledgerFeedItems: info items are not ledgered", i1[1].fp === undefined && Object.keys(L.byId).length === 1);
	const i2 = ledgerFeedItems(L, "storage", [{ level: "alert", text: "storage sr-a is 83 % used (alert at 80 %)", subject: "sr-a" }], T0 + DAY, "2026-12-11T15:10:00.000Z");
	check("ledgerFeedItems: a repeat stays an alert in the feed but triage does not take it", i2.length === 1 && i2[0].level === "alert" && i2[0].repeat === true && !triageTakes({ ...i2[0], duty: "storage" }), JSON.stringify(i2));
	ledgerFeedItems(L, "storage", [{ level: "alert", text: "storage sr-a is 84 % used (alert at 80 %)", subject: "sr-a" }], T0 + DAY + 60_000, "2026-12-11T15:11:00.000Z");
	const L2 = newLedger();
	const lg = (w: number) => ({ level: "alert" as const, text: `log gw-host: [act] u: m (x${w} in the hour)`, scope: "gw-host", pattern: "[act] u: m", weight: w });
	ledgerFeedItems(L2, "logs", [lg(8)], T0, "a");
	const i3 = ledgerFeedItems(L2, "logs", [lg(100)], T0 + DAY, "b");
	check("ledgerFeedItems: rate doubled -> the repeat item plus ONE 'rate doubled' alert that triage takes",
		i3.length === 2 && i3[0].repeat === true && i3[1].level === "alert" && /rate doubled/.test(i3[1].text) && !i3[1].repeat && triageTakes({ ...i3[1], duty: "logs" }), JSON.stringify(i3));
	check("ledgerFeedItems: the 'rate doubled' item is not itself ledgered", Object.keys(L2.byId).length === 1 && Object.values(L2.byId)[0].count === 2);
	check("triageTakes: never a triage report, never info", !triageTakes({ duty: "triage", level: "alert", text: "x" }) && !triageTakes({ duty: "logs", level: "info", text: "x" }));
	check("triageTakes: an older feed item without ledger fields is taken as before", triageTakes({ duty: "health", level: "alert", text: "FAIL x" }));

	// recurring section: open fingerprints seen more than once, top 10, with count and trend
	const R = newLedger();
	for (let i = 0; i < 12; i++) for (let k = 0; k <= i; k++) recordAlert(R, "health", { level: "alert", text: `FAIL check-${String.fromCharCode(97 + i)}` }, T0 + k * 60_000);
	recordAlert(R, "health", { level: "alert", text: "FAIL only-once" }, T0);
	const sec = recurringSection(R, T0 + HOUR);
	check("recurringSection: at most 10 rows, open and seen more than once, most frequent first",
		sec.length === 10 && sec.every((r) => r.count >= 2 && r.state === "open") && sec[0].count === 12 && sec.every((r, i) => i === 0 || sec[i - 1].count >= r.count), JSON.stringify(sec.map((r) => r.count)));
	check("recurringSection: each row has a trend", sec.every((r) => ["new", "rising", "steady", "falling", "quiet"].includes(r.trend)), JSON.stringify(sec.map((r) => r.trend)));
	setLedgerState(R, sec[0].id, "acknowledged", T0 + HOUR);
	check("recurringSection: an acknowledged fingerprint leaves the open list", !recurringSection(R, T0 + HOUR).some((r) => r.id === sec[0].id));
	const mcp = recurringForMcp(recurringSection(R, T0 + HOUR));
	check("recurringForMcp: counts and fingerprint ids only (no pattern or scope text)",
		mcp.length > 0 && mcp.every((r: any) => Object.keys(r).sort().join(",") === "count,duty,id,last_seen,trend"), JSON.stringify(mcp[0]));
	const all = ledgerList(R);
	check("ledgerList: every entry, acknowledged ones included", all.length === 13 && all.some((r) => r.state === "acknowledged"));
	// pruning: entries unseen for 30 days go; the cap holds
	const P = newLedger();
	recordAlert(P, "self", { level: "alert", text: "old" }, T0 - 40 * DAY);
	recordAlert(P, "self", { level: "alert", text: "recent" }, T0);
	pruneLedger(P, T0);
	check("pruneLedger: entries unseen for 30 days are dropped", Object.keys(P.byId).length === 1 && Object.values(P.byId)[0].pattern === "recent");
	// CLI formatting: one line per entry, guest text encoded
	const lines = formatLedger({ entries: [{ id: "0123456789abcdef", duty: "logs", scope: "gw-host", pattern: "a\x1b[2Kb\nfake", count: 3, trend: "steady", rate: 8, state: "open", first_seen: "2026-12-04T10:00:00.000Z", last_seen: "2026-12-10T15:00:00.000Z" }] });
	check("formatLedger: one line per entry, controls encoded", lines.length >= 1 && lines.every((l) => !/[\x00-\x1f]/.test(l)) && lines.some((l) => l.includes("0123456789abcdef")), JSON.stringify(lines));
}

console.log(fails ? `${fails} check(s) FAILED` : "ALL PASS");
process.exit(fails ? 1 : 0);
