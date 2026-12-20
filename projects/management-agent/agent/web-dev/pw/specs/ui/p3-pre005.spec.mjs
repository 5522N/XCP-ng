// p3-pre005.spec.mjs: ui-test.mjs 5336-5673, PRE-005: the fix wave before Codex review 005 (brief fix-pre005-brief.md,
// 2026-12-18), with its fix rounds 1-3. Faults the 005 evidence capture exposed: a header popover cut off at 200 % (P5-A), failed
// authority chips folded away at 200 % behind a +N label that names only the worst kind (P5-B), "Send again" merging a kept message
// into a typed draft (P5-C), the 21-guest cap not naming the guest left out (P5-D), the lock chip cut at 1440 (5a), "reviews · ?"
// beside "<name> · unknown" (P5-E), the window chip hidden while its source has not answered (P5-F), a failed Check leading with the
// raw error (5d) and Send without a description when a removed chip disables it (5e).
//
// Window sizes: every size is sent as the runner sent it, Emulation.setDeviceMetricsOverride through a CDP session (p.cdp), since
// the 200 % stand-in needs deviceScaleFactor 2 (page.setViewportSize cannot set it). Names carrying `${k}` are declared expanded.
// Loads: the runner's 2.5-4 s settle after each load became the ready rule plus p5settled() (the header's reads drawn: the reviews
// count answered, or for a first load with held and failing reads every authority chip on its "unknown"/"…" word), then the
// header's fold pass (300 ms). Kept, commented: p5fail's 600 ms after its awaited reads (a helper, verbatim), the 600-800 ms after a
// window resize (the fold pass), and the popovers' 250/150 ms around each open and Esc.
import { test, mockChecks } from "../../lib/fixtures.mjs";
import { uiHelpers } from "../../lib/ui-helpers.mjs";
import { p3, T22_LEAD } from "./p3-helpers.mjs";

const P5_NARROW = { width: 720, height: 460, deviceScaleFactor: 2, mobile: false };
const P5_WIDE = { width: 1440, height: 920, deviceScaleFactor: 1, mobile: false };
const P5_SWEEP = [[720, 460], [800, 920], [900, 920], [901, 920], [930, 920], [959, 920], [960, 920], [1024, 920], [1100, 920], [1180, 920], [1280, 920], [1366, 920], [1440, 920]];
/** The header's authority chips and the agent chip as drawn (ui-test.mjs 5357-5370, verbatim). */
const P5_CHIPS = `(() => { const hb = document.querySelector("header.top").getBoundingClientRect();
	const one = (id) => { const c = document.getElementById(id); if (!c) return null; const r = c.getBoundingClientRect(), t = c.querySelector(".chip-t") ?? c;
		return { text: c.textContent, title: c.title, off: c.classList.contains("chip-off"), hidden: c.hidden, shown: c.getClientRects().length > 0 && r.width > 0,
			inside: r.left >= -0.5 && r.right <= innerWidth + 0.5 && r.top >= hb.top - 0.5 && r.bottom <= hb.bottom + 0.5, cut: t.scrollWidth > t.clientWidth + 1 || c.scrollWidth > c.clientWidth + 1,
			clip: (() => { for (let a = c.parentElement; a; a = a.parentElement) { const cs = getComputedStyle(a); if (cs.overflowX === "visible" && cs.overflowY === "visible") continue; const q = a.getBoundingClientRect();
				if (r.left < q.left - 0.5 || r.right > q.right + 0.5 || r.top < q.top - 0.5 || r.bottom > q.bottom + 0.5) return (a.id || a.className || a.tagName) + ":" + Math.round(q.left) + "-" + Math.round(q.right); } return null; })() }; };
	const kind = (c) => c.classList.contains("bad") ? "alert" : c.classList.contains("warn") ? "warning" : c.classList.contains("live") || (c.id === "chip-window" && /· \\d+$/.test(c.textContent)) ? "active" : "plain";
	const more = document.querySelector("#chip-more");
	return { lock: one("chip-lock"), window: one("chip-window"), reviews: one("reviews-btn"), agent: one("chip-agent"),
		more: more.hidden ? null : { text: more.textContent, label: more.getAttribute("aria-label") },
		off: [...document.querySelectorAll(".top .chip-off")].map((c) => ({ id: c.id || "extra", kind: kind(c) })), sw: document.scrollingElement.scrollWidth, iw: innerWidth }; })()`;
/** The +N label the rule expects for the folded chips `off` (ui-test.mjs 5373-5376, verbatim). */
const p5moreWant = (off) => {
	const kinds = [["alert", "✕", "alerts"], ["warning", "▲", "warnings"], ["active", "●", "active"]].map(([k, g, pl]) => { const n = off.filter((o) => o.kind === k).length; return n ? { g, w: `${n} ${n > 1 ? pl : k}` } : null; }).filter(Boolean);
	return { text: [`+${off.length}`, ...kinds.map((x) => `${x.g} ${x.w}`)].join(" · "), label: `${off.length} more status chip${off.length === 1 ? "" : "s"}${kinds.map((x) => `, ${x.w}`).join("")}` };
};
/** One header popover's box against the window (ui-test.mjs 5379-5382, verbatim). */
const P5_BOX = (id) => `(() => { const e = document.getElementById(${JSON.stringify(id)}); if (!e || e.hidden || !e.getClientRects().length) return null;
	const r = e.getBoundingClientRect(), vw = document.documentElement.clientWidth, vh = innerHeight;
	return { l: Math.round(r.left), r: Math.round(r.right), t: Math.round(r.top), b: Math.round(r.bottom), w: Math.round(r.width), vw, vh,
		ok: r.left >= 7.5 && r.right <= vw + 0.5 && r.width <= vw - 16 + 0.5 && r.top >= -0.5 && r.bottom <= vh + 0.5 }; })()`;
