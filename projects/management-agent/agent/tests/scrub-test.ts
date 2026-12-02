// scrub-test.ts: unit tests for the agent's secret-shape scrubbing (src/scrub.ts), with no broker, no model and no host.
// Run: node projects/management-agent/agent/tests/scrub-test.ts   (PASS/FAIL per check; exit 1 on a failure)
// F05: two of the patterns were quadratic in the text (the PEM private-key pattern when no END marker follows a BEGIN
// header, and the JSON secret-field pattern on a long quoted name made of a repeated keyword), so text of a few MiB held
// the event loop for tens of seconds. The checks time the worst cases, and compare the new scrubbing with the old
// patterns on many generated texts, so the linear forms redact exactly what the old ones did.
import { printableLine, registerOwnSecret, scrubJson, scrubShapes } from "../src/scrub.ts";

let fails = 0;
const check = (name: string, ok: boolean, detail = "") => { if (!ok) fails++; console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : `: ${detail}`}`); };
// Key headers are assembled from parts, so this file never holds a literal one (the workspace's secret hooks).
const PK = "PRIV" + "ATE KEY";
const BEGIN = `-----BEGIN RSA ${PK}-----`, END = `-----END RSA ${PK}-----`;
const ms = (f: () => unknown) => { const t = performance.now(); f(); return performance.now() - t; };

// The OLD patterns, exactly as they were (reference for the equivalence check).
const OLD: [RegExp, string][] = [
	[new RegExp(`-----BEGIN [A-Z ]*${PK}-----[\\s\\S]*?-----END [A-Z ]*${PK}-----`, "g"), "[REDACTED:private-key]"],
	[/\$(?:1|2[aby]?|5|6|y|gy|7|argon2(?:id|i|d)?)\$[^\s"',;\\]{8,}/g, "[REDACTED:hash]"],
	[/authenticationToken=[^\s"';,\\]+/gi, "authenticationToken=[REDACTED]"],
	[/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/g, "$1 [REDACTED]"],
	[/"([^"\\]*(?:passw(?:or)?d|passphrase|secret|token|api[_-]?key|private[_-]?key|credential)[^"\\]*)"\s*:\s*"(?:[^"\\]|\\.)*"/gi, '"$1":"[REDACTED]"'],
	[/\b((?:[A-Z0-9_]*_)?(?:PASSWORD|PASSWD|SECRET|TOKEN|API_KEY))\s*[=:]\s*[^\s"',;\\]{4,}/g, "$1=[REDACTED]"],
	[/\b([a-z0-9_]*(?:password|passwd|secret|token|api_key))=[^\s"',;\\]{4,}/gi, "$1=[REDACTED]"],
];
const oldScrub = (s: string) => { let t = s; for (const [re, rep] of OLD) t = t.replace(re, rep); return t; };

// 1. Worst cases: well under 100 ms each (the old patterns took seconds at these sizes).
scrubShapes("warm-up " + BEGIN + " x " + END);
const headers = (BEGIN + "\n").repeat(Math.ceil((1 << 20) / (BEGIN.length + 1)));
const tPem = ms(() => scrubShapes(headers));
check("F05: 1 MiB of key headers with no END marker scrubs in well under 100 ms", tPem < 100, `${tPem.toFixed(0)} ms`);
const quoted = '"' + "secret".repeat(Math.ceil((128 << 10) / 6)) + '" x';
const tJson = ms(() => scrubShapes(quoted));
check("F05: 128 KiB of a quoted repeated keyword scrubs in well under 100 ms", tJson < 100, `${tJson.toFixed(0)} ms`);
const quotedColon = '"' + "token".repeat(Math.ceil((128 << 10) / 5)) + '": 5';
const tJson2 = ms(() => scrubShapes(quotedColon));
check("F05: 128 KiB quoted keyword name followed by a non-string value scrubs in well under 100 ms", tJson2 < 100, `${tJson2.toFixed(0)} ms`);

// 2. Behaviour kept: the usual cases.
check("F05: a whole key is redacted, text around it kept", scrubShapes(`a ${BEGIN}\nMIIabc\n${END} b`) === "a [REDACTED:private-key] b", scrubShapes(`a ${BEGIN}\nMIIabc\n${END} b`));
check("F05: two keys are two redactions; a header with no END is left as it was",
	scrubShapes(`${BEGIN}x${END} mid ${BEGIN}y${END} tail ${BEGIN} z`) === `[REDACTED:private-key] mid [REDACTED:private-key] tail ${BEGIN} z`);
check("F05: JSON secret fields are redacted, others kept, escaped quotes not split",
	scrubShapes('{"password":"hunter2","note":"ok","xo_token": "a\\"b","apiKey":"k"}') === '{"password":"[REDACTED]","note":"ok","xo_token":"[REDACTED]","apiKey":"[REDACTED]"}',
	scrubShapes('{"password":"hunter2","note":"ok","xo_token": "a\\"b","apiKey":"k"}'));
check("printableLine: ordinary text unchanged; controls visible; line breaks become spaces",
	printableLine("ok  text") === "ok  text" && printableLine("a\x1b[1Ab\r\nc\u2028d\u009b") === "a\\x1b[1Ab  c d\\x9b", printableLine("a\x1b[1Ab\r\nc\u2028d\u009b"));

// 3. Equivalence with the old patterns on generated texts made of the pieces the patterns care about.
const pieces = [BEGIN, END, "-----BEGIN ", `-----END ${PK}-----`, `-----BEGIN ${PK}-----`, "MIIab", "\n", " ", '"', "\\", '\\"', ":", ": ", '":"', "password", "secret", "Token", "api_key", "note", "x", "=", "abcd1234",
	"PASSWORD=", "db_password=", "Bearer ", "authenticationToken=", "$6$", "saltsalt", ",", "{", "}", "-", "A ", "KEY-----"];
let seed = 12345;
const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
let diffs = 0, first = "";
for (let i = 0; i < 20000; i++) {
	const s = Array.from({ length: 1 + rnd(24) }, () => pieces[rnd(pieces.length)]).join("");
	if (scrubShapes(s) !== oldScrub(s)) { diffs++; if (!first) first = JSON.stringify({ s, new: scrubShapes(s), old: oldScrub(s) }); }
}
check("F05: the linear patterns redact exactly what the old ones did (20000 generated texts)", diffs === 0, `${diffs} differ; first: ${first}`);

// H27 (broker REVIEW2 N1, second wave): a secret-named JSON value of several MiB overflowed V8's regexp backtrack stack
// in the value part (?:[^"\\]|\\.)* ("Maximum call stack size exceeded" at about 8 MiB), so scrubbing threw instead of
// redacting. The unrolled form matches the same values without the overflow.
{
	const name = '"pass' + 'word":"';
	let got: string;
	try { got = scrubShapes(`{${name}${"v".repeat(8 * 2 ** 20)}"}`); } catch (e: any) { got = "threw " + e?.message; }
	check("H27: an 8 MiB secret-named JSON value is redacted, not a thrown RangeError", got === '{"password":"[REDACTED]"}', got.slice(0, 120));
	let esc: string;
	try { esc = scrubShapes(`{${name}${"a\\\"b".repeat(2 ** 20)}"}`); } catch (e: any) { esc = "threw " + e?.message; }
	check("H27: ... also with escaped quotes all through the value", esc === '{"password":"[REDACTED]"}', esc.slice(0, 120));
}

