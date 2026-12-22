// r13-03b-insp-keep.spec.mjs: Atlas phase 3, R13 fix round 1 addition (the task review's open points on R13-3): the Inspector's repaint
// on a fleet read ("vmh:fleet") keeps the keyboard's place and the scroll inside its body. PORT-ONLY check (tools/port-only.json).
//
// At 1120 x 768 (dock open), the Inspector open on db-01, two readings across a fleet read each (the repainted tabs' bodies: the
// safety tab holds focusables, the model-drawn overview, patch and processes tabs hold none; the processes tab overflows here):
// the focus on the safety tab's stop button stays on that control after the repaint, and the processes tab's scroll stays put. Each
// reading waits until the marked element is replaced (the repaint really ran; never seen = fail).
import { test, mockChecks } from "../../lib/s3.mjs";
import { J, until, uuidOf, VIEWS } from "./fw-helpers.mjs";

const NAME = "R13 fix round 1 (review, R13-3 open points): the Inspector's repaint on a fleet read keeps the focus on the same control inside its body and keeps the body's scroll position";
const FOC = "button, a[href], input, select, textarea, summary, [tabindex]";

test("R13 fix round 1: the Inspector keeps its focus and scroll across a fleet repaint", mockChecks(NAME), async ({ s3, check }) => {
	test.setTimeout(90_000);
	const { ev, wait } = s3;
	const db = uuidOf("db-01");
	await s3.page.setViewportSize(VIEWS.w1120.viewport);
	await s3.go("#theme=dark&tab=environment", 0, { quality: "low" });
	await wait(1200);
	await ev(`window.__mock.openInspector(${J({ uuid: db, name: "db-01" })})`);
	await until(wait, async () => (await ev(`document.getElementById("inspector")?.dataset.uuid ?? ""`)) === db || null, 6000);
	// Two readings, each across one fleet read that lands (vmh:refresh on Environment; the repaint is seen when the marked element leaves the
	// document: the body is rebuilt, so a repaint that never ran fails the check):
	//  focus   the safety tab (repainted unless its reason is being typed): its stop button focused (the second focusable, after the
	//          reason field); afterwards the focus must be on the focusable at the same position with the same text, inside the body
	//  scroll  the processes tab (its body overflows here): scrolled half way; afterwards the body's scrollTop must be the same (1 px)
	const across = async (mark) => {
		await ev(`(window.__r13old = (${mark})(), document.dispatchEvent(new Event("vmh:refresh")), true)`);
		return Boolean(await until(wait, async () => (await ev(`window.__r13old ? !window.__r13old.isConnected : false`)) || null, 10_000, 100));
	};
	await ev(`(document.getElementById("itab-safety")?.click(), true)`); await wait(1000);
	const f0 = JSON.parse(await ev(`JSON.stringify((() => { const b = document.getElementById("insp-body"), f = [...b.querySelectorAll(${J(FOC)})], el = f.find((e) => e.tagName === "BUTTON");
		el?.focus({ preventScroll: true }); return { n: f.length, i: f.indexOf(el), text: el?.textContent.trim() ?? null, active: Boolean(el && document.activeElement === el) }; })())`));
	const fRep = f0.active ? await across(`() => document.activeElement`) : false;
	await wait(400);
	const f1 = JSON.parse(await ev(`JSON.stringify((() => { const b = document.getElementById("insp-body"), a = document.activeElement, f = [...b.querySelectorAll(${J(FOC)})];
		return { i: f.indexOf(a), text: (a?.textContent ?? "").trim(), inBody: b.contains(a) && a !== b, on: a?.id || a?.tagName || null }; })())`));
	const focusOk = f0.active && fRep && f1.inBody && f1.i === f0.i && f1.text === f0.text;
	await ev(`(document.getElementById("itab-processes")?.click(), true)`); await wait(1200);
	const s0 = JSON.parse(await ev(`JSON.stringify((() => { const b = document.getElementById("insp-body"); b.scrollTop = Math.round((b.scrollHeight - b.clientHeight) / 2); return { sh: b.scrollHeight, ch: b.clientHeight, top: b.scrollTop }; })())`));
	const sRep = s0.sh > s0.ch + 40 ? await across(`() => document.getElementById("insp-body").firstElementChild`) : false;
	await wait(400);
	const s1 = await ev(`document.getElementById("insp-body").scrollTop`);
	const scrollOk = s0.sh > s0.ch + 40 && s0.top > 0 && sRep && Math.abs(s1 - s0.top) <= 1;
	check(NAME, Boolean(focusOk && scrollOk), J({ focus: { before: f0, repainted: fRep, after: f1 }, scroll: { before: s0, repainted: sRep, after: s1 } }));
});