/** Each header control's box against the window and its clipping ancestors (ui-test.mjs 5566-5569, verbatim). */
const P5_CTRLS = `(() => { const out = {}; for (const id of ["chip-more", "palette-btn", "theme", "account-btn"]) { const c = document.getElementById(id); if (!c || c.hidden || !c.getClientRects().length) { out[id] = null; continue; }
	const r = c.getBoundingClientRect(); let clip = null;
	for (let a = c.parentElement; a && !clip; a = a.parentElement) { const cs = getComputedStyle(a); if (cs.overflowX === "visible" && cs.overflowY === "visible") continue; const q = a.getBoundingClientRect(); if (r.left < q.left - 0.5 || r.right > q.right + 0.5 || r.top < q.top - 0.5 || r.bottom > q.bottom + 0.5) clip = a.id || a.className || a.tagName; }
	out[id] = { l: Math.round(r.left), r: Math.round(r.right), inWin: r.left >= -0.5 && r.right <= innerWidth + 0.5 && r.top >= -0.5, clip }; } return out; })()`;

/** PRE-005's helpers over one page (ui-test.mjs 5344-5401), their own settles kept as the runner had them. */
function p5(con, p) {
	const { ev, wait } = con;
	const q = {};
	q.log = (m) => console.log(`  [${new Date().toTimeString().slice(0, 8)}] p5: ${m}`);
	q.size = (s) => p.cdp("Emulation.setDeviceMetricsOverride", s);
	q.chips = () => ev(P5_CHIPS);
	q.box = (id) => ev(P5_BOX(id));
	q.ctrls = () => ev(P5_CTRLS);
	/** Fail the lock, delegations and approvals reads (or clear the failures) and re-read them all, awaited (then the runner's 600 ms). */
	q.fail = async (on) => {
		await ev(`(window.__mock.failGet("/api/view/lock", ${on ? 502 : 0}), window.__mock.failGet("/api/delegations", ${on ? 502 : 0}), window.__mock.failApprovals(${on ? "true" : "false"}), true)`);
		await ev(`window.__mock.readShared().then(() => window.__mock.reviewsRead({})).then(() => true)`); await wait(600);
	};
	/** After a load: the header's reads drawn (see the file header), then the fold pass. `first`: a first load with held/failing reads. */
	q.settled = async (first = false) => {
		if (first) await p.until(q.chips, (c) => ["lock", "window", "reviews"].every((id) => /· (unknown|…)$/.test(c[id]?.text ?? "")), 4000);
		else await p.until(() => ev(`document.querySelector("#reviews-btn")?.textContent ?? ""`), (t) => /^reviews · \d+$/.test(t), 4000);
		await wait(300);
	};
	/** Open the header popover `panel` through its control `btn` (a folded chip: through its +N entry), measure it, close it (Esc). */
	q.open = async (btn, panel) => {
		await ev(`(scrollTo(0, 0), document.scrollingElement.scrollTop = 0, true)`);
		const how = await ev(`(() => { const b = document.getElementById(${JSON.stringify(btn)}); if (!b) return "missing";
			if (b.getClientRects().length && !b.classList.contains("chip-off")) { b.click(); return "direct"; }
			const m = document.querySelector("#chip-more"); if (!m || m.hidden) return "not on show";
			m.click(); const it = document.querySelector('#chip-overflow .ov-item[data-for="${btn}"]'); if (!it) return "not listed"; it.click(); return "via +N"; })()`);
		await wait(250);
		const box = await q.box(panel);
		await p.key("Escape"); await wait(150);
		return { how, ...(box ?? { box: null }) };
	};
	/** Every header popover at the current size and state. */
	q.popovers = async () => {
		const out = {};
		for (const [btn, panel] of [["more-btn", "more-menu"], ["runtime-btn", "evidence"], ["reviews-btn", "reviews-tray"], ["chip-window", "window-detail"], ["chip-more", "chip-overflow"], ["account-btn", "account-menu"]]) out[panel] = await q.open(btn, panel);
		return out;
	};
	return q;
}
const P5A = (k) => `pre-005 P5-A: at ${k} every header popover (More, evidence, reviews tray, window detail, +N list, account) opens wholly inside the window, left edge at 8 px or more, at most the window less 16 px wide`;
const R1 = (k) => `pre-005 fix round 1: ${k}: the lock, window and reviews chips are on show, unknown or reading, and wholly inside every clipping ancestor (none under +N), the page not wider than the window`;

