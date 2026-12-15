// highlight.js: a tiny syntax tokeniser for the console's code blocks (Atlas phase 2, Task 12; spec §5.3).
//
// What it does: langOf() maps a fence's info string to one of nine languages (sh, json, yaml, ini, ts, python, diff, log)
// and tokenise() cuts a text into runs, each with a class name or null. richtext.js turns each classed run into a
// <span class="hl-<class>"> holding a TEXT NODE; nothing here builds markup, so model text can never become an element.
//
// Contract: the concatenated `t` of tokenise()'s result ALWAYS equals the input (the units test checks it for every
// language and for hostile input). Adjacent runs with the same class are merged, so a block makes as few spans as it can.
//
// Performance and safety of the patterns: each language is ONE alternation, run with a global regex from the last match,
// so a text is scanned once. No pattern has nested quantifiers, and every string or comment pattern can also END at the
// end of its line (or, for block comments and triple-quoted strings, at the end of the text), so an unterminated quote
// never fails after scanning a long way: a failed scan repeated at every quote of a long line would be quadratic.
// Limit: it is a highlighter, not a parser. Template literals with nested `${...}`, heredocs and YAML block scalars are
// coloured approximately; that is acceptable because colour carries no meaning the text does not already show.
//
// Import-clean: no DOM, timer or storage at import (the Node units test imports it).

/** Info-string aliases → language. The first word of the info string decides, case-insensitive. */
const ALIASES = {
	sh: "sh", bash: "sh", zsh: "sh", shell: "sh", console: "sh",
	json: "json",
	yaml: "yaml", yml: "yaml",
	ini: "ini", toml: "ini", conf: "ini",
	ts: "ts", js: "ts", typescript: "ts", javascript: "ts", mjs: "ts",
	py: "python", python: "python",
	diff: "diff", patch: "diff",
	log: "log", text: "log",
};

/** The language of a fence's info string ("```bash title" → "sh"), or null for anything not listed (no highlighting). */
export function langOf(info) {
	const w = String(info ?? "").trim().split(/\s+/)[0].toLowerCase();
	return Object.hasOwn(ALIASES, w) ? ALIASES[w] : null;
}

// Named groups → class. A group whose name starts with "_" is a plain prefix (emitted unclassed): it lets a pattern anchor
// on what comes before a token (a YAML key after its indentation) without a variable-length look-behind.
const CLASS_OF = { kw: "kw", str: "str", num: "num", com: "com", key: "key", op: "op", vr: "var", add: "add", del: "del", hunk: "hunk", lerr: "lvl-err", lwarn: "lvl-warn", linfo: "lvl-info", ts: "ts" };

// Shared pieces. Strings: double or single quoted, backslash escapes, ending at the closing quote OR the end of the line
// (an unterminated string is coloured to the line's end instead of being re-scanned from every later quote).
// A backslash escapes the next character on the same line; a lone backslash at a line's end ends the string there too
// ("\\?$"), so no string pattern can fail after a long scan (review I1: the old form failed on a trailing backslash and
// was retried from every later quote, O(line^2)).
const DQ = String.raw`"(?:\\[^\n]|[^"\\\n])*(?:"|\\?$)`;
const SQ = String.raw`'(?:\\[^\n]|[^'\\\n])*(?:'|\\?$)`;
const NUM = String.raw`\b(?:0[xX][0-9a-fA-F]+|\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)\b`;

