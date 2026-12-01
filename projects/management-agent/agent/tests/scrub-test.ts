// scrub-test.ts: unit tests for the agent's secret-shape scrubbing (src/scrub.ts), with no broker, no model and no host.
// Run: node projects/management-agent/agent/tests/scrub-test.ts   (PASS/FAIL per check; exit 1 on a failure)
// F05: two of the patterns were quadratic in the text (the PEM private-key pattern when no END marker follows a BEGIN
// header, and the JSON secret-field pattern on a long quoted name made of a repeated keyword), so text of a few MiB held
// the event loop for tens of seconds. The checks time the worst cases, and compare the new scrubbing with the old
// patterns on many generated texts, so the linear forms redact exactly what the old ones did.
import { printableLine, scrubShapes } from "../src/scrub.ts";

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

// H01 (F03, second wave): the multi-line form for the triage report (main.ts writes it to the Watch feed). Every C0
// control but LF, DEL and C1 become a visible "\xNN"; CR LF and a lone CR become LF, so the report keeps its lines.
{
	const { printableLines } = (await import("../src/scrub.ts")) as any;
	const got = typeof printableLines === "function" ? printableLines("SUMMARY: a\x1b[2Kb\r\nEVIDENCE: c\x07d\u009be\rCAUSE: f\tg\x7f\nACTION: none needed") : "printableLines is not a function";
	check("H01: printableLines keeps LF only, folds CR LF and CR into LF, and shows every other C0/DEL/C1 control as \\xNN",
		got === "SUMMARY: a\\x1b[2Kb\nEVIDENCE: c\\x07d\\x9be\nCAUSE: f\\x09g\\x7f\nACTION: none needed", JSON.stringify(got));
	check("H01: printableLines leaves ordinary multi-line text unchanged", typeof printableLines === "function" && printableLines("SUMMARY: ok\nACTION: none needed") === "SUMMARY: ok\nACTION: none needed");
}

console.log(fails ? `RESULT ${fails} FAILED` : "RESULT all passed");
process.exit(fails ? 1 : 0);