test("pre-005 P5-A: every header popover lies inside the window at 720 x 460 and 1440 x 920 (good and failed reads)", mockChecks(
	P5A("720 good"), P5A("720 failed"), P5A("1440 good"), P5A("1440 failed")), async ({ con, check }) => {
	const p = p3(con, null), q = p5(con, p);
	const res = {};
	for (const [name, size] of [["720", P5_NARROW], ["1440", P5_WIDE]]) {
		q.log(`popovers ${name}`);
		await q.size(size);
		await con.go("#theme=atlas&tab=environment&dock=agent"); await q.settled();
		res[`${name} good`] = await q.popovers();
		await q.fail(true);
		res[`${name} failed`] = await q.popovers();
		await q.fail(false);
	}
	for (const [k, v] of Object.entries(res)) {
		const bad = Object.entries(v).filter(([pp, b]) => !(b.ok || (pp === "chip-overflow" && b.how === "not on show") || (pp === "window-detail" && b.how === "not on show" && /good/.test(k))));
		check(P5A(k), bad.length === 0 && v["reviews-tray"].ok === true, JSON.stringify(bad.length ? Object.fromEntries(bad) : Object.fromEntries(Object.entries(v).map(([pp, b]) => [pp, [b.how, b.l, b.r, b.b]]))));
	}
});

test("pre-005 P5-A: at 720 x 460 the reviews tray opened from the dock's review strip (the page scrolled to the dock) opens inside the window", mockChecks(
	"pre-005 P5-A: the tray opened by the strip's '→ open' with the header a window or more above lies wholly inside the window (not opened out of sight)"), async ({ con, check }) => {
	const { ev, wait } = con, p = p3(con, null), q = p5(con, p);
	q.log("tray from the strip");
	await q.size(P5_NARROW);
	await con.go("#theme=atlas&tab=fleet&dock=agent"); await q.settled();
	await ev(`(document.querySelector("#review-strip").scrollIntoView({ block: "start" }), true)`); await wait(300); // (the runner's settle after the scroll)
	await ev(`(document.querySelector("#review-strip .rs-open")?.click(), true)`);
	await p.until(() => q.box("reviews-tray"), (b) => !!b); // (the runner's 300 ms)
	const r = { ...(await q.box("reviews-tray")), scrollY: await ev(`Math.round(scrollY)`) };
	await p.key("Escape");
	check("pre-005 P5-A: the tray opened by the strip's '→ open' with the header a window or more above lies wholly inside the window (not opened out of sight)",
		!!r && r.scrollY > 460 && r.ok === true, JSON.stringify(r));
});

test("pre-005 P5-B, 5a, P5-E: a failed lock, window or reviews read is never folded, never cut, and says '<name> · unknown'; +N counts what it hides by kind", mockChecks(
	"pre-005 P5-B: at 720 x 460 with every authority read failed, 'lock · unknown', 'window · unknown' and 'reviews · unknown' are on the header (never folded, inside it and every clipping ancestor, uncut), the agent chip too, and the page does not scroll sideways",
	"pre-005 P5-B: at 720 x 460 the +N button's text and spoken name count what it hides by kind (here an alert among plain status)",
	"pre-005 5a, P5-E: at 1440 x 920 the failed chips show their whole text ('lock · unknown' uncut, 'window · unknown', 'reviews · unknown'), none folded, and the Watch problem stays on show (FR-A3)",
	"pre-005 P5-B: with an alert, a warning and active chips folded at once, +N names each kind with its count (never only the worst), in its text and spoken name"), async ({ con, check }) => {
	const { ev, wait } = con, p = p3(con, null), q = p5(con, p);
	q.log("unknown chips 720");
	await q.size(P5_NARROW);
	await con.go("#theme=atlas&tab=environment&dock=inspector"); await q.settled();
	await q.fail(true);
	const narrow = await q.chips();
	q.log("unknown chips 1440");
	await q.size(P5_WIDE); await wait(600); // (the runner's 600 ms: the fold pass at the new width)
	const wide = await q.chips();
	await q.fail(false);
	// Mixed kinds folded at once (a narrower window still: everything that may fold has folded): an alert (Watch), a warning
	// (reviews waiting) and active chips (the held lock, the open window).
	q.log("mixed +N 560");
	await q.size({ width: 560, height: 460, deviceScaleFactor: 2, mobile: false });
	await ev(`(window.__mock.misc.lock = { held: true, info: { holder: "broker-plan:p-c005demo vm_clean_reboot web-02" } }, true)`);
	await ev(`window.__mock.readShared().then(() => window.__mock.reviewsRead({})).then(() => true)`); await wait(800); // (the runner's 800 ms: the reads drawn and folded)
	const mixed = await q.chips();
	await ev(`(window.__mock.misc.lock = { held: false }, true)`);
	const whole = (c, text) => !!c && c.text === text && !c.off && !c.hidden && c.shown && c.inside && !c.cut && !c.clip;
	check("pre-005 P5-B: at 720 x 460 with every authority read failed, 'lock · unknown', 'window · unknown' and 'reviews · unknown' are on the header (never folded, inside it and every clipping ancestor, uncut), the agent chip too, and the page does not scroll sideways",
		whole(narrow?.lock, "lock · unknown") && whole(narrow?.window, "window · unknown") && whole(narrow?.reviews, "reviews · unknown") && !!narrow.agent && !narrow.agent.off && narrow.agent.shown && narrow.sw <= narrow.iw, JSON.stringify(narrow));
	const w720 = narrow?.more ? p5moreWant(narrow.off) : null;
	check("pre-005 P5-B: at 720 x 460 the +N button's text and spoken name count what it hides by kind (here an alert among plain status)",
		!!narrow?.more && narrow.more.text === w720.text && narrow.more.label === w720.label, JSON.stringify({ more: narrow?.more, off: narrow?.off, want: w720 }));
	// (and ruling FR-A3 still holds for the Watch problem: the wider unknown chips must not push it under +N at 1440; runtime.js's
	// back pass brings it back once the agent chip's state word alone has made the room)
	check("pre-005 5a, P5-E: at 1440 x 920 the failed chips show their whole text ('lock · unknown' uncut, 'window · unknown', 'reviews · unknown'), none folded, and the Watch problem stays on show (FR-A3)",
		whole(wide?.lock, "lock · unknown") && whole(wide?.window, "window · unknown") && whole(wide?.reviews, "reviews · unknown") && !wide.off.some((o) => o.id === "watch-tag"), JSON.stringify(wide));
	const wm = mixed?.more ? p5moreWant(mixed.off) : null, kinds = new Set((mixed?.off ?? []).map((o) => o.kind).filter((k) => k !== "plain"));
	check("pre-005 P5-B: with an alert, a warning and active chips folded at once, +N names each kind with its count (never only the worst), in its text and spoken name",
		kinds.size >= 2 && !!mixed.more && mixed.more.text === wm.text && mixed.more.label === wm.label, JSON.stringify({ more: mixed?.more, off: mixed?.off, want: wm }));
});

