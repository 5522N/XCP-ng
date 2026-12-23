// r15-01-evidence.spec.mjs: Atlas phase 3, the fix round after Codex 015. PORT-ONLY checks (tools/port-only.json), written before the change.
//
//   015-01  "issue cleared" is announced only when the guest's OWN new inventory entry shows it. An unreachable guest (dns-01); then either the
//           inventory fails twice and comes back without that guest, with a skipped entry, or with a skipped entry that carries last_ok; or the
//           guest is shut down with no failure at all. No clearance; the fault back is not "new"; a healthy read clears it once. Meanwhile the
//           guest's words on the map say that its faults are unknown and why, never "no issue"
//   015-02  the map's labels do not grow during a failure: no visible "faults unknown", the words kept where a guest is read or announced;
//           the fold groups, the open list, the focus and the selection stay through failure, second failure and recovery
import { test, mockChecks } from "../../lib/s3.mjs";
import { MOCK_VMS } from "../../../fixtures.js";
import { J, uuidOf, inv, R14_VIEWS, load, openSurface, isOpen } from "./r14-helpers.mjs";

const CASES = { omitted: "a good inventory without the guest", skipped: "a skipped entry with no figures", lastok: "a skipped entry that carries last_ok", halted: "shut down and skipped, no inventory failure" };
const N = {
	clear: (c) => `015-01: an unreachable guest, then ${CASES[c]}: no clearance is announced, the same fault back is not new, and a healthy read announces one clearance`,
	words: (c) => `015-01: an unreachable guest, then ${CASES[c]}: its label's name, tooltip row, card and the spoken summary say its faults are unknown and why, never that it has none`,
	rebuilt: "015-01: an unreachable guest rebuilt under the same name with a new uuid: the old one is removed, nothing is cleared, and the new one's healthy read announces nothing",
	partial: "015-01: an incomplete read without the security count and the reboot answer: the list, the card and the label's name say which parts were not read, never no issue or reboot no",
	sandbox: "015-01: a sandbox reads not inventoried (sandbox) in the list, the card and its label's name; the summary names it apart and gives no other guest a clean bill before the unknown ones are named",
	labels: "015-02: during a failed inventory read no map label shows the words faults unknown; its accessible name, the list row, the card and an open fold list do",
	fold: (v) => `015-02: ${v.name}: an open fold list through a failed inventory read, a second one and the recovery: every group keeps its guests, the list stays open with the same guests, focus and selection, and the recovery is exactly as before`,
};
const FAIL = `window.__mock.failGet("/api/view/inventory", 502)`, GOOD = `window.__mock.failGet("/api/view/inventory", 0)`, ID = uuidOf("dns-01");
/** One read by the scene. → what was announced (the live line is emptied first, so silence reads as "") */
const land = async (s3, js) => { const t = await s3.ev(`new Promise((done) => { ${js}; document.querySelector("#s3-live").textContent = ""; document.addEventListener("vmh:fleet", () => setTimeout(() => done(document.querySelector("#s3-live").textContent), 500), { once: true }); document.dispatchEvent(new Event("vmh:refresh")); })`); await s3.wait(150); return t; };
const SET = `window.__r15 ??= (() => { const I = window.__mock.inventory, e = I.vms.find((x) => x.uuid === ${J(ID)}), ok = structuredClone(e); ok.status = "ok"; ok.stale = false; ok.patch.security = 0; ok.patch.reboot_needed = false; ok.units = { failed: [], watched: [] }; ok.os.kernel_current = true;
	const none = { ...structuredClone(ok), collected_at: null, stale: true, os: { pretty: null, kernel_running: null, kernel_installed: null, kernel_current: null }, patch: { manager: null, pending: null, security: null, reboot_needed: null, last_update: null, pending_list: [], monthly: { month: null, result: null, detail: null } }, uptime_s: null, load: null, memory: null };
	const put = (x) => { const i = I.vms.findIndex((y) => y.uuid === ${J(ID)}); if (i >= 0) I.vms.splice(i, 1); if (x) I.vms.push(x); };
	return { ok: () => put(structuredClone(ok)), down: () => put({ ...structuredClone(none), status: "unreachable", detail: "ssh: connect timed out", stale: false, last_ok: { ...structuredClone(ok), stale: true } }), omitted: () => put(null), skipped: () => put({ ...structuredClone(none), status: "skipped", skipped_why: "patching in progress (an rb_patch or patch_vm plan is running)" }), lastok: () => put({ ...structuredClone(none), status: "skipped", skipped_why: "patching in progress (an rb_patch or patch_vm plan is running)", last_ok: { ...structuredClone(ok), stale: true } }), partial: () => put({ ...structuredClone(ok), status: "incomplete", detail: "read cut off by the time limit", patch: { ...structuredClone(ok).patch, security: null, reboot_needed: null } }), halted: () => put({ ...structuredClone(none), status: "skipped", skipped_why: "not running (halted)", last_ok: { ...structuredClone(ok), stale: true } }) }; })()`;
