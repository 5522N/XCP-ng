// c2-d5-held.spec.mjs: CATCH-UP 2 (integration 1, integ/p3-1): ui-test.mjs's section "final review D5 (A11Y-5), held stream: Retry and Check press…" (lines 4242-4342 at
// integ/p3-1, helpers d5hold/d5sample/d5read/d5until/d5press included), added on master by the D5 focus fix (ab86d11, 978dde5,
// b9ae637 here; 200aa93, 526f9ac, 0d2592f on master) after the port's parity base 3d14cd2. 10 checks: seven, plus the review Minor 1
// loop's two variants (a click, a key press).
//
// Ported verbatim (generated from the old section, then checked by hand). Every wait is the old runner's and is KEPT: the checks
// sample document.activeElement every 10 ms from the press on, so the time between the press and the read is what is measured (the
// held POST's 1.2 s, the 401's arrival, the 600 ms after an accept); d5until is the runner's own poll. One exception since the final fix
// wave of phase 3: d5hold waits for the unknown send itself. The old key() waited 120 ms
// after each key (key120); the old raw CDP mouse press and release are sent through a CDP session (no mouse move first), and the old
// Input.insertText is con.insertText (the same CDP call under Playwright).
import { test, mockChecks } from "../../lib/fixtures.mjs";
import { uiHelpers } from "../../lib/ui-helpers.mjs";
import { key120 as k120 } from "./p2-helpers.mjs";