test("pre-005 P5-F: a chip whose source has not answered says '<name> · …' (window included), whatever order the reads run in; never folded", mockChecks(
	"pre-005 P5-F: while the approvals read hangs (windows not read yet) the window chip says 'window · …' (title: not read yet; its detail says so, never 'no delegated window open'), at 1440 and at 720, not folded"), async ({ con, check }) => {
	const { ev, wait } = con, p = p3(con, null), q = p5(con, p);
	const res = {};
	for (const [name, size] of [["1440", P5_WIDE], ["720", P5_NARROW]]) {
		q.log(`reading ${name}`);
		await q.size(size);
		// (the approvals read is held 60 s from the page's start; the windows are read after it, or by the 30 s windows job)
		await con.go("#theme=atlas&tab=environment&dock=agent&apprdelay=60000");
		// (the runner's 3000 ms: the header drawn with both chips on their reading word, then the fold pass)
		await p.until(q.chips, (c) => c.window?.text === "window · …" && c.reviews?.text === "reviews · …", 4000); await wait(300);
		const c = await q.chips();
		await ev(`(document.querySelector("#chip-window")?.click(), true)`);
		const detail = await p.read(200, () => ev(`(() => { const d = document.querySelector("#window-detail"); return d && !d.hidden ? d.textContent : null; })()`), (d) => d !== null, 2000); // (the runner's 200 ms)
		await p.key("Escape"); await wait(150);
		res[name] = { window: c.window, reviews: c.reviews, detail };
		await ev(`(window.__mock.delayGet("/api/approvals", 0), true)`);
	}
	await ev(`window.__mock.reviewsRead({}).then(() => true)`);
	res.after = (await p.until(q.chips, (c) => c.window?.text === "window · 1")).window; // (the runner's 500 ms)
	const reading = (x) => !!x?.window && x.window.text === "window · …" && !x.window.hidden && !x.window.off && x.window.shown && !x.window.cut && !x.window.clip && /not been read yet/.test(x.window.title)
		&& x.reviews?.text === "reviews · …" && !x.reviews.off && x.reviews.shown && !x.reviews.clip && /not been read yet/.test(x.detail ?? "") && !/no delegated window open/.test(x.detail ?? "");
	check("pre-005 P5-F: while the approvals read hangs (windows not read yet) the window chip says 'window · …' (title: not read yet; its detail says so, never 'no delegated window open'), at 1440 and at 720, not folded",
		reading(res["1440"]) && reading(res["720"]) && res.after?.text === "window · 1", JSON.stringify(res));
});