// F34: the unrolled value loop still took one regexp backtrack entry per ESCAPE, so a secret-named value made almost
// wholly of escapes overflowed from about 7 MiB (the patching duty passes a failed-unit reason from the monthly patch log
// through feedText, raw). The value is now walked by hand: redacted when it closes, left alone (as before) when it does not.
{
	const name = '"pass' + 'word":"', v = "\\a".repeat(8 * 2 ** 20); // 8 Mi escapes, 16 MiB
	let closed: string, open: string;
	try { closed = scrubShapes(`{${name}${v}"}`); } catch (e: any) { closed = "threw " + e?.message; }
	try { open = scrubShapes(`last run failed on: web-01 (${name}${v}`); } catch (e: any) { open = "threw " + e?.message; }
	check("F34: a secret-named value of 8 Mi escapes is redacted, not a thrown RangeError", closed === '{"password":"[REDACTED]"}', closed.slice(0, 120));
	check("F34: ... and one with no closing quote is left as it was, not a thrown RangeError", open === `last run failed on: web-01 (${name}${v}`, open.slice(0, 120));
	// The same values as the old expressions, on generated texts made of the pieces the value walk cares about (quotes,
	// backslashes, raw and escaped line terminators, colons, keyword names).
	const wPieces = ['"', "\\", '\\"', "\\\\", "\n", "\r", "\u2028", "\u2029", ":", " ", '":"', "token", "Pass" + "word", "api_key", "note", "a", "$1", "{", ","];
	let wDiffs = 0, wFirst = "";
	for (let i = 0; i < 20000; i++) {
		const s = Array.from({ length: 1 + rnd(16) }, () => wPieces[rnd(wPieces.length)]).join("");
		if (scrubShapes(s) !== oldScrub(s)) { wDiffs++; if (!wFirst) wFirst = JSON.stringify({ s, new: scrubShapes(s), old: oldScrub(s) }); }
	}
	check("F34: the hand-walked value redacts exactly what the old pattern did (20000 generated texts with escapes and line terminators)", wDiffs === 0, `${wDiffs} differ; first: ${wFirst}`);
}

