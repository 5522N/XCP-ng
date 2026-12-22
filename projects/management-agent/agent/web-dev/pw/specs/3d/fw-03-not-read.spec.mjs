// fw-03-not-read.spec.mjs: Atlas phase 3 final fix wave, item 3 (final review I3; global constraint "a failed read shows as 'not read',
// never as empty or zero"). PORT-ONLY checks (tools/port-only.json), written before the fix and seen failing first.
//
//   failed     the vm-stats route answers 502 and every sample is past the drawing limit (the mock's clock moved 4 min on): each running
//              guest's label, its list row and the scene summary say "not read", none says "no sample"; the blocks stay hatched (missing)
//   recovery   the route answers again (the mock's own request log says which guest was asked when): a guest read again since then
//              no longer says "not read" (its figure); a guest whose last read FAILED and that the round has not reached again still says
//              "not read" (its last read did fail); a guest not asked at all since the failure began says "no sample" (no read of it
//              failed), never "not read"
import { test, mockChecks } from "../../lib/s3.mjs";
import { J, until, VIEWS, fresh } from "./fw-helpers.mjs";

const FAILED = "FW 3 (I3): with the vm-stats read failing, every running guest without a sample in force says 'not read' (its label, its list row and the scene summary), never 'no sample', and its block stays hatched";
const RECOVER = "FW 3 (I3): when the vm-stats read works again, the words follow each guest's own last read: read again, its figure; last read failed, 'not read'; not asked since the failure began, 'no sample'";

/** The running guests' label line 2, their list rows' readings, the summary and the blocks' missing flags. */
const READ = `JSON.stringify((() => {
	const blocks = window.__mock.sceneStats()?.blocks ?? [];
	// (running guests: a halted guest's label says "halted", and it is never read)
	const run = new Set([...document.querySelectorAll("#s3-labels .s3-lbl.vm:not(.halted):not(.off)")].map((b) => b.querySelector(".n")?.textContent ?? ""));
	const labels = [...document.querySelectorAll("#s3-labels .s3-lbl.vm")].map((b) => ({ name: b.querySelector(".n")?.textContent ?? "", text: b.textContent })).filter((x) => run.has(x.name));
	const list = [...document.querySelectorAll("#s3-list-body tr")].map((tr) => ({ name: tr.cells[0]?.textContent ?? "", reading: tr.cells[2]?.textContent ?? "" })).filter((x) => run.has(x.name));
	// (the summary's sentence about the blocks only: the host's sentence has its own "disks not read")
	const all = document.querySelector("#s3-summary")?.textContent ?? "", summary = (all.match(/Blocks show.*?\.(?= [A-Z]|$)/) ?? [""])[0];
	return { labels, list, summary, missing: blocks.filter((b) => run.has(b.name) && b.missing && b.look?.hatch === true).map((b) => b.name), run: run.size };
})())`;

test("FW 3: a failed vm-stats read is 'not read'", mockChecks(FAILED, RECOVER), async ({ s3, check }) => {
	test.setTimeout(120_000);
	const { ev, wait } = s3;
	await fresh(s3, VIEWS.dock1440);
	// the list open (its rows are the map's text equivalent), by its toolbar button
	await ev(`(document.querySelector("#s3-list-btn")?.click(), true)`);
	const failIdx = await ev(`window.__mock.calls.length`);
	await ev(`(window.__mock.failGet("/api/view/vm-stats", 502), window.__mock.shiftClock(240_000), document.dispatchEvent(new Event("vmh:refresh")), true)`);
	const r = await until(wait, async () => { const x = JSON.parse(await ev(READ)); return x.labels.length && x.labels.every((l) => /not read/.test(l.text)) ? x : null; }, 30_000, 500) ?? JSON.parse(await ev(READ));
	const noSample = [...r.labels.filter((l) => /no sample/.test(l.text)), ...r.list.filter((l) => /no sample/.test(l.reading))].map((x) => x.name);
	check(FAILED, r.labels.length >= 10 && r.labels.every((l) => /not read/.test(l.text)) && r.list.length === r.labels.length && r.list.every((l) => /not read/.test(l.reading))
		&& noSample.length === 0 && /not read/.test(r.summary) && !/no sample/.test(r.summary) && r.missing.length === r.labels.length,
		J({ labels: r.labels.length, notNotRead: r.labels.filter((l) => !/not read/.test(l.text)).map((l) => [l.name, l.text]).slice(0, 4), list: r.list.length, noSample: noSample.slice(0, 6), summary: r.summary.slice(0, 240), missing: r.missing.length }));
	const recIdx = await ev(`window.__mock.calls.length`);
	await ev(`(window.__mock.failGet("/api/view/vm-stats", 0), document.dispatchEvent(new Event("vmh:refresh")), true)`);
	// each guest's LAST vm-stats request, from the mock's own log: before the failure, during it, or since the recovery
	const lastOf = async () => JSON.parse(await ev(`JSON.stringify((() => { const o = {}, P = "/api/view/vm-stats?name="; window.__mock.calls.forEach((c, i) => { if (c.path.startsWith(P)) o[decodeURIComponent(c.path.slice(P.length).split("&")[0])] = i; }); return o; })())`));
	const g = await until(wait, async () => { const x = JSON.parse(await ev(READ)), last = await lastOf(); const again = x.labels.filter((l) => last[l.name] >= recIdx);
		return again.length >= 2 && again.every((l) => /cpu \d/.test(l.text)) ? { x, last } : null; }, 40_000, 500) ?? { x: JSON.parse(await ev(READ)), last: await lastOf() };
	await wait(300);
	const x = JSON.parse(await ev(READ)), last = await lastOf();
	const cls = (n) => (last[n] >= recIdx ? "again" : last[n] >= failIdx ? "failed" : "untried");
	const bad = x.labels.filter((l) => { const c = cls(l.name); return c === "again" ? /not read/.test(l.text) : c === "failed" ? !/not read/.test(l.text) : !/no sample/.test(l.text) || /not read/.test(l.text); }).map((l) => [l.name, cls(l.name), l.text]);
	const by = (c) => x.labels.filter((l) => cls(l.name) === c).length;
	check(RECOVER, Boolean(g) && x.labels.length >= 10 && by("again") >= 2 && by("failed") >= 1 && by("untried") >= 1 && bad.length === 0,
		J({ again: by("again"), failed: by("failed"), untried: by("untried"), bad: bad.slice(0, 5) }));
});