// Pre-005 fix round 1 (the evidence recapture on 2e7d945, "Found while recapturing" item 1): at 720 CSS px the unknown chips were
// "on show and not folded" yet drawn past #status-tags' clipping edge (the lock not seen at all, the window cut). Each authority
// chip must lie inside every clipping ancestor, in the states the recapture shot: held then failed, free then failed, the first
// load with the lock and windows failing and the plans list held, and at 1440 the same failed state.
test("pre-005 fix round 1: every authority chip lies inside every clipping ancestor at 720 x 460 and 1440 x 920 (failed and first-load states)", mockChecks(
	R1("720 held then failed"), R1("720 free then failed"), R1("720 first load"), R1("1440 held then failed"), R1("1440 free then failed"), R1("1440 first load")), async ({ con, check }) => {
	test.setTimeout(150_000);
	const { ev, wait } = con, p = p3(con, null), q = p5(con, p);
	const res = {};
	const auth = async () => { const c = await q.chips(); return { lock: c.lock, window: c.window, reviews: c.reviews, more: c.more, off: c.off.map((o) => o.id), sw: c.sw, iw: c.iw }; };
	for (const [name, size] of [["720", P5_NARROW], ["1440", P5_WIDE]]) {
		q.log(`clip ${name}`);
		await q.size(size);
		for (const held of [true, false]) {
			await con.go("#theme=atlas&tab=environment&dock=agent&running=0"); await q.settled();
			await ev(`(window.__mock.misc.lock = ${held ? `{ held: true, info: { holder: "plan p-c005demo vm_clean_reboot web-02" } }` : `{ held: false }`}, true)`);
			await ev(`window.__mock.readShared().then(() => window.__mock.reviewsRead({})).then(() => true)`); await wait(600); // (the runner's 600 ms after the awaited reads)
			await q.fail(true);
			res[`${name} ${held ? "held" : "free"} then failed`] = await auth();
			await q.fail(false);
		}
		await con.go("#theme=atlas&tab=environment&dock=agent&running=0&lockfail=1&delegfail=1&apprdelay=60000"); await q.settled(true);
		res[`${name} first load`] = await auth();
		await ev(`(window.__mock.failGet("/api/view/lock", 0), window.__mock.failGet("/api/delegations", 0), window.__mock.delayGet("/api/approvals", 0), true)`);
		await ev(`(window.__mock.misc.lock = { held: false }, true)`);
	}
	for (const [k, v] of Object.entries(res)) {
		const bad = ["lock", "window", "reviews"].filter((id) => { const c = v[id]; return !c || c.hidden || c.off || !c.shown || c.cut || !!c.clip || !/· (unknown|…)$/.test(c.text); });
		check(R1(k), bad.length === 0 && v.sw <= v.iw && !v.off.some((id) => ["chip-lock", "chip-window", "reviews-btn"].includes(id)), JSON.stringify({ bad, ...v }));
	}
});

// Pre-005 fix round 2 (ruling P5-J: every width from 720 up is supported, not only the two tested): the three failure states swept
// across widths, at each one every authority chip inside every clipping ancestor, no sideways page overflow, and +N holding only
// chips P5-B lets fold (its count equal to the folded chips). (fix round 3: 901, 930 and 959 added, the edges of the narrow
// layout's breakpoint and of the first wrapped width)
test("pre-005 fix round 2: the failure states across widths 720-1440: no authority chip clipped, no sideways overflow, +N only foldable chips", mockChecks(
	"pre-005 fix round 2: at every swept width (720-1440) in the three failure states the lock, window and reviews chips are whole inside every clipping ancestor, the page does not scroll sideways, and +N holds only foldable chips"), async ({ con, check }) => {
	test.setTimeout(400_000); // (13 widths x 3 loads, one check over all of them)
	const { ev, wait } = con, p = p3(con, null), q = p5(con, p);
	const res = {};
	const auth = async () => { const c = await q.chips(); return { lock: c.lock, window: c.window, reviews: c.reviews, more: c.more, off: c.off.map((o) => o.id), sw: c.sw, iw: c.iw,
		hdr: await ev(`Math.round(document.querySelector("header.top").getBoundingClientRect().height)`) }; };
	for (const [w, hgt] of P5_SWEEP) {
		q.log(`sweep ${w}`);
		await q.size({ width: w, height: hgt, deviceScaleFactor: w === 720 ? 2 : 1, mobile: false });
		for (const held of [true, false]) {
			await con.go("#theme=atlas&tab=environment&dock=agent&running=0"); await q.settled();
			await ev(`(window.__mock.misc.lock = ${held ? `{ held: true, info: { holder: "plan p-c005demo vm_clean_reboot web-02" } }` : `{ held: false }`}, true)`);
			await ev(`window.__mock.readShared().then(() => window.__mock.reviewsRead({})).then(() => true)`); await wait(500); // (the runner's 500 ms after the awaited reads)
			await q.fail(true);
			res[`${w} ${held ? "held" : "free"} then failed`] = await auth();
			await q.fail(false);
		}
		await con.go("#theme=atlas&tab=environment&dock=agent&running=0&lockfail=1&delegfail=1&apprdelay=60000"); await q.settled(true);
		res[`${w} first load`] = await auth();
		await ev(`(window.__mock.failGet("/api/view/lock", 0), window.__mock.failGet("/api/delegations", 0), window.__mock.delayGet("/api/approvals", 0), window.__mock.misc.lock = { held: false }, true)`);
	}
	const AUTH = ["chip-lock", "chip-window", "reviews-btn"];
	const bad = Object.entries(res).filter(([, v]) => {
		const chip = ["lock", "window", "reviews"].some((id) => { const c = v[id]; return !c || c.hidden || c.off || !c.shown || c.cut || !!c.clip || !/· (unknown|…)$/.test(c.text); });
		const more = v.off.length ? !!v.more && v.more.text.startsWith(`+${v.off.length}`) : v.more === null;
		return chip || v.sw > v.iw || v.off.some((id) => AUTH.includes(id)) || !more;
	});
	q.log(`sweep: ${Object.entries(res).map(([k, v]) => `${k}: hdr ${v.hdr}, +N ${v.more?.text ?? "none"}, clip ${["lock", "window", "reviews"].map((id) => v[id]?.clip ? id : "").filter(Boolean).join("/") || "none"}`).join(" | ")}`);
	check("pre-005 fix round 2: at every swept width (720-1440) in the three failure states the lock, window and reviews chips are whole inside every clipping ancestor, the page does not scroll sideways, and +N holds only foldable chips",
		Object.keys(res).length === P5_SWEEP.length * 3 && bad.length === 0, JSON.stringify(bad.slice(0, 4).map(([k, v]) => ({ k, lock: v.lock?.clip, window: v.window?.clip, reviews: v.reviews?.clip, off: v.off, more: v.more?.text, sw: v.sw, iw: v.iw }))) + ` · ${bad.length} of ${Object.keys(res).length} bad: ${bad.map(([k]) => k).join(", ")}`);
});