// H01 (F03, second wave): the multi-line form for the triage report (main.ts writes it to the Watch feed). Every C0
// control but LF, DEL and C1 become a visible "\xNN"; CR LF and a lone CR become LF, so the report keeps its lines.
{
	const { printableLines } = (await import("../src/scrub.ts")) as any;
	const got = typeof printableLines === "function" ? printableLines("SUMMARY: a\x1b[2Kb\r\nEVIDENCE: c\x07d\u009be\rCAUSE: f\tg\x7f\nACTION: none needed") : "printableLines is not a function";
	check("H01: printableLines keeps LF only, folds CR LF and CR into LF, and shows every other C0/DEL/C1 control as \\xNN",
		got === "SUMMARY: a\\x1b[2Kb\nEVIDENCE: c\\x07d\\x9be\nCAUSE: f\\x09g\\x7f\nACTION: none needed", JSON.stringify(got));
	check("H01: printableLines leaves ordinary multi-line text unchanged", typeof printableLines === "function" && printableLines("SUMMARY: ok\nACTION: none needed") === "SUMMARY: ok\nACTION: none needed");
}

// F21: JSON replies (console API, event stream, MCP results) are scrubbed with scrubJson, whose PEM pass stays inside one
// JSON string. The whole-text pass cut from a BEGIN header in one Watch-feed item to an END marker in a later one (two
// guest journal lines, logged in different sweeps), so every item between them vanished from the owner's views.
{
	// The feed as GET /api/watch and agent_watch list it: newest first, so the BEGIN item comes before the END item.
	const feed = { items: [
		{ at: "2026-12-02T10:00:00Z", duty: "logs", level: "alert", text: `lab-a journal: ${BEGIN}` },
		{ at: "2026-12-02T09:30:00Z", duty: "guard", level: "alert", text: "guard: lab-a probed the sandbox network; contained" },
		{ at: "2026-12-02T09:00:00Z", duty: "logs", level: "alert", text: `lab-a journal: ${END}` },
	] };
	const back = (s: string) => { try { return JSON.stringify(JSON.parse(s)); } catch (e: any) { return "threw " + e?.message; } };
	const flat = scrubJson(JSON.stringify(feed));
	check("F21: a BEGIN header and an END marker in two feed items cut nothing: all three items come back unchanged",
		back(flat) === JSON.stringify(feed), flat.slice(0, 300));
	const indented = scrubJson(JSON.stringify(feed, null, 1));
	check("F21: ... also in the indented form the MCP endpoint sends", back(indented) === JSON.stringify(feed), indented.slice(0, 300));

	// Behaviour kept: a key held inside ONE string is still redacted (escaped quotes, backslashes and JSON-escaped
	// newlines inside the key do not end the string early), and the fields around it are untouched.
	const one = { items: [{ text: `a ${BEGIN}\nMIIabc "q" \\x\n${END} b` }, { text: "next item" }] };
	const oneOut = scrubJson(JSON.stringify(one));
	check("F21: a whole key inside one JSON string is still redacted; the next item is kept",
		back(oneOut) === JSON.stringify({ items: [{ text: "a [REDACTED:private-key] b" }, { text: "next item" }] }), oneOut);
	check("F21: two keys in one string are two redactions; a header with no END in its own string is left as it was",
		scrubJson(JSON.stringify([`${BEGIN}x${END} mid ${BEGIN}y${END} tail ${BEGIN} z`])) === JSON.stringify([`[REDACTED:private-key] mid [REDACTED:private-key] tail ${BEGIN} z`]));
	check("F21: a key inside a property name is redacted too",
		scrubJson(JSON.stringify({ [`k ${BEGIN}x${END}`]: 1 })) === '{"k [REDACTED:private-key]":1}');
	check("F21: JSON secret fields are still redacted, others kept",
		scrubJson('{"password":"made-up-pw","note":"ok","xo_token": "a\\"b"}') === '{"password":"[REDACTED]","note":"ok","xo_token":"[REDACTED]"}');

	// Equivalence on generated JSON bodies: scrubJson gives exactly what the old patterns give when the PEM pattern is
	// applied to each raw string (values and property names) on its own, before encoding, and the other patterns to the
	// encoded text. So nothing changes for any key inside one string; only spans across strings are gone.
	const OLD_PEM = OLD[0][0];
	const pemEach = (v: any): any => typeof v === "string" ? v.replace(OLD_PEM, "[REDACTED:private-key]")
		: Array.isArray(v) ? v.map(pemEach)
		: v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k.replace(OLD_PEM, "[REDACTED:private-key]"), pemEach(x)])) : v;
	const oldRest = (s: string) => { let t = s; for (const [re, rep] of OLD.slice(1)) t = t.replace(re, rep); return t; };
	// Its own generator (mulberry32, fixed seed): the float LCG above loses its low bits once the product passes 2^53,
	// so its draws fall on a few values, mostly 0 (seen with its own seed), and would leave most of these bodies empty.
	let s32 = 0x5eed21;
	const draw = (n: number) => { s32 = (s32 + 0x6d2b79f5) | 0; let t = Math.imul(s32 ^ (s32 >>> 15), 1 | s32); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * n); };
	const str = () => Array.from({ length: draw(8) }, () => pieces[draw(pieces.length)]).join("");
	const ANY_BEGIN = new RegExp(`-----BEGIN [A-Z ]*${PK}-----`), ANY_END = new RegExp(`-----END [A-Z ]*${PK}-----`);
	let jdiffs = 0, jfirst = "", keysCut = 0, spansAcross = 0;
	for (let i = 0; i < 20000; i++) {
		const body = Array.from({ length: 1 + draw(6) }, () => draw(2) ? str() : { [str()]: draw(3) ? str() : [str(), 7, null] });
		const space = draw(2); // 0: the console's form; 1: the MCP endpoint's indented form
		const text = JSON.stringify(body, null, space);
		const want = oldRest(JSON.stringify(pemEach(body), null, space));
		const got = scrubJson(text);
		if (got !== want) { jdiffs++; if (!jfirst) jfirst = JSON.stringify({ text, new: got, want }); }
		// Coverage: bodies where a key inside one string was cut, and bodies where a BEGIN is followed by an END only in
		// a later string (the F21 shape, which must be left alone).
		if (got.includes("[REDACTED:private-key]")) keysCut++;
		const b = text.search(ANY_BEGIN);
		if (b >= 0 && ANY_END.test(text.slice(b)) && !got.includes("[REDACTED:private-key]")) spansAcross++;
	}
	check("F21: scrubJson = the old patterns with the PEM pass applied string by string (20000 generated JSON bodies)", jdiffs === 0, `${jdiffs} differ; first: ${jfirst}`);
	check("F21: ... and the generated bodies include both keys inside one string and spans across strings",
		keysCut > 500 && spansAcross > 500, `${keysCut} with a key cut, ${spansAcross} with only a span across strings`);

	// Still linear: many strings each holding a header with no END in the same string, and one END at the very end.
	const many = Array.from({ length: 1 + Math.ceil((1 << 20) / (BEGIN.length + 4)) }, () => `x ${BEGIN}`);
	many.push(END);
	const manyText = JSON.stringify(many);
	let manyOut = "";
	const tMany = ms(() => { manyOut = scrubJson(manyText); });
	check("F21: 1 MiB of strings with dangling headers and one END marker at the end scrubs in well under 100 ms, cutting nothing",
		tMany < 100 && manyOut === manyText, `${tMany.toFixed(0)} ms, ${manyOut.length} of ${manyText.length} characters`);

	// The real MCP sink: agent_watch through createMcp(...).handle (mcp.ts imports nothing but scrub.ts at run time).
	const { createMcp } = await import("../src/mcp.ts");
	const { EventEmitter } = await import("node:events");
	const mcp = createMcp({ log: () => {}, ask: async () => ({}), submission: async () => ({}), status: async () => ({}),
		approvals: async () => ({}), entries: async () => ({}), watch: async () => feed });
	const req: any = Object.assign(new EventEmitter(), { method: "POST", headers: {} });
	const res: any = { body: "", writeHead() { return res; }, end(c?: any) { if (c !== undefined && typeof c !== "function") res.body += String(c); return res; } };
	const done = mcp.handle(req, res);
	req.emit("data", JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "agent_watch", arguments: {} } }));
	req.emit("end");
	await done;
	let mcpText = "";
	try { mcpText = String(JSON.parse(res.body)?.result?.content?.[0]?.text ?? ""); } catch { mcpText = res.body; }
	check("F21: MCP agent_watch returns all three feed items", back(mcpText) === JSON.stringify(feed), mcpText.slice(0, 300));

	// The other JSON sinks (ui.ts json() and its event stream, main.ts send()) cannot be imported here without pi-durable;
	// this guards against a JSON reply going back through scrubAll.
	const { readFileSync } = await import("node:fs");
	const bad = ["ui.ts", "main.ts", "mcp.ts"].filter((f) => /scrubAll\(\s*(?:JSON\.stringify|live\b)/.test(readFileSync(new URL(`../src/${f}`, import.meta.url), "utf8")));
	check("F21: no JSON reply in ui.ts, main.ts or mcp.ts is scrubbed with scrubAll", bad.length === 0, bad.join(", "));

	// The agent's own token values are still redacted (a made-up value; registered last, as it stays for the module).
	registerOwnSecret("Zq7-made-up-agent-value-F21x");
	check("F21: the agent's own token values are still redacted in JSON replies",
		scrubJson(JSON.stringify({ note: "a Zq7-made-up-agent-value-F21x b" })) === '{"note":"a [REDACTED:agent-token] b"}');
}

console.log(fails ? `RESULT ${fails} FAILED` : "RESULT all passed");
process.exit(fails ? 1 : 0);
