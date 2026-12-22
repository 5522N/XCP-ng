// fw-19-reads-per-guest.spec.mjs: Atlas phase 3 final fix wave, re-review N5 (Minor): the vm-stats read state is per guest. PORT-ONLY
// checks (tools/port-only.json), written after the helper units and seen failing at d67a542 (the scene before the N5 fix).
//
// The round robin is driven one read at a time: each "vmh:refresh" makes the scene read the next guest at once (refresh "all" →
// pollStats), and the mock's own request log names the guest asked. failGet fails the vm-stats route by path prefix.
//   alone   ONE guest's read fails (the route answers again for the next): that guest says "not read"; every other running guest, its
//           sample now past the limit, says "no sample", never "not read" (one guest's trouble relabels no other)
//   empty   a guest whose read WORKED but was empty (statsVariant "empty": the broker's "not running: no stats"), then an outage (two
//           different guests' reads fail): that guest never says "not read", while a guest the round has not reached again does
import { test, mockChecks } from "../../lib/s3.mjs";
import { J, until, VIEWS, fresh } from "./fw-helpers.mjs";

const ALONE = "FW 19 (re-review N5): one guest's failed vm-stats read makes that guest alone say 'not read'; the other running guests with no sample in force say 'no sample'";
const EMPTY = "FW 19 (re-review N5): a guest whose last vm-stats read worked but was empty never says 'not read', even while the reads fail for two other guests (which do, as does a guest not read since)";

/** The running guests' label texts by name. */
const LABELS = `JSON.stringify(Object.fromEntries([...document.querySelectorAll("#s3-labels .s3-lbl.vm:not(.halted):not(.off)")].map((b) => [b.querySelector(".n")?.textContent ?? "", b.textContent])))`;
const P = "/api/view/vm-stats?name=";

/** Read the next guest of the round now; → its name (from the mock's request log), after the scene has redrawn. */
async function readNext(s3) {
	const { ev, wait } = s3;
	const n0 = await ev(`window.__mock.calls.length`);
	await ev(`(document.dispatchEvent(new Event("vmh:refresh")), true)`);
	const name = await until(wait, async () => ev(`(() => { const c = window.__mock.calls.slice(${n0}).find((x) => x.path.startsWith(${J(P)})); return c ? decodeURIComponent(c.path.slice(${P.length}).split("&")[0]) : null; })()`), 6000, 100);
	await wait(1300); // (the answer, then the scene's draw and its 1 s clock)
	return name;
}

test("FW 19: one guest's failed read relabels no other guest", mockChecks(ALONE), async ({ s3, check }) => {
	test.setTimeout(90_000);
	const { ev } = s3;
	await fresh(s3, VIEWS.dock1440);
	await ev(`window.__mock.failGet("/api/view/vm-stats", 502)`);
	const y = await readNext(s3);
	await ev(`window.__mock.failGet("/api/view/vm-stats", 0)`);
	// the samples on show past the limit (the failure set it to 3 min): every guest but the failed one is now without a sample in force
	await ev(`window.__mock.shiftClock(240_000)`); await s3.wait(1500);
	const L = JSON.parse(await ev(LABELS));
	const others = Object.entries(L).filter(([n]) => n !== y);
	const wrong = others.filter(([, t]) => /not read/.test(t)).map(([n, t]) => [n, t]);
	const noSample = others.filter(([, t]) => /no sample/.test(t)).length;
	check(ALONE, Boolean(y) && /not read/.test(L[y] ?? "") && others.length >= 10 && wrong.length === 0 && noSample >= 10,
		J({ failed: y, its: L[y] ?? null, others: others.length, noSample, wrong: wrong.slice(0, 4) }));
});

test("FW 19: an empty read is never 'not read'", mockChecks(EMPTY), async ({ s3, check }) => {
	test.setTimeout(90_000);
	const { ev } = s3;
	await fresh(s3, VIEWS.dock1440);
	await ev(`(window.__mock.statsVariant.v = "empty", true)`);
	const x = await readNext(s3); // its read works with no figures
	await ev(`(window.__mock.statsVariant.v = "ok", window.__mock.failGet("/api/view/vm-stats", 502), true)`);
	const y = await readNext(s3), z = await readNext(s3); // two different guests fail: the reads are failing
	await ev(`window.__mock.shiftClock(240_000)`); await s3.wait(1500);
	const L = JSON.parse(await ev(LABELS));
	await ev(`window.__mock.failGet("/api/view/vm-stats", 0)`);
	const rest = Object.entries(L).filter(([n]) => ![x, y, z].includes(n));
	const restNotRead = rest.filter(([, t]) => /not read/.test(t)).length;
	check(EMPTY, Boolean(x && y && z) && new Set([x, y, z]).size === 3 && /no sample/.test(L[x] ?? "") && !/not read/.test(L[x] ?? "")
		&& /not read/.test(L[y] ?? "") && /not read/.test(L[z] ?? "") && rest.length >= 10 && restNotRead === rest.length,
		J({ empty: [x, L[x] ?? null], failed: [[y, L[y] ?? null], [z, L[z] ?? null]], rest: rest.length, restNotRead }));
});
