// p1-bios-audit.spec.mjs: ui-test.mjs lines 714-843 (as last changed at 142db0a): roadmap 2.2, the host tab's BIOS cooling
// section (web/bios.js), and roadmap 3.2, the Audit tab (web/audit.js, key A) with its variants.
//
// In the old flow both blocks continued on the page loaded at `?reload=t2b` (fleet tab, dock on the Agent); each test here loads
// that state (`#theme=dark&tab=fleet&dock=agent`) and shows its tab as the runner did. A variant is shown by setting it and
// switching to another tab and back; the check after it polls for the variant's own paint.
import { test, mockChecks, expect } from "../../lib/fixtures.mjs";

const START = "#theme=dark&tab=fleet&dock=agent";
async function swap(con, setExpr, other, back) {
	await con.ev(`(${setExpr}, document.querySelector('.tabs [data-tab="${other}"]').click(), true)`);
	await expect.poll(() => con.ev(`document.body.dataset.tab`)).toBe(other);
	await con.ev(`document.querySelector('.tabs [data-tab="${back}"]').click(), true`);
	await expect.poll(() => con.ev(`document.body.dataset.tab`)).toBe(back);
}

test("bios: the host tab's BIOS cooling section and its variants", mockChecks(
	"bios: the section follows the firmware rows, with setting, active, pending, latest start and the last result (verdict verbatim)",
	"bios: the running watch shows the phase strip (host cycle done, watch now with its countdown, result to come)",
	"bios: the running watch draws its readings (controller lime, slot grey) with both limit lines",
	"bios: three experiment cards (backed out, kept, failed), then the older runs as rows with 'by hand'",
	"bios: the backed-out card: status with its reason, the verdict line verbatim, controller and slot lines, two limit lines, the back-out marker",
	"bios: the backed-out card draws the before-window and the 7-day band from the metrics view (hw.ctrl alone, the report's windows)",
	"bios: fan bars before (grey) and watch (lime) per fan, widths through the CSSOM; the fan change in points",
	"bios: peaks against before and the 7-day band, and the report's sampling sentence",
	"bios: the kept card has no back-out marker; the failed card says no readings and 'not recorded'",
	"bios: everything is text (no markup elements from data in the section)",
	"bios: a running experiment in its host cycle: step 1 now, no countdown, the cycle hint",
	"bios: the broker with no BIOS view to give: one error hint, no cards",
	"bios: an older agent without the view: one hint, the rest of the host tab still draws"), async ({ con, check, checkPoll }) => {
	const { ev } = con;
	await con.go(START);
	// ---- Roadmap 2.2 (host_bios, Task 5): the host tab's | BIOS COOLING section (web/bios.js) from the fixture (fixtures.js
	// mockBios): the BIOS line, a running watch with its phase strip and countdown, and the experiment cards: the watch readings
	// over the before-window and the 7-day same-hour band (metrics view, hw.ctrl alone), the limit lines, the back-out marker, the
	// broker's verdict verbatim, fan bars before/after, the sampling sentence; the failed run with no readings; the hand runs.
	await swap(con, `window.__mock.biosVariant.v = "ok", window.__mock.metricsLog.length = 0`, "backups", "host");
	await checkPoll("bios: the section follows the firmware rows, with setting, active, pending, latest start and the last result (verdict verbatim)",
		async () => (await ev(`(() => { const l = [...document.querySelectorAll("#tab-host .section-label")].map((x) => x.textContent); return l.indexOf("bios cooling") === l.indexOf("firmware") + 1; })()`)) === true
			&& (await ev(`document.querySelector("#bx-active")?.textContent`)) === "IncreasedCooling" && (await ev(`document.querySelector("#bx-latest")?.textContent`)) === "before 20:20"
			&& / · IncreasedCooling → OptimalCooling · backed out · quieter but hotter \(ctrl\): backed out$/.test(await ev(`document.querySelector("#bx-last")?.textContent ?? ""`)), true,
		{ detail: () => ev(`document.querySelector("#bios")?.textContent.slice(0, 300) ?? "none"`) });
	await checkPoll("bios: the running watch shows the phase strip (host cycle done, watch now with its countdown, result to come)",
		async () => (await ev(`[...document.querySelectorAll("#bx-run .bx-step")].map((e) => e.dataset.step + ":" + (e.classList.contains("is-done") ? "done" : e.classList.contains("is-now") ? "now" : "next")).join()`)) === "experiment:done,watch:now,result:next"
			&& /^1[6-9] min left$/.test(await ev(`document.querySelector("#bx-run .bx-countdown")?.textContent ?? ""`)), true,
		{ detail: () => ev(`document.querySelector("#bx-run")?.textContent.slice(0, 200) ?? "none"`) });
	await checkPoll("bios: the running watch draws its readings (controller lime, slot grey) with both limit lines",
		async () => (await ev(`document.querySelectorAll("#bx-run svg path.ch-line.dh").length`)) === 1 && (await ev(`document.querySelectorAll("#bx-run svg path.ch-line.dg").length`)) === 1 && (await ev(`document.querySelectorAll("#bx-run svg .bx-limit").length`)) === 2, true);
	await checkPoll("bios: three experiment cards (backed out, kept, failed), then the older runs as rows with 'by hand'",
		async () => (await ev(`[...document.querySelectorAll("#bios .bx-grid .bx-card")].map((c) => c.dataset.outcome).join()`)) === "backed_out,ok,failed" && (await ev(`document.querySelectorAll("#bios .bx-older tbody tr").length`)) === 2
			&& (await ev(`[...document.querySelectorAll("#bios .bx-older tbody tr")].every((r) => /by hand/.test(r.textContent))`)) === true, true);
	const b0 = (q) => ev(`(() => { const c = document.querySelector("#bx-0"); return ${q}; })()`);
	await checkPoll("bios: the backed-out card: status with its reason, the verdict line verbatim, controller and slot lines, two limit lines, the back-out marker",
		async () => (await b0(`c.querySelector(".status").textContent`)) === "backed out (ctrl)" && (await b0(`c.querySelector(".bx-verdict-text").textContent`)) === "quieter but hotter (ctrl): backed out"
			&& (await b0(`c.querySelectorAll("svg path.ch-line.dh").length === 1 && c.querySelectorAll("svg path.ch-line.dg").length === 1 && c.querySelectorAll("svg .bx-limit").length === 2 && c.querySelectorAll("svg .bx-backout").length === 1`)) === true
			&& /controller limit 70 °C/.test(await b0(`c.querySelector("svg .bx-limit text").textContent`)), true);
	// (A finished run's history is read once per page and kept, bios.js historyCache: the paths, not a request count, are checked.)
	await checkPoll("bios: the backed-out card draws the before-window and the 7-day band from the metrics view (hw.ctrl alone, the report's windows)",
		async () => (await b0(`c.querySelectorAll("svg path.bx-before").length === 1 && c.querySelectorAll("svg path.bx-band").length === 1`)) === true
			&& (await b0(`c.querySelector(".bx-history").textContent`)) === "", true);
	check("bios: fan bars before (grey) and watch (lime) per fan, widths through the CSSOM; the fan change in points",
		(await b0(`c.querySelectorAll(".bx-fan").length`)) === 6 && (await b0(`c.querySelector(".bx-fan .bx-before-bar").style.width`)) === "35%" && (await b0(`c.querySelector(".bx-fan .bx-watch-bar").style.width`)) === "23%"
		&& (await b0(`c.querySelector(".bx-fan-delta").textContent`)) === "change -12 pts");
	check("bios: peaks against before and the 7-day band, and the report's sampling sentence",
		/^controller peak71 °Cbefore 61 °C · 7 d 62 °C$/.test(await b0(`c.querySelector(".bx-stats .rp-stat").textContent`)) && /not like for like\.$/.test(await b0(`c.querySelector(".bx-sampling").textContent`)));
	check("bios: the kept card has no back-out marker; the failed card says no readings and 'not recorded'",
		(await ev(`document.querySelectorAll("#bx-1 svg .bx-backout").length`)) === 0 && (await ev(`document.querySelector("#bx-1 .status").textContent`)) === "kept"
		&& /No watch readings were recorded/.test(await ev(`document.querySelector("#bx-2").textContent`)) && (await ev(`document.querySelector("#bx-2 .bx-verdict-text").textContent`)) === "not recorded");
	check("bios: everything is text (no markup elements from data in the section)", (await ev(`document.querySelectorAll("#bios b, #bios script, #bios img").length`)) === 0);
	await swap(con, `window.__mock.biosVariant.v = "cycle"`, "backups", "host");
	await checkPoll("bios: a running experiment in its host cycle: step 1 now, no countdown, the cycle hint",
		async () => (await ev(`[...document.querySelectorAll("#bx-run .bx-step")].map((e) => e.classList.contains("is-now") ? "now" : "-").join()`)) === "now,-,-" && (await ev(`document.querySelector("#bx-run .bx-countdown").textContent`)) === ""
			&& /cycling with the new value/.test(await ev(`document.querySelector("#bx-run").textContent`)), true);
	await swap(con, `window.__mock.biosVariant.v = "error"`, "backups", "host");
	await checkPoll("bios: the broker with no BIOS view to give: one error hint, no cards", async () => /could not give it/.test(await ev(`document.querySelector("#bios .hint.err")?.textContent ?? ""`)) && (await ev(`document.querySelectorAll("#bios .bx-card").length`)) === 0, true);
	await swap(con, `window.__mock.biosVariant.v = "missing"`, "backups", "host");
	await checkPoll("bios: an older agent without the view: one hint, the rest of the host tab still draws", async () => /not available from the agent yet/.test(await ev(`document.querySelector("#bios .hint")?.textContent ?? ""`)) && (await ev(`!!document.querySelector("#hw")`)) === true, true);
});

