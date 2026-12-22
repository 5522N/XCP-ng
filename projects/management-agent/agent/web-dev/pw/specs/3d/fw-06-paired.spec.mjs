// fw-06-paired.spec.mjs: Atlas phase 3 final fix wave, item 6 (Codex 010-03): paired readings keep their own provenance. PORT-ONLY
// checks (tools/port-only.json), written before the fix and seen failing first.
//
// Layers open on web-01 by key Y, then the mock's Layers answer for web-01 changed (window.__mock.layersVariant.by, mock-api.js):
//   txold   rx and disk write sampled every minute to now; tx and disk read only from 47 to 19 minutes back (about 29 slots, the newest
//           about 19 min old): the network and disk readings name tx and read with their OWN time, age and coverage, in the plates'
//           readings, the table and the accessible names (plate group and table row)
//   rxgone  rx and disk write left out of the answer entirely: the readings keep the valid tx and read (with their own provenance) and
//           say "rx not read" / "write not read"
import { test, mockChecks } from "../../lib/s3.mjs";
import { J, until, uuidOf, VIEWS, fresh } from "./fw-helpers.mjs";

const OLD = "FW 6 (010-03): with tx and disk read sampled 19 min before rx and disk write and over fewer minutes, the network and disk readings give tx and read their own time, age and coverage, in the plates' readings, the table and the accessible names";
const GONE = "FW 6 (010-03): with rx and disk write absent from the answer, the valid tx and read are kept with their own time, age and coverage, and rx and write say 'not read', in the plates' readings, the table and the accessible names";

/** The primary's net and disk readings as the plates, the table and the accessible names (plate group, table row) carry them. */
const READ = `JSON.stringify(Object.fromEntries(["net", "disk"].map((k) => [k, {
	plate: document.querySelector('#s3-layers-plates .s3-lp[data-plate="' + k + '"] .s3-lr[data-role="primary"]')?.dataset.reading ?? null,
	table: document.querySelector('#s3-layers-table tr[data-plate="' + k + '"] td.g0 .s3-lr')?.dataset.reading ?? null,
	plateAria: document.querySelector('#s3-layers-plates .s3-lp[data-plate="' + k + '"]')?.getAttribute("aria-label") ?? "",
	rowAria: document.querySelector('#s3-layers-table tr[data-plate="' + k + '"]')?.getAttribute("aria-label") ?? "" }])))`;
/** "tx 120 kB/s (13:41, 19 min old · 29 of 60 min)": the second direction with its own provenance. */
const OWN = (w) => new RegExp(`\\b${w} [0-9.]+ [kMG]?B/s \\((\\d\\d:\\d\\d), (\\d+) min old · (\\d+) of 60 min\\)`);
const everywhere = (x, re) => [x.plate, x.table, x.plateAria, x.rowAria].every((t) => re.test(t ?? ""));

test("FW 6: paired readings keep their own provenance", mockChecks(OLD, GONE), async ({ s3, check }) => {
	test.setTimeout(90_000);
	const { ev, wait } = s3;
	await fresh(s3, VIEWS.dock1440);
	const u = uuidOf("web-01");
	await ev(`(() => { const b = window.__mock.sceneStats().blocks.find((x) => x.name === "web-01"); window.__mock.select({ uuid: b.uuid, name: b.name }); return true; })()`);
	await wait(300); await ev(`(document.querySelector("#s3-stage").focus({ preventScroll: true }), true)`); await s3.key("y");
	const variant = async (v) => {
		await ev(`(window.__mock.layersVariant.by[${J(u)}] = ${J(v)}, window.__mock.layersRetry(), true)`);
		return (await until(wait, async () => { const x = JSON.parse(await ev(READ)); return x.net.plate && x.net.plate !== "reading…" && (v === "txold" ? / \(/.test(x.net.plate) : /not read/.test(x.net.plate)) ? x : null; }, 10_000, 300)) ?? JSON.parse(await ev(READ));
	};
	await until(wait, async () => (await ev(`(window.__mock.layersState?.()?.ok === true)`)) || null, 8000);
	const a = await variant("txold");
	const m = OWN("tx").exec(a.net.plate ?? ""), mainAt = /· (\d\d:\d\d), /.exec((a.net.plate ?? "").replace(OWN("tx"), ""))?.[1] ?? null;
	check(OLD, everywhere(a.net, OWN("tx")) && everywhere(a.disk, OWN("read")) && /^rx [0-9.]+ [kMG]?B\/s/.test(a.net.plate ?? "") && /^write [0-9.]+ [kMG]?B\/s/.test(a.disk.plate ?? "")
		&& Boolean(m) && Number(m[2]) >= 17 && Number(m[3]) < 40 && mainAt !== null && mainAt !== m[1], J({ a, txAt: m?.[1], mainAt }));
	const b = await variant("rxgone");
	check(GONE, everywhere(b.net, OWN("tx")) && everywhere(b.disk, OWN("read")) && [b.net.plate, b.net.table].every((t) => /^rx not read/.test(t ?? "")) && [b.disk.plate, b.disk.table].every((t) => /^write not read/.test(t ?? "")),
		J(b));
	await ev(`(delete window.__mock.layersVariant.by[${J(u)}], true)`);
});
