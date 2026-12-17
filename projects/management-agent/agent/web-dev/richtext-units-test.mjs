// richtext-units-test.mjs: DEV ONLY. Node test of the pure parts of the console's rich text (Atlas phase 2, Task 12):
// richtext.js parseRich() and linkTarget(), highlight.js langOf() and tokenise(). No DOM: renderRich() is tested in a
// real Chrome by richtext-page-test.mjs (a fake DOM could not show which elements and attributes a browser really makes).
//
//   node projects/management-agent/agent/web-dev/richtext-units-test.mjs        (exit 0 = all passed)
//
// The lead folds these checks into web-dev/units-test.mjs at merge (Task 9 creates that file; Task 12 adds new files only).
// Addresses in this file: RFC 5737 documentation ranges, loopback, link-local and the pre-commit hook's self-test ranges
// only. The other private blocks (RFC 1918 outside the self-test ranges, CGNAT) are covered through blockedV4(), which
// takes octets as numbers, so no such literal sits in code.

import { parseRich, linkTarget, blockedV4, MAX_DEPTH } from "../web/richtext.js";
import { langOf, tokenise } from "../web/highlight.js";
import { RICH_EVERY, RICH_HOSTILE, LINK_ACCEPT, LINK_REFUSE, RLO } from "./richtext-fixtures.js";

let pass = 0, fail = 0;
const ok = (name, cond, extra = "") => { if (cond) { pass++; console.log(`ok   ${name}`); } else { fail++; console.log(`FAIL ${name}${extra ? ` (${String(extra).replace(/[\u0000-\u001f]/g, " ").slice(0, 300)})` : ""}`); } };
// (final review E3, TST-5: the best of three runs, so one GC pause or a loaded machine cannot fail a case; the property guarded
// is "no quadratic blow-up", which the minimum still shows. Every ceiling is 100 ms or more: the old 20 and 50 ms ones flaked
// under load. The functions timed are pure, so running them three times changes nothing.)
const time = (fn) => { let r, best = Infinity; for (let i = 0; i < 3; i++) { const t = performance.now(); r = fn(); best = Math.min(best, performance.now() - t); } return [r, best]; };
const plain = (inl) => inl.map((n) => (n.t === "text" || n.t === "code" ? n.v : n.t === "link" ? `${n.label ?? ""}<${n.href}>` : plain(n.c))).join("");