const put = (k) => `(${SET}).${k}()`;
const power = (p) => (p === "Running" ? `window.__mock.bodyGet("/api/view/vms")` : `window.__mock.bodyGet("/api/view/vms", ${J(MOCK_VMS.map((v) => (v.uuid === ID ? { ...v, power_state: p } : v)))})`);
const LIE = /no open issues|no issue|no VM needs attention/i;
const words = async (s3, id = ID) => {
	const { ev, wait } = s3, out = {};
	Object.assign(out, await ev(`({ aria: document.querySelector('#s3-labels .s3-lbl[data-key="vm:${id}"]').getAttribute("aria-label"), sum: document.querySelector("#s3-summary").textContent })`));
	await ev(`(document.querySelector("#s3-list").hidden && document.querySelector("#s3-list-btn").click(), true)`); await wait(300);
	out.row = await ev(`document.querySelector('#s3-list-body tr[data-uuid="${id}"]').textContent`); await ev(`(document.querySelector("#s3-list .s3-close").click(), true)`); await wait(200);
	await ev(`(document.querySelector('#s3-labels .s3-lbl[data-key="vm:${id}"]').click(), true)`); await wait(300);
	out.card = await ev(`[...document.querySelector("#s3-card").children].filter((e) => !e.hidden).map((e) => e.textContent).join(" ")`); await ev(`(document.querySelector("#s3-card .s3-close").click(), true)`); await wait(200);
	return out;
};
for (const c of Object.keys(CASES)) test(`015-01: ${c}`, mockChecks(N.clear(c), N.words(c)), async ({ s3, check }) => {
	test.setTimeout(120_000);
	await load(s3, R14_VIEWS[0]);
	const T = []; const step = async (what, js) => { T.push([what, await land(s3, js)]); };
	await step("healthy", put("ok")); await step("unreachable", put("down"));
	if (c !== "halted") { await step("inventory fails", FAIL); await step("fails again", FAIL); }
	await step(CASES[c], c === "halted" ? `${put("halted")}; ${power("Halted")}` : `${GOOD}; ${put(c)}`);
	const w = await words(s3); await step("the same again", "");
	await step("unreachable again", `${put("down")}; ${power("Running")}`); await step("healthy", put("ok")); await step("healthy again", "");
	const about = (t) => t.split("; ").filter((x) => x.startsWith("dns-01")), all = T.map(([k, t]) => [k, about(t)]);
	const cleared = all.map(([, m]) => m.filter((x) => /cleared/.test(x)).length), fresh = all.map(([, m]) => m.filter((x) => /unreachable/.test(x)).length), n = all.length;
	check(N.clear(c), cleared.every((x, i) => x === (i === n - 2 ? 1 : 0)) && fresh.every((x, i) => x === (i === 1 ? 1 : 0)), J(T));
	const why = { omitted: /not collected/, skipped: /patching in progress/, lastok: /patching in progress/, halted: /not running/ }[c];
	const sum = /[^.]*unknown for [^.]*\./.exec(w.sum)?.[0] ?? "";
	check(N.words(c), [w.aria, w.row, w.card].every((t) => /faults unknown/.test(t) && why.test(t) && !LIE.test(t)) && /dns-01/.test(sum) && !LIE.test(w.sum), J({ aria: w.aria, row: w.row, card: w.card.slice(0, 300), sum }));
});

test("015-01: a partial read", mockChecks(N.partial), async ({ s3, check }) => {
	test.setTimeout(60_000);
	await load(s3, R14_VIEWS[0]); await land(s3, put("partial"));
	const w = await words(s3), re = /security, reboot, failed units not read/, box = await s3.ev(`(() => { document.querySelector("#s3-list-btn").click(); document.getAnimations().forEach((a) => a.finish()); const c = document.querySelector('#s3-list-body tr[data-uuid="${ID}"]').cells[3], r = c.getBoundingClientRect(), l = document.querySelector("#s3-list").getBoundingClientRect(); return { cut: c.scrollWidth > c.clientWidth + 1, inside: r.right <= l.right + 1 }; })()`);
	check(N.partial, [w.aria, w.row, w.card].every((t) => re.test(t) && !LIE.test(t)) && /rebootnot read/.test(w.card) && !box.cut && box.inside, J({ aria: w.aria, row: w.row, card: w.card.slice(0, 260), box }));
});
test("015-01: a sandbox", mockChecks(N.sandbox), async ({ s3, check }) => {
	test.setTimeout(60_000);
	const id = uuidOf("sbx-alpha-01");
	await load(s3, R14_VIEWS[0]); await land(s3, "");
	const w = await words(s3, id), re = /not inventoried \(sandbox\)/, n = w.sum.indexOf("No other VM"), u = w.sum.indexOf("aults unknown for");
	check(N.sandbox, [w.aria, w.row, w.card].every((t) => re.test(t) && !LIE.test(t) && !/faults unknown/.test(t)) && /[^.]*not inventoried[^.]*sbx-alpha-01/i.test(w.sum) && u >= 0 && !/unknown for [^.]*sbx-/.test(w.sum) && (n < 0 || n > u), J({ aria: w.aria, row: w.row, card: w.card.slice(0, 160), sum: w.sum.slice(0, 900) }));
});
test("015-01: rebuilt", mockChecks(N.rebuilt), async ({ s3, check }) => {
	test.setTimeout(60_000);
	await load(s3, R14_VIEWS[0]);
	const NEW = "0000beef-0000-4000-8000-00000000beef", rebuilt = J(MOCK_VMS.map((v) => (v.uuid === ID ? { ...v, uuid: NEW } : v)));
	await land(s3, put("ok")); const a = await land(s3, put("down"));
	const b = await land(s3, `window.__mock.bodyGet("/api/view/vms", ${rebuilt})`); // (the inventory still holds the old guest's entry, under the same name)
	const c = await land(s3, `${put("ok")}; window.__mock.inventory.vms.find((e) => e.uuid === ${J(ID)}).uuid = ${J(NEW)}`);
	check(N.rebuilt, /dns-01 unreachable/.test(a) && /dns-01 appeared/.test(b) && /dns-01 removed/.test(b) && !/cleared|unreachable/.test(b) && c === "", J({ a, b, c }));
});