test("final review D5 (A11Y-5), held stream: Retry and Check pressed from the keyboard while the send is really unknown", mockChecks(
	"final review D5 (A11Y-5), held stream: Retry is pressed from the keyboard while the send is unknown (shown and focused at the press)",
	"final review D5 (A11Y-5), held stream: an accepted Retry gives the focus to the field and never leaves it on the body (at the press or after the accept)",
	"final review D5 (A11Y-5, R5-A), held stream: a Retry answered 401 leaves the send unknown and the focus on Retry or Check, never on the body",
	"final review D5 (A11Y-5, R5-A), held stream: while a Retry's POST is out the field holds the focus; the 401 gives it back to Retry; never the body",
	"final review D5 (A11Y-5), held stream: typing in the field while a Retry is out keeps the focus in the field when the 401 comes back",
	"final review D5 (A11Y-5), held stream: Check pressed from the keyboard and then hidden (the send accepted) gives the focus to the field, never the body",
	"final review D5 (A11Y-5), held stream: focus moved elsewhere while a Retry is out stays there when the send is accepted",
	"final review D5 (A11Y-5), held stream: a Retry answered 'queued' hides Retry and gives the focus to Check, never the body",
	"final review D5 (A11Y-5, review Minor 1), held stream: a click in the field while a Retry is out keeps the focus in the field when the 401 comes back",
	"final review D5 (A11Y-5, review Minor 1), held stream: a key press in the field while a Retry is out keeps the focus in the field when the 401 comes back"), async ({ con, context, page, check }) => {
	test.setTimeout(150_000);
	const { ev, wait } = con, h = uiHelpers(con, { context }), key120 = k120(con);
	let session = null;
	const cdp = async (method, params = {}) => { session ??= await page.context().newCDPSession(page); return session.send(method, params); };
	// (the runner's d5act, verbatim: where the focus is, "body" when it rests on <body>)
	const d5act = () => ev(`(() => { const a = document.activeElement; return a === document.body || !a ? "body" : a.id ? "#" + a.id : a.className; })()`);
	const d5hold = async (text, mode = "lost-reply") => {
		await con.go("#theme=atlas&tab=fleet&dock=agent&conv=ops"); // (a page of the mock-up first: t11page clears its storage; the ready rule for the runner's 1.5 s)
		await h.t11page();
		await ev(`window.__mock.dropStream("ops", "transient", 15000)`); await wait(200);
		await ev(`window.__mock.sendMode(${JSON.stringify(mode)})`);
		await h.t11type(text); await h.t11submit();
		// (fw2) the state each case needs, waited for: a fixed 700 ms was too short once in a full run. If it never comes, the case's own check
		// fails and prints what was seen last, with the states on the way.
		const seen = []; let s = null;
		for (const t0 = Date.now(); ; await wait(50)) { s = await h.t11(); if (seen.at(-1) !== s.send) seen.push(s.send); if ((s.send === "unknown" && s.retry && s.check) || Date.now() - t0 > 8000) break; }
		return { ...s, seen };
	};
	// The sampler: started before the press, read after it ({ body: samples on <body>, n: samples, seen: the distinct places in order }).
	const d5sample = () => ev(`(() => { const s = window.__d5s = { body: 0, n: 0, seen: [], stop: null }; const at = () => { const a = document.activeElement; return !a || a === document.body ? "body" : a.id ? "#" + a.id : a.tagName; };
		const note = () => { const w = at(); s.n++; if (w === "body") s.body++; if (s.seen.at(-1) !== w) s.seen.push(w); };
		const fo = (e) => { if (!e.relatedTarget) setTimeout(note, 0); }; document.addEventListener("focusout", fo, true);
		const iv = setInterval(note, 10); s.stop = () => { clearInterval(iv); document.removeEventListener("focusout", fo, true); }; note(); return true; })()`);
	const d5read = async () => JSON.parse(await ev(`(() => { const s = window.__d5s; s.stop(); return JSON.stringify({ body: s.body, n: s.n, seen: s.seen.slice(0, 12) }); })()`));
	const d5until = async (want, ms = 4000) => { for (let t = 0; t < ms; t += 100) { if ((await ev(`document.querySelector("#composer").dataset.send`)) === want) return true; await wait(100); } return false; };
	const d5press = async (sel) => { await ev(`(document.querySelector(${JSON.stringify(sel)}).focus(), true)`); const at = await d5act(); await d5sample(); await key120("Enter"); return at; };
	// 1. An accepted Retry: the field takes the focus; the focus never rests on <body>, at the press or after the accept.
	const a0 = await d5hold("d5 held retry");
	await ev(`window.__mock.sendMode("ok")`);
	const aAt = await d5press("#send-retry");
	const aOk = await d5until("accepted"); await wait(600);
	const aSeen = await d5read(), aEnd = await d5act();
	check("final review D5 (A11Y-5), held stream: Retry is pressed from the keyboard while the send is unknown (shown and focused at the press)",
		a0.send === "unknown" && a0.retry && aAt === "#send-retry", JSON.stringify({ a0, aAt }));
	check("final review D5 (A11Y-5), held stream: an accepted Retry gives the focus to the field and never leaves it on the body (at the press or after the accept)",
		aOk && aEnd === "#prompt" && aSeen.body === 0, JSON.stringify({ aOk, aEnd, aSeen }));
	// 2. A Retry answered 401 (ruling R5-A: the sign-in; the send stays unknown): the focus ends on Retry or Check, never the body.
	const b0 = await d5hold("d5 held signin");
	await ev(`window.__mock.sendMode("unauthorised")`);
	const bAt = await d5press("#send-retry"); await wait(1500);
	const bSeen = await d5read(), bEnd = await d5act(), b1 = await h.t11();
	// (the sign-in line proves the Retry was really sent and answered 401: a press that did nothing would leave "check status")
	check("final review D5 (A11Y-5, R5-A), held stream: a Retry answered 401 leaves the send unknown and the focus on Retry or Check, never on the body",
		b0.send === "unknown" && b0.retry && bAt === "#send-retry" && b1.send === "unknown" && b1.line === "Delivery unknown · sign in, then Check" && b1.retry
		&& (bEnd === "#send-retry" || bEnd === "#send-check") && bSeen.body === 0, JSON.stringify({ b0, bAt, b1, bEnd, bSeen }));
	// 2b. The same with the POST held 1.2 s, so the Retry is really out for a while (Check and Retry hidden: "Sending…"): the field
	// holds the focus meanwhile, and Retry gets it back when the 401 leaves the send unknown again.
	await ev(`window.__mock.postDelay(1200)`);
	const cAt = await d5press("#send-retry"); await wait(500);
	const cMid = await d5act(), cMidState = await ev(`document.querySelector("#composer").dataset.send`);
	await wait(1600);
	const cSeen = await d5read(), cEnd = await d5act(), c1 = await h.t11();
	check("final review D5 (A11Y-5, R5-A), held stream: while a Retry's POST is out the field holds the focus; the 401 gives it back to Retry; never the body",
		cAt === "#send-retry" && cMidState === "sending" && cMid === "#prompt" && c1.send === "unknown" && cEnd === "#send-retry" && cSeen.body === 0, JSON.stringify({ cAt, cMidState, cMid, c1, cEnd, cSeen }));
	// 2c. Typing in the field while that Retry is out: the 401 leaves the focus in the field (the owner is writing; nothing pulls it away).
	const dAt = await d5press("#send-retry"); await wait(400);
	await con.insertText("x"); await wait(1800);
	const dSeen = await d5read(), dEnd = await d5act(), dVal = await ev(`document.querySelector("#prompt").value`), dState = await ev(`document.querySelector("#composer").dataset.send`);
	check("final review D5 (A11Y-5), held stream: typing in the field while a Retry is out keeps the focus in the field when the 401 comes back",
		dAt === "#send-retry" && dState === "unknown" && dEnd === "#prompt" && dVal === "x" && dSeen.body === 0, JSON.stringify({ dAt, dState, dEnd, dVal, dSeen }));
	await ev(`(() => { const p = document.querySelector("#prompt"); p.value = ""; p.dispatchEvent(new Event("input")); return true; })()`);
	// 2d. (review Minor 1) Clicking in the field, or moving in it with a key, while that Retry is out: the owner has taken the field,
	// so the 401 leaves the focus there even though its text did not change. A real mouse click (CDP) and a real ArrowLeft.
	for (const how of ["click", "key"]) {
		const hAt = await d5press("#send-retry"); await wait(400);
		if (how === "click") {
			const r = JSON.parse(await ev(`JSON.stringify(document.querySelector("#prompt").getBoundingClientRect())`));
			const x = r.x + r.width / 2, y = r.y + r.height / 2;
			await cdp("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
			await cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
		} else await key120("ArrowLeft");
		await wait(1600);
		const hSeen = await d5read(), hEnd = await d5act(), hState = await ev(`document.querySelector("#composer").dataset.send`), hVal = await ev(`document.querySelector("#prompt").value`);
		check(`final review D5 (A11Y-5, review Minor 1), held stream: a ${how === "click" ? "click" : "key press"} in the field while a Retry is out keeps the focus in the field when the 401 comes back`,
			hAt === "#send-retry" && hState === "unknown" && hVal === "" && hEnd === "#prompt" && hSeen.body === 0, JSON.stringify({ how, hAt, hState, hVal, hEnd, hSeen }));
		await ev(`(document.querySelector("#send-retry").focus(), true)`); // (each pass starts from Retry again)
	}
	await ev(`(window.__mock.postDelay(0), window.__mock.sendMode("ok"), true)`);
	// 3. Check pressed from the keyboard (its own page and held stream, so the send is unknown at the press whatever the run's pace);
	// its answer settles the send (accepted), so Check and Retry hide: the field, never the body.
	const e0 = await d5hold("d5 held check");
	await ev(`window.__mock.sendMode("ok")`);
	const eAt = await d5press("#send-check");
	const eOk = await d5until("accepted"); await wait(600);
	const eSeen = await d5read(), eEnd = await d5act();
	check("final review D5 (A11Y-5), held stream: Check pressed from the keyboard and then hidden (the send accepted) gives the focus to the field, never the body",
		e0.send === "unknown" && e0.check && eAt === "#send-check" && eOk && eEnd === "#prompt" && eSeen.body === 0, JSON.stringify({ e0, eAt, eOk, eEnd, eSeen }));
	// 4. The owner moves on while a Retry is out (to the conversation switcher): the accept does not pull the focus back to the field.
	const f0 = await d5hold("d5 held moved on");
	await ev(`(window.__mock.postDelay(1200), window.__mock.sendMode("ok"), true)`);
	const fAt = await d5press("#send-retry"); await wait(400);
	await ev(`(document.querySelector("#conv-switch").focus(), true)`);
	const fOk = await d5until("accepted"); await wait(600);
	const fSeen = await d5read(), fEnd = await d5act();
	await ev(`(window.__mock.postDelay(0), true)`);
	check("final review D5 (A11Y-5), held stream: focus moved elsewhere while a Retry is out stays there when the send is accepted",
		f0.send === "unknown" && fAt === "#send-retry" && fOk && fEnd === "#conv-switch" && fSeen.body === 0, JSON.stringify({ f0, fAt, fOk, fEnd, fSeen }));
	// 5. A Retry the agent answers "queued" (a busy conversation): Retry hides and Check stays, so the focus goes to Check (the next
	// control on show), never the body. The first attempt fails on the network (nothing recorded), so the Retry is a new admission.
	// (Last: it leaves a queued send behind; the next section loads a fresh page.)
	const g0 = await d5hold("d5 held queued", "network");
	await ev(`window.__mock.sendMode("queued")`);
	const gAt = await d5press("#send-retry");
	const gOk = await d5until("queued"); await wait(600);
	const gSeen = await d5read(), gEnd = await d5act(), g1 = await h.t11();
	await ev(`(window.__mock.sendMode("ok"), true)`);
	check("final review D5 (A11Y-5), held stream: a Retry answered 'queued' hides Retry and gives the focus to Check, never the body",
		g0.send === "unknown" && gAt === "#send-retry" && gOk && g1.check && !g1.retry && gEnd === "#send-check" && gSeen.body === 0, JSON.stringify({ g0, gAt, gOk, g1, gEnd, gSeen }));
	await con.clearComposer();
});