// ---- parseRich: one shape per construct ---------------------------------------------------------------------------
{
	const b = parseRich("# Title\n\n#### Small\n\nplain *em* **strong** ~~gone~~ `x`\nsecond");
	ok("parse: # becomes level 3, #### level 4", b[0].type === "h" && b[0].level === 3 && b[1].type === "h" && b[1].level === 4, JSON.stringify(b.slice(0, 2)));
	const p = b[2];
	ok("parse: a paragraph keeps its soft line break", p.type === "p" && plain(p.inl).includes("\nsecond"), JSON.stringify(p));
	ok("parse: em, strong, del and inline code", ["em", "strong", "del", "code"].every((t) => p.inl.some((n) => n.t === t)), JSON.stringify(p.inl));
}
{
	const b = parseRich("- a\n  - b\n    - c\n- d\n\n3. three\n4. four");
	const l = b[0];
	ok("parse: a bullet list with two items", l.type === "list" && !l.ordered && l.items.length === 2, JSON.stringify(l));
	const inner = l.items[0].blocks.find((x) => x.type === "list");
	ok("parse: a nested list inside the first item, nested again", inner && inner.items[0].blocks.some((x) => x.type === "list"), JSON.stringify(l.items[0]));
	ok("parse: an ordered list keeps its start number", b[1].type === "list" && b[1].ordered && b[1].start === 3 && b[1].items.length === 2, JSON.stringify(b[1]));
}
{
	const b = parseRich("- [x] done\n- [ ] open\n- [X] also done\n- plain");
	ok("parse: task items done/open/null", b[0].items.map((i) => i.task).join() === "done,open,done,", JSON.stringify(b[0].items.map((i) => i.task)));
}
{
	const b = parseRich("| a | b | c | d |\n|:--|:-:|--:|---|\n| 1 | `2|x` | 3 | 4 |\n| 5 | 6 |");
	const t = b[0];
	ok("parse: a table with left, centre, right and no alignment", t.type === "table" && t.align.join() === "left,center,right,", JSON.stringify(t.align));
	ok("parse: table head and two rows, short row padded", t.head.length === 4 && t.rows.length === 2 && t.rows[1].length === 4, JSON.stringify(t.rows));
	ok("parse: a pipe inside inline code stays in its cell", plain(t.rows[0][1]) === "2|x", JSON.stringify(t.rows[0][1]));
}
{
	const b = parseRich("> quoted **text**\n> more\n>\n> - item");
	ok("parse: a block quote holds a paragraph and a list", b[0].type === "quote" && b[0].blocks[0].type === "p" && b[0].blocks.some((x) => x.type === "list"), JSON.stringify(b[0]));
}
{
	const b = parseRich("```bash title\necho hi\n```\n\n~~~\nraw\n~~~\n\n***\n\n```chart\n{}\n```");
	ok("parse: a fence keeps its info string and language", b[0].type === "code" && b[0].info === "bash title" && b[0].lang === "sh" && b[0].text === "echo hi" && b[0].closed, JSON.stringify(b[0]));
	ok("parse: a tilde fence", b[1].type === "code" && b[1].text === "raw" && b[1].lang === null, JSON.stringify(b[1]));
	ok("parse: a thematic break", b[2].type === "hr", JSON.stringify(b[2]));
	ok("parse: a chart fence is a code block with info chart (the renderer decides)", b[3].type === "code" && b[3].info === "chart", JSON.stringify(b[3]));
}
{
	const b = parseRich("text\n```js\nlet a = 1;\n\nlet b = 2;");
	const c = b.find((x) => x.type === "code");
	ok("parse: an unterminated fence runs to the end as code", c && !c.closed && c.text === "let a = 1;\n\nlet b = 2;", JSON.stringify(b));
}
{
	const b = parseRich("![alt](https://example.org/i.png) and [label](https://example.org/x) and https://example.org/y.");
	const inl = b[0].inl;
	ok("parse: an image stays text, whole", inl[0].t === "text" && inl[0].v.startsWith("![alt](https://example.org/i.png)"), JSON.stringify(inl));
	const links = inl.filter((n) => n.t === "link");
	ok("parse: a labelled link and an autolink", links.length === 2 && links[0].label === "label" && links[0].href === "https://example.org/x" && links[1].label === null && links[1].href === "https://example.org/y", JSON.stringify(links));
	ok("parse: the trailing full stop stays outside the autolink", plain(inl).endsWith("<https://example.org/y>."), plain(inl));
}
{
	const inl = parseRich("see https://example.org/a_(b)), then (https://example.org/p). and https://example.org/q?x=1;")[0].inl;
	const links = inl.filter((n) => n.t === "link").map((n) => n.href);
	ok("parse: a balanced bracket stays in the URL, the unbalanced one and punctuation outside", links.join(" ") === "https://example.org/a_(b) https://example.org/p https://example.org/q?x=1", links.join(" "));
	ok("parse: no character is lost around autolinks", plain(inl).replace(/<|>/g, "") === "see https://example.org/a_(b)), then (https://example.org/p). and https://example.org/q?x=1;", plain(inl));
}
{
	const inl = parseRich("[click](javascript:alert(1)) [x](http://localhost:8471/approve/p-abcdefghij12) [nest [b] c](https://example.org/n)")[0].inl;
	ok("parse: a refused labelled link stays as its raw text", plain(inl).startsWith("[click](javascript:alert(1)) [x](http://localhost:8471/approve/p-abcdefghij12)"), plain(inl));
	ok("parse: refused labelled links make no link node", inl.filter((n) => n.t === "link").length === 1, JSON.stringify(inl));
	ok("parse: a nested-bracket label is kept as text", inl.some((n) => n.t === "link" && n.label === "nest [b] c"), JSON.stringify(inl));
}
{
	const b = parseRich("[x](https://example.org/y) with https://evil.example/ inside a [label https://example.org/z](https://example.org/w)");
	const links = b[0].inl.filter((n) => n.t === "link");
	ok("parse: a URL inside a label is not linked (the label is inert text)", links.length === 3 && links[2].label === "label https://example.org/z", JSON.stringify(links));
}

