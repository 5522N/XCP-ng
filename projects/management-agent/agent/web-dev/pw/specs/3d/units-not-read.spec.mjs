// units-not-read.spec.mjs: Atlas phase 3 finish. A watched unit whose state the inventory did not read (the broker's "unknown", when a
// listing was cut short) is neither down nor well. PORT-ONLY checks (tools/port-only.json), written before the change.
//
//   words   a healthy guest whose watched unit is not read: the table, the map's label, list and card, the spoken summary and the
//           Inspector say that it was not read; none says that it is down, or that all is well; the urgent count and the "units down"
//           counter do not rise
//   steps   a unit that is down, then not read, then active: nothing is announced for the read that lacks it, and one clearance when the
//           unit is seen active; a unit that goes from active to not read and back announces nothing
import { test, mockChecks } from "../../lib/s3.mjs";
import { J, uuidOf, inv, R14_VIEWS, load, openSurface, urgent } from "./r14-helpers.mjs";

const N = {
	words: "watched unit not read: the table, the map's label, list and card, the spoken summary and the Inspector say not read, never down and never that all is well; the urgent and units-down counts do not rise",
	some: "one of three watched units not read: the table reads 2/3 and not read, the card 2/3 active and names it, the Inspector names it; nothing says that all are active",
	down: "watched unit down, then not read, then active: the read that lacks it announces nothing, and the clearance comes once, when it is seen active",
	well: "watched unit active, then not read, then active again: nothing is announced",
};
const land = async (s3, js) => { const t = await s3.ev(`new Promise((done) => { ${js}; document.querySelector("#s3-live").textContent = ""; document.addEventListener("vmh:fleet", () => setTimeout(() => done(document.querySelector("#s3-live").textContent), 500), { once: true }); document.dispatchEvent(new Event("vmh:refresh")); })`); await s3.wait(150); return t; };
/** Give the guest one watched unit in this state and nothing else wrong. */
const unit = (name, active) => `(() => { const e = ${inv(name)}; e.status = "ok"; e.stale = false; e.patch.security = 0; e.patch.reboot_needed = false; e.os.kernel_current = true; e.patch.monthly = { month: "2026-12", result: "ok", detail: null };
	e.units = { failed: [], watched: [{ unit: "app.service", active: ${J(active)}, sub: ${J({ active: "running", failed: "failed", unknown: "unknown" }[active])}, enabled: null, since: null, restartable: false }] }; })()`;
const DOWN = /service down|is unknown|unknown \(unknown\)|down: /i, WELL = /no open issues|no issue|all watched units active|1\/1/i, NOT = /watched units? not read|not read: app\.service|app\.service.{0,12}not read/i;

