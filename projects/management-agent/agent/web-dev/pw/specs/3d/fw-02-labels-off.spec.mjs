// fw-02-labels-off.spec.mjs: Atlas phase 3 final fix wave, item 2 (final review I4, R9-C; Task 3 review M2): "labels off" keeps the
// urgent labels, and a failed disk is a fault on the host. PORT-ONLY checks (tools/port-only.json), written before the fix.
//
//   guests   labels off (the stored preference, as the toolbar's button leaves it): every urgent guest's label (lvl-fault) is on the map,
//            with its fault glyph and word; no other guest's label is (nothing hovered, focused or open)
//   host     the mock's hardware holds a failed disk: the host's label carries lvl-fault and, with labels off, it and the host's plate
//            (the disk's bay id and "Failed") stay on the map; with the hardware read failing (502) the plate says "disks not read"
import { test, mockChecks } from "../../lib/s3.mjs";
import { J, until, VIEWS, fresh } from "./fw-helpers.mjs";

const GUESTS = "FW 2 (I4, R9-C): with labels off, every urgent guest's label stays on the map with its fault glyph and word, and no other guest's label shows";
const HOST = "FW 2 (T3 M2): a failed disk raises the host's label to lvl-fault; with labels off the host's label and its plate (the failed disk's bay id and 'Failed') stay on the map";
const NOTREAD = "FW 2 (T3 M2): with labels off and the hardware read failing, the host's plate still says 'disks not read' on the map";

/** What is on the map: each guest label's level, shown state and text; the host label and plate. */
const MAP = `JSON.stringify((() => {
	const on = (e) => Boolean(e && !e.classList.contains("hid") && e.getClientRects().length && getComputedStyle(e).visibility !== "hidden" && Number(getComputedStyle(e).opacity) > 0.5);
	const vms = [...document.querySelectorAll("#s3-labels .s3-lbl.vm")].map((b) => ({ name: b.querySelector(".n")?.textContent ?? "", fault: b.classList.contains("lvl-fault"), on: on(b), text: b.textContent }));
	const hl = document.querySelector('#s3-labels .s3-lbl[data-key="c:host"]'), pl = document.querySelector("#s3-host-plate");
	return { mode: document.querySelector("#s3-labels-btn")?.textContent ?? null, vms, host: hl ? { fault: hl.classList.contains("lvl-fault"), on: on(hl) } : null, plate: pl ? { on: on(pl), text: pl.textContent } : null };
})())`;

test("FW 2: labels off keeps urgent labels and the host's fault", mockChecks(GUESTS, HOST, NOTREAD), async ({ s3, check }) => {
	const { ev, wait } = s3;
	await fresh(s3, VIEWS.dock1440, "#theme=dark&tab=environment", { prefs: { "vmh-3d-labels": "off" } });
	await ev(`(document.activeElement?.blur(), true)`);
	await wait(1500);
	const m = JSON.parse(await ev(MAP));
	const faults = m.vms.filter((v) => v.fault), others = m.vms.filter((v) => !v.fault);
	check(GUESTS, m.mode === "labels · off" && faults.length >= 2 && faults.every((v) => v.on && /[✕▼]/.test(v.text)) && others.length > 0 && others.every((v) => !v.on),
		J({ mode: m.mode, faults: faults.map((v) => [v.name, v.on]), othersOn: others.filter((v) => v.on).map((v) => v.name) }));
	check(HOST, m.host?.fault === true && m.host.on === true && m.plate?.on === true && /Failed/.test(m.plate.text), J({ host: m.host, plate: m.plate && { on: m.plate.on, text: m.plate.text.slice(0, 160) } }));
	await ev(`(window.__mock.hwVariant.v = "error", document.dispatchEvent(new Event("vmh:refresh")), true)`);
	const n = await until(wait, async () => { const x = JSON.parse(await ev(MAP)); return /disks not read/.test(x.plate?.text ?? "") ? x : null; }, 8000) ?? JSON.parse(await ev(MAP));
	await wait(600);
	const n2 = JSON.parse(await ev(MAP));
	check(NOTREAD, /disks not read/.test(n2.plate?.text ?? "") && n2.plate.on === true, J({ plate: n2.plate && { on: n2.plate.on, text: n2.plate.text.slice(0, 160) }, seen: Boolean(n) }));
});