{
	const src = "keep snake_case and window.__xss=1 and a_b_c and <img onerror=\"window.__x=1\"> but _em_ and __strong__ work";
	const inl = parseRich(src)[0].inl;
	ok("parse: underscores inside identifiers stay text", plain(inl).startsWith("keep snake_case and window.__xss=1 and a_b_c and <img onerror=\"window.__x=1\"> but "), plain(inl));
	ok("parse: _em_ and __strong__ still work", inl.some((n) => n.t === "em" && plain(n.c) === "em") && inl.some((n) => n.t === "strong" && plain(n.c) === "strong"), JSON.stringify(inl));
}

// ---- review C1: bidi controls -------------------------------------------------------------------------------------------
{
	const links = (src) => { const out = []; const w = (inl) => { for (const n of inl) { if (n.t === "link") out.push(n.href); if (n.c) w(n.c); } };
		const wb = (bs) => { for (const x of bs) { if (x.inl) w(x.inl); if (x.head) { x.head.forEach(w); x.rows.forEach((r) => r.forEach(w)); } if (x.items) x.items.forEach((i) => wb(i.blocks)); if (x.blocks) wb(x.blocks); } };
		wb(parseRich(src)); return out; };
	const R = RLO, LRI = String.fromCharCode(0x2066), ALM = String.fromCharCode(0x061c), RLM = String.fromCharCode(0x200f);
	ok("bidi: the reviewer's example (RLO before a URL) makes no link", links(`${R}https://evil.example/moc.elgoog//:sptth`).length === 0, links(`${R}https://evil.example/moc.elgoog//:sptth`).join());
	ok("bidi: an RLO in a [label] makes no link", links(`[${R}Approve here](https://evil.example/moc.elgoog//:sptth)`).length === 0, "");
	ok("bidi: an RLO earlier on the line makes no link", links(`see ${R} then https://example.org/a and [x](https://example.org/b)`).length === 0, "");
	ok("bidi: an RLO before the link inside strong makes no link", links(`${R} **see https://example.org/a**`).length === 0, "");
	ok("bidi: every control kind refuses (LRI, ALM, RLM)", [LRI, ALM, RLM].every((c) => links(`${c} https://example.org/a`).length === 0), "");
	ok("bidi: a heading or table row with a control makes no link", links(`# ${R} https://example.org/h`).length === 0 && links(`| a | b |\n|---|---|\n| ${R} | https://example.org/t |`).length === 0, "");
	ok("bidi: a link on another line of the same paragraph is still made", links(`${R} first line\nhttps://example.org/ok`).join() === "https://example.org/ok", links(`${R} first line\nhttps://example.org/ok`).join());
	ok("bidi: a label crossing lines makes no link when the URL's line holds a control (fix round 2)", links(`[see\nhere](https://evil.example/x) ${R}`).length === 0, links(`[see\nhere](https://evil.example/x) ${R}`).join());
	ok("bidi: ... nor when the [ line holds it (the reverse placement)", links(`${R} [see\nhere](https://evil.example/x)`).length === 0, "");
	ok("bidi: a label crossing lines with no control anywhere still links", links("[see\nhere](https://example.org/x)").join() === "https://example.org/x", "");
	ok("bidi: a control on a later line of the paragraph leaves an earlier one-line link alone", links(`[a](https://example.org/a)\nnext ${R}`).join() === "https://example.org/a", "");
	ok("bidi: a line without any control still links", links("https://example.org/plain").join() === "https://example.org/plain", "");
}