test("watched units not read: the words", mockChecks(N.words), async ({ s3, check }) => {
	test.setTimeout(90_000);
	const { ev, wait } = s3, G = "dns-01", id = uuidOf(G);
	await load(s3, R14_VIEWS[0]);
	await openSurface(s3, "list"); await ev(`(document.querySelector("#s3-list .s3-close").click(), true)`); // (a focus mode on, so the urgent chip counts)
	await land(s3, unit(G, "active"));
	const count = async () => ({ urgent: (await urgent(ev)).n, down: await ev(`[...document.querySelectorAll("[data-issue=watched]")].map((e) => e.textContent.replace(/\\s+/g, " ").trim()).join("|")`) });
	const c0 = await count();
	const live = await land(s3, unit(G, "unknown"));
	const c1 = await count(), w = await ev(`({ aria: document.querySelector('#s3-labels .s3-lbl[data-key="vm:${id}"]').getAttribute("aria-label"), sum: /Not fully read:[^.]*(?:\\.service)?[^.]*\\./.exec(document.querySelector("#s3-summary").textContent)?.[0] ?? "" })`);
	await ev(`(document.querySelector("#s3-list-btn").click(), true)`); await wait(300);
	w.list = await ev(`document.querySelector('#s3-list-body tr[data-uuid="${id}"]').textContent`); await ev(`(document.querySelector("#s3-list .s3-close").click(), true)`); await wait(200);
	await ev(`(document.querySelector('#s3-labels .s3-lbl[data-key="vm:${id}"]').click(), document.querySelector('[data-dock="inspector"], #dock-inspector')?.click(), true)`); await wait(500);
	w.card = await ev(`[...document.querySelector("#s3-card").children].filter((e) => !e.hidden).map((e) => e.textContent).join(" ")`);
	w.insp = await ev(`document.querySelector("#insp-body").textContent`);
	await ev(`(document.querySelector("#itab-processes, #itab-procs")?.click(), true)`); await wait(200);
	w.procs = await ev(`document.querySelector("#insp-body").textContent.slice(0, 220)`);
	w.table = await ev(`(() => { const r = [...document.querySelectorAll("#fleet-body tr.vrow")].find((x) => x.dataset.vm === ${J(G)}); return [...r.querySelectorAll("td [title]")].map((e) => e.textContent + " = " + e.title).filter((t) => /unit|not read/i.test(t)).join(" | "); })()`);
	const texts = Object.entries(w), lies = texts.filter(([, t]) => DOWN.test(t) || WELL.test(t)).map(([k]) => k), silent = texts.filter(([k, t]) => !(k === "sum" ? /dns-01 \(watched units\)/ : NOT).test(t)).map(([k]) => k);
	check(N.words, lies.length === 0 && silent.length === 0 && c0.urgent > 0 && J(c0) === J(c1) && !/dns-01/.test(live), J({ lies, silent, c0, c1, live, ...w, card: w.card.slice(0, 260), insp: w.insp.slice(0, 160) }));
});

test("watched units not read: one of three", mockChecks(N.some), async ({ s3, check }) => {
	test.setTimeout(60_000);
	const { ev, wait } = s3, G = "dns-01", id = uuidOf(G);
	await load(s3, R14_VIEWS[0]);
	await land(s3, `${unit(G, "active")}; ${inv(G)}.units.watched = ["a.service", "b.service", "c.service"].map((u, i) => ({ unit: u, active: i === 2 ? "unknown" : "active", sub: i === 2 ? "unknown" : "running", enabled: null, since: null, restartable: false }))`);
	await ev(`(document.querySelector('#s3-labels .s3-lbl[data-key="vm:${id}"]').click(), document.querySelector('[data-dock="inspector"], #dock-inspector')?.click(), true)`); await wait(500);
	const w = await ev(`({ card: document.querySelector("#s3-card").textContent, insp: document.querySelector("#insp-body").textContent,
		table: [...[...document.querySelectorAll("#fleet-body tr.vrow")].find((x) => x.dataset.vm === ${J(G)}).querySelectorAll("td [title]")].map((e) => e.textContent + " = " + e.title).filter((t) => /unit|not read/i.test(t)).join(" | ") })`);
	check(N.some, /2\/3 active · not read: c\.service/.test(w.card) && /Watched units not read: c\.service/.test(w.insp) && /^2\/3 = The watched units that were read are active \| not read = State not read: c\.service$/.test(w.table) && !/all watched units active|3\/3|no open issues/i.test(w.card + w.insp + w.table), J({ ...w, card: /watched units.{0,60}/.exec(w.card.slice(60))?.[0], insp: w.insp.slice(0, 120) }));
});

for (const [k, seq, want] of [["down", ["failed", "unknown", "unknown", "active", "active"], [null, "", "", "cleared", ""]], ["well", ["active", "unknown", "active"], [null, "", ""]]]) {
	test(`watched units not read: ${k}`, mockChecks(N[k]), async ({ s3, check }) => {
		test.setTimeout(60_000);
		await load(s3, R14_VIEWS[0]);
		const T = []; for (const a of seq) T.push((await land(s3, unit("dns-01", a))).split("; ").filter((x) => x.startsWith("dns-01")).join("; "));
		check(N[k], want.every((x, i) => x === null || (x === "" ? T[i] === "" : T[i].includes(x))), J(T));
	});
}