// Pre-005 fix round 3 (ruling P5-J in every state, good reads included; the recapture on af37af3 found the page 1075 px wide in a
// 960 px window with good reads, ⌘K, theme and account past the edge): the good-read states across the same widths.
test("pre-005 fix round 3: the good-read states across widths 720-1440: no sideways overflow, every header control inside the window and its clipping ancestors, the authority chips whole", mockChecks(
	"pre-005 fix round 3: at every swept width (720-1440, with 901, 930, 959) in the three good-read states the page does not scroll sideways, +N, ⌘K, theme and account lie inside the window and every clipping ancestor, and the authority chips on show are whole"), async ({ con, check }) => {
	test.setTimeout(400_000); // (13 widths x 3 loads, one check over all of them)
	const { ev, wait } = con, p = p3(con, null), q = p5(con, p);
	const res = {};
	for (const [w, hgt] of P5_SWEEP) {
		q.log(`good sweep ${w}`);
		await q.size({ width: w, height: hgt, deviceScaleFactor: w === 720 ? 2 : 1, mobile: false });
		for (const held of [true, false]) {
			await con.go("#theme=atlas&tab=environment&dock=agent&running=0"); await q.settled();
			await ev(`(window.__mock.misc.lock = ${held ? `{ held: true, info: { holder: "plan p-c005demo vm_clean_reboot web-02" } }` : `{ held: false }`}, true)`);
			await ev(`window.__mock.readShared().then(() => window.__mock.reviewsRead({})).then(() => true)`); await wait(600); // (the runner's 600 ms after the awaited reads)
			res[`${w} ${held ? "held" : "free"} good`] = { ...(await q.chips()), ctrls: await q.ctrls() };
		}
		// all good after a first load whose reads were held or failed (the chips then go from unknown and reading to their answers)
		await con.go("#theme=atlas&tab=environment&dock=agent&running=0&lockfail=1&delegfail=1&apprdelay=60000"); await q.settled(true);
		await ev(`(window.__mock.failGet("/api/view/lock", 0), window.__mock.failGet("/api/delegations", 0), window.__mock.delayGet("/api/approvals", 0), window.__mock.misc.lock = { held: false }, true)`);
		await ev(`window.__mock.readShared().then(() => window.__mock.reviewsRead({})).then(() => true)`); await wait(600);
		res[`${w} good after first load`] = { ...(await q.chips()), ctrls: await q.ctrls() };
	}
	const bad = Object.entries(res).filter(([, v]) => v.sw > v.iw
		|| ["palette-btn", "theme", "account-btn"].some((id) => !v.ctrls[id] || !v.ctrls[id].inWin || v.ctrls[id].clip)
		|| (v.ctrls["chip-more"] && (!v.ctrls["chip-more"].inWin || v.ctrls["chip-more"].clip))
		// (a held lock's long holder is cut by its ellipsis on purpose, ruling T4-a: "whole" here is never clipped by an ancestor, and
		// uncut only for the unknown and reading words)
		|| ["lock", "window", "reviews"].some((id) => { const c = v[id]; return !!c && !c.hidden && !c.off && c.shown && (!!c.clip || (c.cut && /· (unknown|…)$/.test(c.text))); }));
	q.log(`good sweep: ${Object.entries(res).map(([k, v]) => `${k}: sw ${v.sw}/${v.iw}`).join(" | ")}`);
	check("pre-005 fix round 3: at every swept width (720-1440, with 901, 930, 959) in the three good-read states the page does not scroll sideways, +N, ⌘K, theme and account lie inside the window and every clipping ancestor, and the authority chips on show are whole",
		Object.keys(res).length === P5_SWEEP.length * 3 && bad.length === 0, JSON.stringify(bad.slice(0, 3).map(([k, v]) => ({ k, sw: v.sw, iw: v.iw, ctrls: v.ctrls, clip: ["lock", "window", "reviews"].map((id) => v[id]?.clip ?? null) }))) + ` · ${bad.length} of ${Object.keys(res).length} bad: ${bad.map(([k]) => k).join(", ")}`);
});