// ---- parseRich: depth, size and hostile input ---------------------------------------------------------------------
{
	const deep = Array.from({ length: 100 }, (_, i) => `${"  ".repeat(i)}- level ${i + 1}`).join("\n");
	const [b, ms] = time(() => parseRich(deep));
	let depth = 0, l = b[0], last = null;
	while (l && l.type === "list") { depth++; last = l; l = l.items[l.items.length - 1].blocks.find((x) => x.type === "list"); }
	ok("parse: a list nested 100 deep parses in under 100 ms (best of 3)", ms < 100, `${ms.toFixed(1)} ms`);
	ok(`parse: nesting caps at ${MAX_DEPTH}, deeper items flatten into the deepest list`, MAX_DEPTH === 8 && depth === 8 && last.items.length === 93, `depth ${depth}, items ${last?.items.length}`);
	ok("parse: every level's text survives the flattening", JSON.stringify(b).includes("level 100"), "");
}
{
	const body = "x = 1 # comment \"str\"\n".repeat(10_000);
	const [b, ms] = time(() => parseRich(`\`\`\`sh\n${body}\`\`\``));
	ok("parse: a 200 KB fence parses in under 200 ms", ms < 200 && b[0].type === "code" && b[0].text.length === body.length - 1, `${ms.toFixed(1)} ms, ${b[0]?.text.length}`);
}
const MB = 1 << 20;
for (const [name, src] of [
	["1 MB of '['", "[".repeat(MB)], ["1 MB of '[a]('", "[a](".repeat(MB / 4)], ["1 MB of '*a '", "*a ".repeat(MB / 3)],
	["1 MB of '**'", "**a".repeat(MB / 3)], ["1 MB of backticks with unequal runs", "`` `a".repeat(MB / 5)],
	["1 MB of '~~'", "~~a ".repeat(MB / 4)], ["1 MB of '>'", ">".repeat(MB)], ["1 MB of '> ' lines", "> ".repeat(MB / 2)],
	["1,400 nested quote lines (1 MB)", Array.from({ length: 1400 }, (_, i) => `${">".repeat(i + 1)} q`).join("\n")],
	["1 MB of '- ' nesting", Array.from({ length: 2000 }, (_, i) => `${" ".repeat(i * 2)}- x`).join("\n")],
	["1 MB of '(' after a URL", `https://example.org/${"(".repeat(MB)}`], ["1 MB of 'http://'", "http://".repeat(MB / 7)],
	["1 MB of '|' rows", "| a | b |\n|---|---|\n" + "| x |\n".repeat(MB / 6)], ["1 MB of '***em'", "***a".repeat(MB / 4)],
	["1 MB of '_x_'", "_a _".repeat(MB / 4)], ["1 MB of the hostile entry", RICH_HOSTILE.repeat(Math.ceil(MB / RICH_HOSTILE.length))],
]) {
	let r = null, ms = 0, err = null;
	try { [r, ms] = time(() => parseRich(src)); } catch (e) { err = e; }
	ok(`parse: ${name} in under 500 ms, no throw`, !err && ms < 500 && Array.isArray(r), err ? err.message : `${ms.toFixed(1)} ms`);
}
{
	const b = parseRich(RICH_EVERY);
	const types = new Set();
	const walk = (bs) => { for (const x of bs) { types.add(x.type); if (x.items) for (const i of x.items) walk(i.blocks); if (x.blocks) walk(x.blocks); } };
	walk(b);
	ok("parse: the every-construct fixture has every block kind", ["h", "p", "list", "table", "quote", "code", "hr"].every((t) => types.has(t)), [...types].join());
	ok("parse: the every-construct fixture has code in eight languages", new Set(b.filter((x) => x.type === "code").map((x) => x.lang)).size === 8, b.filter((x) => x.type === "code").map((x) => x.lang).join());
}
{
	const b = parseRich(RICH_HOSTILE);
	const hrefs = [];
	const walkInl = (inl) => { for (const n of inl) { if (n.t === "link") hrefs.push(n.href); if (n.c) walkInl(n.c); } };
	const walk = (bs) => { for (const x of bs) { if (x.inl) walkInl(x.inl); if (x.head) { x.head.forEach(walkInl); x.rows.forEach((r) => r.forEach(walkInl)); } if (x.items) for (const i of x.items) walk(i.blocks); if (x.blocks) walk(x.blocks); } };
	walk(b);
	ok("parse: every link in the hostile entry passes linkTarget again and is https on a public name", hrefs.every((h) => linkTarget(h) === h && /^https:\/\/[a-z0-9.-]+\.[a-z]{2,}\//.test(h)), hrefs.join(" "));
	ok("parse: the hostile entry links no internationalised or punycode host (ruling T12-a)", hrefs.every((h) => !/xn--/i.test(h) && /^[\x21-\x7e]+$/.test(h)), hrefs.join(" "));
	ok("parse: the hostile entry links nothing on a line with a bidi control", !hrefs.some((h) => h.startsWith("https://evil.example/")), hrefs.join(" "));
	ok("parse: the hostile entry's unterminated fence is the last block, unclosed", b[b.length - 1].type === "code" && !b[b.length - 1].closed, JSON.stringify(b[b.length - 1]));
}

// ---- linkTarget -------------------------------------------------------------------------------------------------------
for (const [u, want] of LINK_ACCEPT) ok(`linkTarget: accepts ${JSON.stringify(u)}`, linkTarget(u) === want, linkTarget(u));
for (const u of LINK_REFUSE) ok(`linkTarget: refuses ${JSON.stringify(u)?.slice(0, 60)}`, linkTarget(u) === null, linkTarget(u));
// Private IPv4 blocks by octets (no literal of these blocks may sit in code: the pre-commit hook refuses them).
const v4 = [
	[[10, 1, 2, 3], true], [[172, 16, 0, 1], true], [[172, 31, 255, 254], true], [[172, 32, 0, 1], false], [[172, 15, 0, 1], false],
	[[192, 168, 1, 1], true], [[192, 169, 0, 1], false], [[100, 64, 0, 1], true], [[100, 127, 255, 254], true], [[100, 128, 0, 1], false],
	[[100, 63, 255, 255], false], [[127, 5, 6, 7], true], [[169, 254, 9, 9], true], [[169, 253, 0, 1], false], [[0, 1, 2, 3], true],
	[[8, 8, 4, 4], false], [[192, 0, 2, 1], false],
];
for (const [o, want] of v4) ok(`blockedV4: ${o.join(" ")} → ${want}`, blockedV4(...o) === want, blockedV4(...o));

// ---- highlight.js -----------------------------------------------------------------------------------------------------
{
	const al = { sh: "sh", bash: "sh", zsh: "sh", shell: "sh", console: "sh", json: "json", yaml: "yaml", yml: "yaml", ini: "ini", toml: "ini", conf: "ini", ts: "ts", js: "ts", typescript: "ts", javascript: "ts", mjs: "ts", py: "python", python: "python", diff: "diff", patch: "diff", log: "log", text: "log" };
	ok("langOf: every alias", Object.entries(al).every(([k, v]) => langOf(k) === v && langOf(` ${k.toUpperCase()} extra`) === v), Object.keys(al).filter((k) => langOf(k) !== al[k]).join());
	ok("langOf: unknown, empty, chart and inherited names are null", [null, "", "chart", "rust", "constructor", "__proto__", "toString"].every((x) => langOf(x) === null), "");
}
const SAMPLES = {
	sh: ["# comment\nif [ -f \"$HOME/x\" ]; then echo 'hi' $PATH && exit 3; fi", ["com", "kw", "str", "var", "num", "op"]],
	json: ["// c\n{ \"key\": \"value\", \"n\": -1.5e3, \"ok\": true, \"z\": null }", ["com", "key", "str", "num", "kw", "op"]],
	yaml: ["# c\nname: \"web\"\nlist:\n  - item: 'x'\nenabled: true\ncount: 3", ["com", "key", "str", "kw", "num"]],
	ini: ["; c\n# also\n[section]\nname = \"v\"\nport = 8080", ["com", "kw", "key", "str", "num", "op"]],
	ts: ["// c\nconst a = \"s\" + 'q' + `t`; /* b */ return 42;", ["com", "kw", "str", "num", "op"]],
	python: ["# c\ndef f(x):\n    return f\"{x}\" if x else '''multi\nline''' + 3", ["com", "kw", "str", "num", "op"]],
	diff: ["diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-old\n+new\n context\n\\ No newline at end of file", ["kw", "hunk", "add", "del", "com"]],
	log: ["2026-12-15T10:42:01Z ERROR unit \"nginx\" failed\n10:42:02 warning x\nINFO ok code=3\n# note", ["ts", "lvl-err", "lvl-warn", "lvl-info", "str", "key", "com"]],
};
for (const [lang, [text, want]] of Object.entries(SAMPLES)) {
	const toks = tokenise(lang, text);
	ok(`tokenise ${lang}: round-trips`, toks.map((x) => x.t).join("") === text, JSON.stringify(toks));
	const have = new Set(toks.map((x) => x.c));
	ok(`tokenise ${lang}: marks ${want.join(", ")}`, want.every((c) => have.has(c)), [...have].join());
	ok(`tokenise ${lang}: no two neighbouring runs share a class`, toks.every((x, i) => i === 0 || toks[i - 1].c !== x.c), "");
}
ok("tokenise: the comment in sh is the whole comment", tokenise("sh", "a # b c\nd").some((x) => x.c === "com" && x.t === "# b c"), JSON.stringify(tokenise("sh", "a # b c\nd")));
ok("tokenise: a '#' inside a word is not a comment", !tokenise("sh", "a#b").some((x) => x.c === "com"), "");
ok("tokenise: an unknown language is one plain run", JSON.stringify(tokenise(null, "x y")) === JSON.stringify([{ c: null, t: "x y" }]), "");
ok("tokenise: empty text gives no runs", tokenise("ts", "").length === 0, "");
for (const lang of Object.keys(SAMPLES)) {
	for (const [name, src] of [["100 KB of '\"'", "\"".repeat(100_000)], ["100 KB of '\\'", "\\".repeat(100_000)], ["100 KB of '\\\"'", "\\\"".repeat(50_000)], ["100 KB of \"'\"", "'".repeat(100_000)], ["100 KB of '/*'", "/*".repeat(50_000)], ["100 KB of '`'", "`".repeat(100_000)], ["100 KB mixed", "a\"b'c`d/*e#f\\".repeat(9000)], ["200 KB lines", "x = \"1\" # c\n".repeat(16_000)]]) {
		const [toks, ms] = time(() => tokenise(lang, src));
		ok(`tokenise ${lang}: ${name} round-trips in under 100 ms`, ms < 100 && toks.map((x) => x.t).join("") === src, `${ms.toFixed(1)} ms`);
	}
}

// ---- review I1 and I2: 64 KB adversarial blocks, every language, under 20 ms each --------------------------------------
{
	const K64 = 64 * 1024;
	const fill = (unit) => unit.repeat(Math.floor(K64 / unit.length));
	const BS = String.fromCharCode(92), BT = String.fromCharCode(96);
	const cases = { "'\"\\'": fill('"' + BS), "\"'\\\"": fill("'" + BS), "backtick-backslash": fill(BT + BS), "lone backslashes": fill(BS), "quotes": fill('"'),
		"a.": fill("a."), "a-": fill("a-"), "a.a=": fill("a.a") + "=", "\"\\ lines": fill('"' + BS + "\n"), "key=\"\\": fill("k=\"" + BS) };
	tokenise("log", "warm-up a.a"); // first call compiles
	for (const lang of ["sh", "json", "yaml", "ini", "ts", "python", "diff", "log"]) {
		for (const [name, src] of Object.entries(cases)) {
			const [toks, ms] = time(() => tokenise(lang, src));
			ok(`tokenise ${lang}: 64 KB of ${name} in under 100 ms (best of 3), round-trips`, ms < 100 && toks.map((x) => x.t).join("") === src, `${ms.toFixed(1)} ms`);
		}
	}
	ok("tokenise: a string that ends on a lone backslash is still one string", JSON.stringify(tokenise("json", '"a' + BS)) === JSON.stringify([{ c: "str", t: '"a' + BS }]), JSON.stringify(tokenise("json", '"a' + BS)));
	ok("tokenise log: key= still marked after the I2 anchor; a dotted run is not a key", tokenise("log", "x a.b=1").some((x) => x.c === "key" && x.t === "a.b") && !tokenise("log", "x.a.b=1").some((x) => x.c === "key" && x.t !== "x.a.b"), JSON.stringify(tokenise("log", "x.a.b=1")));
}

console.log(`richtext units: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