const PATTERNS = {
	// Shell: comments start a line or follow white space ("a#b" is a word); $VAR, ${...} and the special parameters.
	sh: String.raw`(?<com>(?:^|(?<=[ \t;]))#[^\n]*)|(?<str>${DQ}|'[^'\n]*(?:'|$))|(?<vr>\$\{[^}\n]*\}?|\$[A-Za-z_]\w*|\$[0-9@#?*!$-])|(?<kw>\b(?:if|then|else|elif|fi|for|while|until|do|done|case|esac|function|in|return|local|export|set|unset|sudo|exit|source|readonly|declare|typeset)\b)|(?<num>\b\d+\b)|(?<op>&&|\|\||;;|[|;&<>]|>>)`,
	// JSON (comments too, for the JSON-with-comments files people paste): a string followed by ":" is a key.
	json: String.raw`(?<com>\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$(?![\s\S])))|(?<key>"(?:\\.|[^"\\\n])*"(?=[ \t]*:))|(?<str>${DQ})|(?<kw>\b(?:true|false|null)\b)|(?<num>-?${NUM})|(?<op>[{}\[\],:])`,
	// YAML: a key is the word before ": " at a line's start (after indentation and an optional "- ").
	yaml: String.raw`(?<com>(?:^|(?<=[ \t]))#[^\n]*)|(?<_y>^[ \t]*(?:-[ \t]+)?)(?<key>[A-Za-z0-9_.\/-]+)(?=[ \t]*:(?:[ \t]|$))|(?<str>${DQ}|${SQ})|(?<kw>\b(?:true|false|null|yes|no|on|off)\b|~)|(?<num>-?${NUM})|(?<op>^---$|^\.\.\.$|[:\[\]{},|>])`,
	// INI and TOML: [section] headers as keywords, "name =" keys, ; and # comments.
	ini: String.raw`(?<com>^[ \t]*[#;][^\n]*|(?<=[ \t])#[^\n]*)|(?<kw>^[ \t]*\[\[?[^\]\n]*\]?\]?)|(?<_i>^[ \t]*)(?<key>[A-Za-z0-9_.\/"'-]+)(?=[ \t]*=)|(?<str>"""[\s\S]*?(?:"""|$(?![\s\S]))|${DQ}|${SQ})|(?<num>-?${NUM})|(?<op>=)`,
	// TypeScript / JavaScript: comments, three string kinds (template literals as plain strings), keywords.
	ts: String.raw`(?<com>\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$(?![\s\S])))|(?<str>${DQ}|${SQ}|\x60(?:\\[\s\S]|[^\x60\\])*(?:\x60|\\?$(?![\s\S])))|(?<kw>\b(?:const|let|var|function|return|if|else|for|while|do|switch|case|break|continue|new|class|extends|import|export|from|default|async|await|try|catch|finally|throw|typeof|instanceof|in|of|type|interface|enum|true|false|null|undefined|this|void|yield|static|readonly|as)\b)|(?<num>${NUM})|(?<op>=>|===|!==|==|!=|<=|>=|&&|\|\||\?\?|[=+\-*\/%<>!?:&|^~])`,
	// Python: comments, triple-quoted strings first (they may span lines), then ordinary strings with prefixes.
	python: String.raw`(?<com>#[^\n]*)|(?<str>(?:\b[rRbBuUfF]{1,2})?(?:"""[\s\S]*?(?:"""|$(?![\s\S]))|'''[\s\S]*?(?:'''|$(?![\s\S])))|\b[rRbBuUfF]{1,2}(?:${DQ}|${SQ})|${DQ}|${SQ})|(?<kw>\b(?:def|class|return|if|elif|else|for|while|in|not|and|or|is|import|from|as|with|try|except|finally|raise|pass|break|continue|lambda|yield|global|nonlocal|assert|del|async|await|True|False|None|self)\b)|(?<num>${NUM})|(?<op>==|!=|<=|>=|->|\*\*|\/\/|[=+\-*\/%<>@&|^~])`,
	// Unified diff: file headers and "diff"/"index" lines as keywords, hunks, added and removed lines. Whole lines.
	diff: String.raw`(?<kw>^(?:diff |index |\+\+\+ |--- )[^\n]*)|(?<hunk>^@@[^\n]*)|(?<add>^\+[^\n]*)|(?<del>^-[^\n]*)|(?<com>^\\[^\n]*)`,
	// Log lines: ISO and clock time stamps, level words (any case), quoted strings, key= names. A key starts only where no
// word, "." or "-" precedes it (review I2: with a plain \b every dot of "a.a.a..." started a scan to the word's end).
	log: String.raw`(?<ts>\b\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:[.,]\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?\b|\b\d{2}:\d{2}:\d{2}(?:[.,]\d+)?\b)|(?<lerr>\b(?:error|err|fatal|crit|critical|panic|emerg|alert|fail|failed|failure|denied)\b)|(?<lwarn>\b(?:warn|warning)\b)|(?<linfo>\b(?:info|notice|debug|trace)\b)|(?<str>${DQ})|(?<key>(?<![\w.-])[A-Za-z_][\w.-]*(?==))|(?<com>^#[^\n]*)`,
};
// Log levels are matched in any case ("ERROR", "Error", "error"); every other language is case-sensitive.
const FLAGS = { log: "gmi" };
const RE = Object.fromEntries(Object.entries(PATTERNS).map(([k, p]) => [k, new RegExp(p, FLAGS[k] ?? "gm")]));
// Per language, its named groups in pattern order as [name, class or null] (read once: walking m.groups with
// Object.entries for every match was most of the cost on inputs with one match every character or two).
const GROUPS = Object.fromEntries(Object.entries(PATTERNS).map(([k, p]) => [k, [...p.matchAll(/\(\?<([A-Za-z_]+)>/g)].map((x) => [x[1], x[1].startsWith("_") ? null : CLASS_OF[x[1]]])]));

/**
 * Cut `text` into runs for the language `lang` (a langOf() result). Unknown languages give one unclassed run.
 * Returns [{ c: class name or null, t: text }]; joining every t gives back `text` exactly.
 */
export function tokenise(lang, text) {
	const s = String(text ?? "");
	const out = [];
	const push = (c, t) => {
		if (!t) return;
		const last = out[out.length - 1];
		if (last && last.c === c) last.t += t; else out.push({ c, t });
	};
	const re = Object.hasOwn(RE, lang) ? RE[lang] : null;
	const groups = re ? GROUPS[lang] : null;
	if (!re) { push(null, s); return out; }
	re.lastIndex = 0;
	let at = 0;
	for (let m; (m = re.exec(s)); ) {
		if (m[0] === "") { re.lastIndex++; continue; } // an empty match (an anchor-only alternative) never stalls the scan
		push(null, s.slice(at, m.index));
		const mg = m.groups;
		for (let k = 0; k < groups.length; k++) {
			const v = mg[groups[k][0]];
			if (v !== undefined && v !== "") push(groups[k][1], v);
		}
		at = m.index + m[0].length;
	}
	push(null, s.slice(at));
	return out;
}