test("pre-005 P5-C: 'Restore to draft' (Send again until Task 24) is off while the field holds text (like Edit, with the reason); with an empty field it puts the kept message back", mockChecks(
	"pre-005 P5-C: with a draft in the field, Restore to draft is off (aria-disabled, like Edit) and its description says why ('… while the draft holds text …', Task 24's one reason)",
	"pre-005 P5-C: Enter and a click on the disabled Restore to draft change nothing: the field keeps only the draft, the message stays kept, nothing is sent",
	"pre-005 P5-C: with an empty field Restore to draft is on, described 'Put the kept message back into the field; press Send to send it as a new request', and puts the kept text back (nothing sent)"), async ({ con, context, check }) => {
	const { ev, wait } = con, h = uiHelpers(con, { context }), p = p3(con, h), q = p5(con, p);
	q.log("send again");
	await h.t11page();
	const again = () => ev(`(() => { const b = document.querySelector("#send-again"), ids = (b?.getAttribute("aria-describedby") ?? "").split(/\\s+/).filter(Boolean);
		return { shown: !!b && b.getClientRects().length > 0, off: b?.getAttribute("aria-disabled") === "true" || b?.disabled === true, desc: ids.map((i) => document.getElementById(i)?.textContent ?? "").join(" ").trim(), title: b?.title ?? "" }; })()`);
	await ev(`window.__mock.sendMode("queued")`); await h.t11type("p5c the kept words"); await h.t11submit();
	await p.until(h.t11, (x) => x.send === "queued"); // (the runner's 900 ms)
	await ev(`window.__mock.sendMode("ok")`);
	await ev(`window.__mock.withdrawQueued("ops")`); await ev(`(document.querySelector("#send-check").click(), true)`);
	await p.until(h.t11, (x) => x.send === "withdrawn"); // (the runner's 1000 ms)
	await h.t11type("p5c a new draft");
	await p.until(again, (a) => a.off && /draft holds text/.test(a.desc)); // (the runner's 400 ms)
	const n0 = await ev(`window.__mock.sendLog.length`);
	const a0 = await again();
	// MEASURES "change nothing": the Enter and the click each get the runner's 400 ms before the state is read once
	await ev(`(document.querySelector("#send-again").focus(), true)`); await p.key("Enter"); await wait(400);
	await ev(`(document.querySelector("#send-again").click(), true)`); await wait(400);
	const a1 = { ...(await h.t11()), n: await ev(`window.__mock.sendLog.length`) };
	check("pre-005 P5-C: with a draft in the field, Restore to draft is off (aria-disabled, like Edit) and its description says why ('… while the draft holds text …', Task 24's one reason)",
		a0.shown && a0.off && /draft holds text/.test(a0.desc), JSON.stringify(a0));
	check("pre-005 P5-C: Enter and a click on the disabled Restore to draft change nothing: the field keeps only the draft, the message stays kept, nothing is sent",
		a1.value === "p5c a new draft" && a1.sent === "p5c the kept words" && a1.n === n0, JSON.stringify({ a1, n0 }));
	await ev(`(() => { const p = document.querySelector("#prompt"); p.value = ""; p.dispatchEvent(new Event("input")); return true; })()`);
	const e0 = await p.read(400, again, (a) => !a.off); // (the runner's 400 ms)
	await ev(`(document.querySelector("#send-again").focus(), true)`); await p.key("Enter");
	await p.until(h.t11, (x) => x.value === "p5c the kept words"); await wait(200); // (the runner's 400 ms; then "nothing sent" read)
	const e1 = { ...(await h.t11()), n: await ev(`window.__mock.sendLog.length`) };
	check("pre-005 P5-C: with an empty field Restore to draft is on, described 'Put the kept message back into the field; press Send to send it as a new request', and puts the kept text back (nothing sent)",
		e0.shown && !e0.off && e0.desc === "Put the kept message back into the field; press Send to send it as a new request" && e1.value === "p5c the kept words" && e1.sent === null && e1.n === n0, JSON.stringify({ e0, e1 }));
	await con.clearComposer();
});