test("015-02: the labels' words", mockChecks(N.labels), async ({ s3, check }) => {
	test.setTimeout(90_000);
	await load(s3, R14_VIEWS[3 - 1]); const o = await openSurface(s3, "fold"); await land(s3, FAIL);
	if (!(await isOpen(s3.ev, "fold"))) await openSurface(s3, "fold", true);
	const L = await s3.ev(`(() => { const l = [...document.querySelectorAll("#s3-labels .s3-lbl.vm")], f = [...document.querySelectorAll("#s3-fold-list .s3-fold-item")]; return { all: l.length, shown: l.filter((e) => /unknown|\\?/.test(e.textContent)).length, aria: l.filter((e) => /faults unknown/.test(e.getAttribute("aria-label"))).length, fold: f.length, foldSays: f.filter((e) => /faults unknown/.test(e.textContent)).length }; })()`);
	const w = await words(s3);
	check(N.labels, o.open && L.all > 0 && L.shown === 0 && L.aria === L.all && L.fold > 0 && L.foldSays === L.fold && [w.row, w.card].every((t) => /faults unknown/.test(t)), J({ L, row: w.row, card: w.card.slice(0, 120) }));
});
for (const view of R14_VIEWS.slice(0, 3)) test(`015-02: the fold list (${view.name})`, mockChecks(N.fold(view)), async ({ s3, check }) => {
	test.setTimeout(120_000);
	const { ev } = s3;
	await load(s3, view); await ev(`window.__mock.delayGet("/api/view/vm-stats", 600000)`); await s3.wait(600); // (no new reading meanwhile: a label that says "cpu 12 %" for "no sample" is shorter, and folds differently for its own reason)
	await land(s3, ""); const o = await openSurface(s3, "fold");
	await ev(`(document.querySelector("#s3-fold-list .s3-fold-item:last-child")?.focus(), true)`);
	const read = () => ev(`(() => { const a = document.activeElement; return { groups: [...document.querySelectorAll("#s3-folds .s3-fold")].map((g) => g.dataset.keys.split(" ").map((k) => document.querySelector('#s3-labels [data-key="' + k + '"] .n')?.textContent).sort().join("+")).sort(), open: !document.querySelector("#s3-fold-list").hidden, list: [...document.querySelectorAll("#s3-fold-list .s3-fold-item")].map((e) => e.dataset.key), at: a?.dataset?.key ?? a?.id ?? a?.tagName, inList: Boolean(a?.closest("#s3-fold-list")), sel: window.__mock.selection()?.uuid ?? null }; })()`);
	const a = await read(); await land(s3, FAIL); const b = await read(); await land(s3, FAIL); const b2 = await read(); await land(s3, GOOD); const c = await read();
	// (the statement is wider than the urgent chip it replaces, and no label may lie under it: one guest beside it may fold alone meanwhile)
	const rest = (x) => J({ ...x, groups: 0 }), kept = (x) => a.groups.every((g) => x.groups.includes(g)) && x.groups.filter((g) => !a.groups.includes(g)).every((g) => !g.includes("+")) && x.groups.length <= a.groups.length + (view === R14_VIEWS[0] ? 1 : 0); // (only the full 1440 width needs it)
	check(N.fold(view), o.open && a.open && a.inList && a.sel && [b, b2, c].every((x) => rest(x) === rest(a)) && [b, b2].every(kept) && J(c) === J(a), J({ sel: a.sel, same: [b, b2, c].map((x) => Object.keys(a).filter((k) => J(x[k]) !== J(a[k]))), extra: b.groups.filter((g) => !a.groups.includes(g)), a, b, c }));
});