test("audit: key A, the verified view, the records, the variants", mockChecks(
	"audit: key A opens the Audit tab, which asks the agent for the verified view",
	"audit: head (seq and 16 hex), record count, appending, and where to approve (new tab, no opener, no referrer)",
	"audit: the broker's check verifies, with every count, and refused, unproven and gap above zero called out plainly",
	"audit: one row per record, newest first, with outcome and how it was approved (passkey, refused, policy with its rule, unproven, none, gap, genesis)",
	"audit: the tab's 'approved' words equal src/audit-view.ts howText over the fixture records (howOf is its copy)",
	"audit (I3): memory records read 'memory write m<first>-m<last> (N entries) by …' (the copy equals memoryWhat), never approval 'unknown'; the memory counts and the entries.jsonl check are shown",
	"audit: everything is text (a <b> in a summary stays text), and the tab has no button (read only)",
	"audit: a chain that does not verify shows the failing seq and why in an error callout",
	"audit (I2b, F1): an older broker's approval kind says both readings, with count and seqs, and that hash links, broker signatures and anchors are intact",
	"audit (I2b): a broken chain says so at its seq, and names the approval failure before it",
	"audit (F1): proof-failed says NOT proven (a rewrite by the audit key's holder) apart from the one that cannot be checked; links intact",
	"audit (F1): key-missing alone says the approvals cannot be checked, never NOT proven",
	"audit (F3): the retired count is shown and a damaged retired file is named",
	"audit: no audit key: the state says so with the broker's note, no records",
	"audit: the broker with no audit view to give: one error hint",
	"audit: an older agent without the view: one hint"), async ({ con, check, checkPoll }) => {
	const { ev, key } = con;
	await con.go(START);
	// ---- Roadmap 3.2 (Task 4): the AUDIT tab (web/audit.js, key A) from the fixture (fixtures.js mockAudit): head, count, state,
	// the broker's check with its counts (refused, unproven and gap above zero called out), the last records with how each was
	// approved; every value as text; read only (the one link leaves for the broker's page). Variants: fail, nokey, error, missing.
	await ev(`(window.__mock.auditVariant.v = "ok", window.__mock.auditLog.length = 0, document.activeElement?.blur(), true)`);
	await key("a");
	await checkPoll("audit: key A opens the Audit tab, which asks the agent for the verified view",
		async () => (await ev(`document.body.dataset.tab`)) === "audit" && (await ev(`window.__mock.auditLog.includes("?verify=1")`)) === true, true, { detail: () => ev(`window.__mock.auditLog.join()`) });
	await checkPoll("audit: head (seq and 16 hex), record count, appending, and where to approve (new tab, no opener, no referrer)",
		async () => (await ev(`document.querySelector("#au-head")?.textContent`)) === "seq 41 · 9c9c9c9c9c9c9c9c" && (await ev(`document.querySelector("#au-count")?.textContent`)) === "42"
			&& (await ev(`document.querySelector("#au-state")?.textContent`)) === "appending"
			&& (await ev(`(() => { const a = document.querySelector("#au-approve"); return a?.getAttribute("href") === "http://localhost:8471/approve/" && a.target === "_blank" && a.rel === "noopener noreferrer"; })()`)) === true, true,
		{ detail: () => ev(`document.querySelector("#audit")?.textContent.slice(0, 240) ?? "no #audit"`) });
	await checkPoll("audit: the broker's check verifies, with every count, and refused, unproven and gap above zero called out plainly",
		async () => /verifies/.test(await ev(`document.querySelector("#au-verify .au-verdict")?.textContent ?? ""`)) && /Look at: 1 refused at run time, 1 unproven, 1 gap\./.test(await ev(`document.querySelector("#au-verify")?.textContent ?? ""`))
			&& (await ev(`[...document.querySelectorAll("#au-verify .au-count")].map((c) => c.dataset.k + "=" + c.querySelector(".num").textContent).join()`)) === "records=42,passkey=19,policy=15,none=4,refused=1,unproven=1,genesis=1,gap=1,late=1,retired=0" // F3: retired (approvals on retired passkeys)
			&& (await ev(`[...document.querySelectorAll("#au-verify .au-count.au-flag")].map((c) => c.dataset.k).join()`)) === "refused,unproven,gap", true,
		{ detail: () => ev(`document.querySelector("#au-verify")?.textContent ?? "none"`) });
	await checkPoll("audit: one row per record, newest first, with outcome and how it was approved (passkey, refused, policy with its rule, unproven, none, gap, genesis)",
		async () => (await ev(`[...document.querySelectorAll("#audit tr.au-row")].map((r) => r.dataset.seq).join()`)) === "41,40,39,38,37,36,35,34,33,0"
			&& (await ev(`[...document.querySelectorAll("#audit tr.au-row td.au-how")].map((t) => t.textContent).join("|")`)) === "passkey Zm9vYmFy|refused at run time after passkey Zm9vYmFy|policy sandbox-quota (within the owner's quota)|passkey Zm9vYmFy|unproven (approved before the trail began)|none|none|Claude Code (admin token)|passkey Zm9vYmFy|none"
			&& /^denied/.test(await ev(`document.querySelector('#audit tr.au-row[data-seq="40"] .status').textContent`)) && /late/.test(await ev(`document.querySelector('#audit tr.au-row[data-seq="38"] .status').textContent`))
			&& /genesis/.test(await ev(`document.querySelector('#audit tr.au-row[data-seq="0"]').textContent`)), true,
		{ detail: () => ev(`[...document.querySelectorAll("#audit tr.au-row td.au-how")].map((t) => t.textContent).join("|")`) });
	// Review M6: audit.js howOf is a copy of src/audit-view.ts howText; the tab's words must equal howText over the same records
	// (read through auditFacts, as ui.ts consoleAudit hands them to the console).
	{
		const { howText: ht, auditFacts: af } = await import("../../../../src/audit-view.ts");
		const { mockAudit: ma } = await import("../../../fixtures.js");
		const want = af(ma("ok")).records.map(ht).join("|");
		const got = await ev(`[...document.querySelectorAll("#audit tr.au-row td.au-how")].map((t) => t.textContent).join("|")`);
		check("audit: the tab's 'approved' words equal src/audit-view.ts howText over the fixture records (howOf is its copy)", got === want, `${got} vs ${want}`);
		// Final review I3: memory records read "memory write …" (memoryWhatOf is a copy of memoryWhat), a Claude Code write's
		// approval is "Claude Code (admin token)" (never "unknown"), and the verify block names the memory counts.
		const { memoryWhat: mw } = await import("../../../../src/audit-view.ts");
		const memRows = af(ma("ok")).records.filter((r) => r.outcome === "memory");
		const gotM = await ev(`[...document.querySelectorAll('#audit tr.au-row[data-seq="34"] td, #audit tr.au-row[data-seq="33"] td')].filter((t, i) => i % 6 === 2).map((t) => t.querySelector(".mono").textContent).join("|")`);
		check("audit (I3): memory records read 'memory write m<first>-m<last> (N entries) by …' (the copy equals memoryWhat), never approval 'unknown'; the memory counts and the entries.jsonl check are shown",
			gotM === memRows.map(mw).join("|") && gotM === "memory write m3 (1 entry) by Claude Code|memory write m1-m2 (2 entries) by the owner"
			&& !/unknown/.test(await ev(`document.querySelector('#audit tr.au-row[data-seq="34"] td.au-how').textContent`))
			&& (await ev(`document.querySelector("#au-memory")?.textContent ?? ""`)) === "memory 2 (owner 1, Claude Code 1) · entries.jsonl checked", `${gotM} | ${await ev(`document.querySelector("#au-memory")?.textContent ?? "none"`)}`);
	}
	check("audit: everything is text (a <b> in a summary stays text), and the tab has no button (read only)",
		(await ev(`document.querySelectorAll("#audit b, #audit script, #audit img, #audit button, #audit form").length`)) === 0 && /<b>planted<\/b>/.test(await ev(`document.querySelector('#audit tr.au-row[data-seq="40"]').textContent`)));
	const verify = () => ev(`document.querySelector("#au-verify")?.textContent ?? "none"`);
	await swap(con, `window.__mock.auditVariant.v = "fail"`, "host", "audit");
	await checkPoll("audit: a chain that does not verify shows the failing seq and why in an error callout",
		() => ev(`document.querySelector("#au-verify.callout.error")?.textContent ?? ""`), "does not verifyseq 38: the owner's passkey signature does not verify for this plan's digest", { detail: verify });
	// Final review I2b, F1: the failure kinds are said apart (the verdict word, the count and seqs, and whether the chain holds).
	await swap(con, `window.__mock.auditVariant.v = "approval"`, "host", "audit");
	await checkPoll("audit (I2b, F1): an older broker's approval kind says both readings, with count and seqs, and that hash links, broker signatures and anchors are intact",
		async () => (await ev(`document.querySelector("#au-verify.callout.error")?.textContent ?? ""`)) === "approvals not proven2 approvals cannot be proven (a passkey no longer registered or retired, or a rewrite by someone holding the broker's audit key) (seq 38, 41); the first: the approving passkey is not registered and not in the retired file. Hash links, broker signatures and anchors are intact."
			&& (await ev(`document.querySelector("#au-verify")?.dataset.kind ?? ""`)) === "approval", true, { detail: verify });
	await swap(con, `window.__mock.auditVariant.v = "integrity"`, "host", "audit");
	await checkPoll("audit (I2b): a broken chain says so at its seq, and names the approval failure before it",
		() => ev(`document.querySelector("#au-verify.callout.error")?.textContent ?? ""`), "chain brokenseq 40: prev is not the previous record's hash. Also before it: 1 approval cannot be proven (a passkey no longer registered or retired, or a rewrite by someone holding the broker's audit key) (seq 38).", { detail: verify });
	// Approval follow-up F1: proof-failed and key-missing in their own words; F3: approvals on retired passkeys and a damaged retired file.
	await swap(con, `window.__mock.auditVariant.v = "proof-failed"`, "host", "audit");
	await checkPoll("audit (F1): proof-failed says NOT proven (a rewrite by the audit key's holder) apart from the one that cannot be checked; links intact",
		async () => (await ev(`document.querySelector("#au-verify.callout.error")?.textContent ?? ""`)) === "approvals NOT proven1 approval NOT proven: looks like a rewrite by someone holding the broker's audit key; 1 approval cannot be checked: signed by a passkey that is no longer registered or retired (seq 38, 41); the first: the approval's purpose is not approve:<plan>:<digest> of this record (a swapped or moved approval). Hash links, broker signatures and anchors are intact."
			&& (await ev(`document.querySelector("#au-verify")?.dataset.kind ?? ""`)) === "proof-failed", true, { detail: verify });
	await swap(con, `window.__mock.auditVariant.v = "key-missing"`, "host", "audit");
	await checkPoll("audit (F1): key-missing alone says the approvals cannot be checked, never NOT proven",
		() => ev(`document.querySelector("#au-verify.callout.error")?.textContent ?? ""`), "approvals cannot be checked1 approval cannot be checked: signed by a passkey that is no longer registered or retired (seq 38); the first: the approving passkey is not registered and not in the retired file. Hash links, broker signatures and anchors are intact.", { detail: verify });
	await swap(con, `window.__mock.auditVariant.v = "retired"`, "host", "audit");
	await checkPoll("audit (F3): the retired count is shown and a damaged retired file is named",
		async () => (await ev(`document.querySelector('#au-verify .au-count[data-k="retired"] .num')?.textContent ?? ""`)) === "2"
			&& (await ev(`document.querySelector("#au-retired-error")?.textContent ?? ""`)) === "The retired passkey file could not be read: the retired passkey file (passkeys-retired.json) is unreadable or damaged", true, { detail: verify });
	await swap(con, `window.__mock.auditVariant.v = "nokey"`, "host", "audit");
	await checkPoll("audit: no audit key: the state says so with the broker's note, no records", async () => (await ev(`document.querySelector("#au-state")?.textContent`)) === "NO AUDIT KEY" && /audit-key\.sh create/.test(await ev(`document.querySelector("#audit .au-note")?.textContent ?? ""`)) && (await ev(`document.querySelectorAll("#audit tr.au-row").length`)) === 0, true);
	await swap(con, `window.__mock.auditVariant.v = "error"`, "host", "audit");
	await checkPoll("audit: the broker with no audit view to give: one error hint", async () => /could not give it/.test(await ev(`document.querySelector("#audit .hint.err")?.textContent ?? ""`)), true);
	await swap(con, `window.__mock.auditVariant.v = "missing"`, "host", "audit");
	await checkPoll("audit: an older agent without the view: one hint", async () => /not available from the agent yet/.test(await ev(`document.querySelector("#audit .hint")?.textContent ?? ""`)), true);
});