test("pre-005 P5-D: past the cap the omission line names the guests left out on screen, the full list by keyboard", mockChecks(
	"pre-005 P5-D: 21 ticked guests: the line reads 'Not included: <the 21st guest>' on screen, reachable by Tab, its description naming it",
	"pre-005 P5-D: 25 ticked guests: the first 3 names then 'and 2 more' on screen; the description names all 5"), async ({ con, context, check }) => {
	const { ev, wait } = con, h = uiHelpers(con, { context }), p = p3(con, h), q = p5(con, p);
	await con.go("#theme=atlas&tab=fleet&dock=agent&conv=ops");
	const omit = () => ev(`(() => { const e = document.querySelector("#composer-ctx .ctx-more"); if (!e) return null; const ids = (e.getAttribute("aria-describedby") ?? "").split(/\\s+/).filter(Boolean);
		return { text: e.textContent, tab: e.tabIndex, shown: e.getClientRects().length > 0, desc: ids.map((i) => document.getElementById(i)?.textContent ?? "").join(" ") }; })()`);
	const res = {};
	for (const n of [21, 25]) {
		q.log(`omission ${n}`);
		await con.clearComposer(); await h.t20untickAll(); await wait(200); // (the runner's settle: cleared, unticked)
		const rows = (await h.t16rows()).slice(0, n);
		for (const r of rows) await h.t20tick(r.uuid);
		await wait(200); await ev(`${h.t20ask}.click(), true`); // (the runner's 200 ms after the ticks)
		await p.until(h.t20chips, (c) => c.length === 20); await p.until(omit, (o) => !!o); // (the runner's 400 ms)
		const left = rows.slice(20).map((r) => r.name);
		// A real Tab from the last chip's × reaches the line (no hover).
		await ev(`([...document.querySelectorAll("#composer-ctx .ctx-x")].at(-1)?.focus(), true)`); await p.key("Tab");
		res[n] = { left, o: await omit(), focus: await ev(`document.activeElement?.classList?.contains("ctx-more") ?? false`) };
	}
	await con.clearComposer(); await h.t20untickAll();
	const r21 = res[21], r25 = res[25];
	check("pre-005 P5-D: 21 ticked guests: the line reads 'Not included: <the 21st guest>' on screen, reachable by Tab, its description naming it",
		!!r21.o && r21.o.text === `Not included: ${r21.left[0]}` && r21.o.shown && r21.o.tab === 0 && r21.focus === true && r21.o.desc.includes(r21.left[0]), JSON.stringify(r21));
	check("pre-005 P5-D: 25 ticked guests: the first 3 names then 'and 2 more' on screen; the description names all 5",
		!!r25.o && r25.o.text === `Not included: ${r25.left.slice(0, 3).join(", ")} and 2 more` && r25.focus === true && r25.left.every((x) => r25.o.desc.includes(x)), JSON.stringify(r25));
});

test("pre-005 5d, 5e: a failed Check leads with the outcome; Send disabled by a removed chip is described", mockChecks(
	"pre-005 5d: a failed Check: the line leads with 'Delivery unknown · check status' (its start drawn), the raw error follows and is in Check's description",
	"pre-005 5e: Send disabled by a removed chip carries an accessible description saying why"), async ({ con, context, check }) => {
	const { ev, wait } = con, h = uiHelpers(con, { context }), p = p3(con, h), q = p5(con, p);
	q.log("check failed");
	await h.t11page();
	await ev(`window.__mock.sendMode("network")`); await h.t11type("p5d unknown then a failed check"); await h.t11submit();
	await p.until(h.t11, (x) => x.send === "unknown" && x.check); // (the runner's 900 ms)
	await ev(`window.__mock.sendMode("ok")`);
	await ev(`window.__mock.failGet("/api/conversations/ops/requests", 502)`);
	await ev(`(document.querySelector("#send-check").focus(), true)`); await p.key("Enter");
	const f = await p.read(1000, () => ev(T22_LEAD(16)), (x) => /Check failed: /.test(x.text ?? "")); // (the runner's 1000 ms)
	await ev(`window.__mock.failGet("/api/conversations/ops/requests", 0)`);
	check("pre-005 5d: a failed Check: the line leads with 'Delivery unknown · check status' (its start drawn), the raw error follows and is in Check's description",
		/^Delivery unknown · check status · Check failed: /.test(f.text ?? "") && /failing on purpose/.test(f.text ?? "") && f.leadShown && f.describes === "send-line" && f.focus === "send-check", JSON.stringify(f));
	await ev(`(document.querySelector("#send-retry").click(), true)`);
	await p.until(h.t11, (x) => x.send === "accepted"); await con.clearComposer(); // (the runner's 1500 ms)
	q.log("removed chip");
	await con.go("#theme=atlas&tab=fleet&dock=agent&conv=ops&dup=web-01");
	await con.clearComposer(); await wait(200);
	const [, u1] = (await h.t16rows()).filter((r) => r.name === "web-01").map((r) => r.uuid);
	await h.t20tick(u1); await wait(200); await ev(`${h.t20ask}.click(), true`);
	await p.until(h.t20chips, (c) => c.length === 1); // (the runner's 300 ms)
	await ev(`(() => { const p = document.querySelector("#prompt"); p.value = "is it patched?"; p.dispatchEvent(new Event("input")); return true; })()`); await wait(400); // (the runner's settle: the draft saved)
	const u2 = await ev(`window.__mock.replaceVm(${JSON.stringify(u1)})`);
	await h.t16wake(async () => (await h.t16rows()).some((r) => r.uuid === u2));
	const SEND = `(() => { const b = document.querySelector("#send"), ids = (b.getAttribute("aria-describedby") ?? "").split(/\\s+/).filter(Boolean); return { disabled: b.disabled, desc: ids.map((i) => document.getElementById(i)?.textContent ?? "").join(" ").trim() }; })()`;
	const s = await p.read(500, () => ev(SEND), (x) => x.disabled === true && /remove the chip marked removed/.test(x.desc)); // (the runner's 500 ms)
	check("pre-005 5e: Send disabled by a removed chip carries an accessible description saying why", s.disabled === true && /remove the chip marked removed/.test(s.desc), JSON.stringify(s));
	await con.clearComposer(); await h.t20untickAll();
});
