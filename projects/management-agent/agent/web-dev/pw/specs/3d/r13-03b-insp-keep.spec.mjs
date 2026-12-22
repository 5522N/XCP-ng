// r13-03b-insp-keep.spec.mjs: Atlas phase 3, R13 fix round 1 addition (the task review's open points on R13-3): the Inspector's repaint
// on a fleet read ("vmh:fleet") keeps the keyboard's place and the scroll inside its body. PORT-ONLY check (tools/port-only.json).
//
// At 1120 x 768 (dock open), the Inspector open on db-01 on a tab the repaint redraws (processes, patch or overview: the first whose
// body overflows and holds at least two focusables, said in the detail). A focusable in the middle of the body takes the focus and the
// body is scrolled to the middle of its range. Then the scene's fleet read lands (vmh:refresh on Environment). The check waits until the
// focused element is replaced (the repaint really ran: it rebuilds the body, so the old element leaves the document; never seen = fail),
// then: the focus is on the focusable at the SAME position in the new body with the same text, not on the body or outside it, and the
// body's scrollTop is where it was (within 1 px).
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
	// the first repainted tab whose body overflows and holds two or more focusables
	let tab = null, setup = [];
	for (const t of ["processes", "patch", "overview"]) {
		await ev(`(document.getElementById(${J(`itab-${t}`)})?.click(), true)`); await wait(1200);
		const g = JSON.parse(await ev(`JSON.stringify((() => { const b = document.getElementById("insp-body"); if (!b) return null; const f = [...b.querySelectorAll(${J(FOC)})].filter((e) => e.getClientRects().length);
			return { sh: b.scrollHeight, ch: b.clientHeight, focusables: f.length }; })())`));
		setup.push({ t, ...g });
		if (g && g.sh > g.ch + 40 && g.focusables >= 2) { tab = t; break; }
	}
	let before = null, after = null, replaced = null;
	if (tab) {
		before = JSON.parse(await ev(`JSON.stringify((() => { const b = document.getElementById("insp-body"); const f = [...b.querySelectorAll(${J(FOC)})];
			const vis = f.filter((e) => e.getClientRects().length), el = vis[Math.floor(vis.length / 2)], i = f.indexOf(el);
			el.focus({ preventScroll: true }); window.__r13old = el;
			b.scrollTop = Math.round((b.scrollHeight - b.clientHeight) / 2);
			return { i, text: el.textContent.trim().slice(0, 40), tag: el.tagName, active: document.activeElement === el, top: b.scrollTop }; })())`));
		await ev(`(document.dispatchEvent(new Event("vmh:refresh")), true)`);
		replaced = await until(wait, async () => (await ev(`window.__r13old ? !window.__r13old.isConnected : false`)) || null, 10_000, 100);
		await wait(400);
		after = JSON.parse(await ev(`JSON.stringify((() => { const b = document.getElementById("insp-body"), a = document.activeElement, f = [...b.querySelectorAll(${J(FOC)})];
			return { i: f.indexOf(a), text: (a?.textContent ?? "").trim().slice(0, 40), tag: a?.tagName ?? null, onBody: a === b, inBody: b.contains(a) && a !== b, top: b.scrollTop }; })())`));
	}
	const ok = Boolean(tab && before?.active && replaced && after && after.inBody && after.i === before.i && after.text === before.text && after.tag === before.tag && Math.abs(after.top - before.top) <= 1);
	check(NAME, ok, J({ tab, setup: tab ? undefined : setup, before, replaced: Boolean(replaced), after }));
});
