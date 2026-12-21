// p4-served.spec.mjs: scene3d-test.mjs part 2, lines 1120-1173: the REAL modules under the production CSP (web-dev/serve-dev.mjs, the
// `served` fixture: one server per worker on a free loopback port, in place of the runner's fixed port). three.js is NOT requested on
// Fleet (or the other views), nor on Environment while its scene band is collapsed; showing the band loads it from the versioned
// /vendor/r185a/ and draws with no exception, console error or CSP report. Atlas phase 3 Task 1: no add-on is asked for on another view,
// with the band collapsed or by drawing; loadAddons(THREE_DIR) loads the nine add-on files under the CSP and they share the scene's THREE.
//
// ONE test, as the old part 2 was one chain: the add-on requests seen on the earlier loads accumulate (addonsSeen) into a later check,
// and the last two checks judge the whole part's problems. Requests come from the collector's request log (con.netLog: every request
// of the page, as the runner's Network.requestWillBeSent), emptied where the runner emptied its list. The waits before the "not
// requested" checks MEASURE (a request that would come must have had the time to); the positive checks after V poll.
import { test, checks } from "../../lib/s3.mjs";
import { PROBE, p4s3 } from "./p4-helpers.mjs";

test("served under the production CSP: three.js and the add-ons only when the scene is shown; no CSP report", checks(
	"served: three.js is not requested on Fleet (or Network, Host, Backups, Watch)",
	"served: three.js is not requested on Environment while the scene band is collapsed",
	"served: opening the scene on Environment loads three.js from the versioned /vendor/r185a/ (Atlas P3 Task 1)",
	"served: the scene draws",
	"served (P3 Task 1): no add-on is requested on another view or with the band collapsed (nor by drawing today's scene)",
	"served (P3 Task 1): add-ons load under the production CSP with no CSP report (loadAddons(THREE_DIR): the 9 files from /vendor/r185a/addons/, nothing else)",
	"served (P3 Task 1): one THREE instance: addons.RoomEnvironment builds a scene that PMREMGenerator.fromScene accepts (composer and bloom pass too)",
	"served under the production CSP: no exceptions, console errors or CSP reports",
	"the CSP check is live (a planted inline style is reported)"), async ({ s3, con, served, problems, check, checkPoll }) => {
	test.setTimeout(90_000);
	const p = p4s3(s3), { ev, wait, page } = s3, key = p.key;
	const urls = () => con.netLog.map((r) => r.url);
	// (Atlas phase 3 Task 1: any versioned folder, r185a included, so the "not requested" checks cannot go vacuous when THREE_DIR moves;
	// the add-ons have their own filter.)
	const three = () => urls().filter((u) => /\/vendor\/r\d+[a-z]?\/three\./.test(u));
	const addonReqs = () => urls().filter((u) => /\/vendor\/r\d+[a-z]?\/addons\//.test(u));
	const addonsSeen = [];
	// (Atlas phase 3 Task 8: the console's own loads run at ?quality=low, as every headless run does, so "nor by drawing today's scene"
	// stays what it was; p3t8-quality.spec.mjs pins the same guarantee at High, where drawing does load the add-ons)
	const goSettle = async (path, ms) => { await page.goto(path === "/" ? `${served.url(path)}?quality=low` : served.url(path)); await wait(ms); };
	// The stored view is set on a page of the same origin that is not the console (login.html), so no console load has asked for three.js
	// before the checks (Environment, the default view, would).
	await goSettle("/login.html", 1500);
	await ev(`(localStorage.setItem("vmh-tab", "fleet"), localStorage.removeItem("vmh-env-band"), true)`);
	con.netLog.length = 0; await goSettle("/", 3000); // (measures: the console's whole start, in which no three.js request may come)
	for (const k of ["n", "h", "b", "w", "f"]) { await key(k); await wait(500); }
	check("served: three.js is not requested on Fleet (or Network, Host, Backups, Watch)", three().length === 0, three().join(","));
	addonsSeen.push(...addonReqs());
	// A collapsed scene band: Environment shows the fleet and never asks for three.js until V brings the band back.
	await goSettle("/login.html", 1500);
	await ev(`(localStorage.setItem("vmh-tab", "environment"), localStorage.setItem("vmh-env-band", JSON.stringify("collapsed")), true)`);
	con.netLog.length = 0; await goSettle("/", 3500); // (measures, as above)
	check("served: three.js is not requested on Environment while the scene band is collapsed", three().length === 0 && (await ev(`document.body.dataset.tab + "/" + document.body.dataset.band`)) === "environment/collapsed" && (await ev(`document.querySelectorAll("#fleet-body tr.vrow").length`)) === 29,
		`${three().join(",")} · ${await ev(`document.body.dataset.tab + "/" + document.body.dataset.band`)}`);
	addonsSeen.push(...addonReqs());
	await key("v"); const vAt = Date.now();
	await checkPoll("served: opening the scene on Environment loads three.js from the versioned /vendor/r185a/ (Atlas P3 Task 1)", () => urls().some((u) => /\/vendor\/r185a\/three\.module\.min\.js$/.test(u)) && urls().some((u) => /\/vendor\/r185a\/three\.core\.min\.js$/.test(u)), true, { timeout: 10_000, detail: () => three().join(",") });
	await checkPoll("served: the scene draws", () => ev(`!!document.querySelector("#s3-stage canvas") && document.querySelector("#s3-msg").hidden && document.querySelectorAll(".s3-lbl.vm").length === 29`), true, { timeout: 10_000 });
	// Atlas phase 3 Task 1: nothing asks for an add-on on another view, with the band collapsed, or (until a later task draws with them)
	// by drawing the scene; then the page's own loadAddons(THREE_DIR) loads them under the production CSP with no report, and they share
	// the scene's THREE (RoomEnvironment through PMREMGenerator.fromScene).
	// (measures: "nor by drawing" is a negative, so the runner's full 4 s after V pass before the requests are read, however soon the
	// scene drew: an add-on request the drawing would make must have had the time to)
	await wait(Math.max(0, 4000 - (Date.now() - vAt)));
	check("served (P3 Task 1): no add-on is requested on another view or with the band collapsed (nor by drawing today's scene)", addonsSeen.length === 0 && addonReqs().length === 0, [...addonsSeen, ...addonReqs()].join(","));
	{
		const before = problems.length;
		let got = null;
		try {
			got = JSON.parse(await ev(`(async () => { const s = await import("/scene3d.js"), m = await import("/scene3d-addons.js"); const A = await m.loadAddons(s.THREE_DIR);
				const T = await import("/" + s.THREE_DIR + "/three.module.min.js");
				return JSON.stringify({ dir: s.THREE_DIR, keys: Object.keys(A).sort().join(","), ...${PROBE}(T, A) }); })()`));
		} catch (e) { got = { error: String(e.message).slice(0, 300) }; }
		await wait(600); // (measures: a CSP report for the add-ons' loads would have come)
		const fresh = problems.slice(before);
		const want = ["environments/RoomEnvironment", "postprocessing/EffectComposer", "postprocessing/RenderPass", "postprocessing/UnrealBloomPass", "postprocessing/ShaderPass", "postprocessing/Pass", "postprocessing/MaskPass", "shaders/CopyShader", "shaders/LuminosityHighPassShader"];
		check("served (P3 Task 1): add-ons load under the production CSP with no CSP report (loadAddons(THREE_DIR): the 9 files from /vendor/r185a/addons/, nothing else)",
			got && !got.error && got.dir === "vendor/r185a" && got.keys === "EffectComposer,RenderPass,RoomEnvironment,UnrealBloomPass" && fresh.length === 0
			&& want.every((f) => addonReqs().some((u) => u.endsWith(`/vendor/r185a/addons/${f}.js`))) && addonReqs().every((u) => want.some((f) => u.endsWith(`/vendor/r185a/addons/${f}.js`))),
			`${JSON.stringify(got)} · ${addonReqs().map((u) => u.replace(/^.*\/addons\//, "")).join(",")} · ${fresh.join(" | ")}`);
		check("served (P3 Task 1): one THREE instance: addons.RoomEnvironment builds a scene that PMREMGenerator.fromScene accepts (composer and bloom pass too)",
			!!got && !got.error && ["scene", "texture", "target", "composer", "passes"].every((k) => got[k] === true), JSON.stringify(got));
	}
	await s3.shot("served-csp");
	check("served under the production CSP: no exceptions, console errors or CSP reports", problems.length === 0, problems.join(" | "));
	problems.expected(); // (the planted violation below is on purpose)
	await ev(`(document.body.setAttribute("style", "outline: 1px solid red"), true)`); await wait(400);
	check("the CSP check is live (a planted inline style is reported)", problems.some((x) => /Content Security Policy|style-src/i.test(x)));
});
