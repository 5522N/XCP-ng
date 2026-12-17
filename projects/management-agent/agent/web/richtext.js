// richtext.js: safe rich text for the agent's answers (Atlas phase 2, Task 12; spec section 5.3 and review 001-01).
//
// What it does: parseRich() reads the markdown the local model writes (paragraphs, headings, nested lists, task items,
// tables with alignment, block quotes, fenced code, rules; inline code, strong, em, strikethrough, links and bare URLs)
// into a small tree of plain objects, and renderRich() turns that tree into DOM nodes with document.createElement and
// text nodes ONLY. Model text can relay guest text, so it is never markup: no string from it is ever parsed as HTML,
// and the only elements made are this fixed set: p h3 h4 ul ol li input(disabled checkbox) table thead tbody tr th td
// blockquote pre code span del strong em hr a button div. Code blocks are coloured by highlight.js (text nodes in spans).
//
// Links (the lead's ruling, spec 5.3): a link is a new channel ("Approve in the broker window" pointing elsewhere is the
// failure case), so linkTarget() is strict. Only http and https, no user info, no private, loopback, link-local or
// local-only name, never the broker's origin; the link's visible text is ALWAYS the full canonical URL it opens, and a
// [label](url) shows its label as plain text followed by that URL. Images (![alt](url)) stay text, whole.
//
// Which entries: chat.js sends ONLY assistant entries and compaction summaries here (user entries stay plain text; tool
// results stay highlighted JSON). activity.js uses an inert context (no chart hook): chart fences stay code.
//
// Ids and names (Task 13; spec section 12, review 001-01 "find, not identity"): an IMMUTABLE id in prose becomes a chip
// button, a whole word matching core.js PLAN_ID_RE (a plan: the reviews tray on the current broker record) or a whole
// lower-case word matching MEMORY_ID_RE (a memory entry: the Memory tab). A VM name is never a chip: names are mutable
// and reusable, so the first occurrence per entry of a whole word in ctx.vmNames (exact, case-sensitive) is merely
// FOLLOWED by a labelled "find <name>" button that types the name into the fleet search and selects nothing. None of these
// is ever made inside code, a link (label included) or a URL, and only when the context carries the matching hook: the
// activity strip's INERT_CTX carries none, so a streamed partial shows ids and names as plain text. At most CHIP_CAP id
// chips per entry (a message of 65,000 "m1" must not become 65,000 buttons); past it the ids stay text.
//
// Bounds (pathological model text must never hang the console): container nesting (lists and quotes together) stops at
// MAX_DEPTH, deeper list items flatten into the deepest list and deeper quote markers stay text; emphasis nests at most
// MAX_INLINE deep; every inline delimiter is matched through tables built once per text (brackets, parentheses) or a
// sorted list of possible closers, so an unclosed "[", "*", "~~" or backtick costs nothing more than a character of
// text. Code over HL_LIMIT characters, or past SPAN_BUDGET spans in one message, is shown plain (still copyable), because
// a span per token would cost too much.
//
// Import-clean: no DOM, timer or storage at import; renderRich() touches the DOM only when called (the Node units test
// imports parseRich and linkTarget).

import { langOf, tokenise } from "./highlight.js";
import { BROKER_APPROVE, PLAN_ID_RE } from "./core.js";

/** The deepest list or quote nesting kept (lists inside quotes count together). */
export const MAX_DEPTH = 8;
/** The deepest emphasis nesting kept (strong inside em inside del ...); deeper delimiters stay text. */
const MAX_INLINE = 8;
/** Code longer than this is not highlighted (plain text, still copied whole): about 64 KB. */
export const HL_LIMIT = 64 * 1024;
/** At most this many highlight spans per rendered message: a block that would pass it is shown plain. Measured in Chrome
 *  (Task 12): 48,000 spans cost about 57 ms, over the 50 ms budget for a 200 KB message; 24,000 keep it near 25 ms. */
export const SPAN_BUDGET = 24_000;
/** URLs longer than this never become links. */
const MAX_URL = 2048;
/** A code block gets a line-number gutter when it has more lines than this. */
const GUTTER_LINES = 12;
/** At most this many id chips (plan and memory together) per entry; later ids stay text (Task 13). */
export const CHIP_CAP = 200;
/** A memory entry id as the broker makes them (memory.js ID_RE): "m" and 1 to 6 digits, no leading zero. */
export const MEMORY_ID_RE = /^m[1-9]\d{0,5}$/;

// ============================================================================================================================
// Links
// ============================================================================================================================

const BROKER_ORIGIN = new URL(BROKER_APPROVE).origin;
// Characters that refuse a URL outright: control and format characters (bidi overrides, zero-width joiners, the soft
// hyphen, the byte-order mark), every kind of space, and the backslash (which the URL parser reads as "/" for http, so the
// host a reader sees could differ from the one opened).
const BAD_URL_CHARS = /[\p{Cc}\p{Cf}\p{Z}\\]/u;
// The bidirectional controls (embeddings, overrides, isolates, marks, the Arabic letter mark). Review C1: one placed BEFORE
// a link (outside the URL) reversed how the link's text reads ("https://evil.example/moc.elgoog//:sptth" shown as a
// google.com address). So (a) the renderer never puts one on screen raw: each is shown as a visible "<U+202E>"-style
// escape in a span.rt-bidi; and (b) no URL is linked when its line, its [label] or the URL itself holds one.
const BIDI = /[\u202a-\u202e\u2066-\u2069\u200e\u200f\u061c]/;
const BIDI_RUNS = /[\u202a-\u202e\u2066-\u2069\u200e\u200f\u061c]+/g;
// Host names that only ever mean something on a local network.
const LOCAL_NAME = /(?:^|\.)(?:localhost|local|internal|lan|home\.arpa)$/;

/**
 * Is this IPv4 address (as four numbers) one a console link must never point at? Unspecified (0/8), private (RFC 1918:
 * 10/8, 172.16/12, 192.168/16), loopback (127/8), link-local (RFC 3927: 169.254/16) and shared CGNAT space (RFC 6598:
 * 100.64/10). Exported for the units test, which covers the blocks the pre-commit hook will not let a literal name.
 */
export function blockedV4(a, b, c, d) {
	const ok = [a, b, c, d].every((n) => Number.isInteger(n) && n >= 0 && n <= 255);
	if (!ok) return true;
	return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
}

/** The eight 16-bit groups of an IPv6 address in the URL parser's canonical form (hex groups, "::" once), or null. */
function v6Groups(s) {
	const halves = s.split("::");
	if (halves.length > 2) return null;
	const part = (x) => (x ? x.split(":") : []);
	const a = part(halves[0]), b = halves.length === 2 ? part(halves[1]) : [];
	const fill = halves.length === 2 ? 8 - a.length - b.length : 0;
	if (fill < 0 || (halves.length === 1 && a.length !== 8)) return null;
	const g = [...a, ...Array(fill).fill("0"), ...b];
	if (g.length !== 8 || !g.every((x) => /^[0-9a-f]{1,4}$/i.test(x))) return null;
	return g.map((x) => parseInt(x, 16));
}

/**
 * Is this IPv6 literal (without brackets) refused? Anything in ::/16 (unspecified, loopback, IPv4-mapped and -compatible
 * forms), unique-local fc00::/7, link-local fe80::/10, the old site-local fec0::/10, multicast, the local-use NAT64 prefix,
 * and the well-known NAT64 (64:ff9b::/96) and 6to4 (2002::/16) forms whose embedded IPv4 address is refused. An address
 * that does not parse is refused too.
 */
function blockedV6(s) {
	const g = v6Groups(s);
	if (!g) return true;
	if (g[0] === 0 || (g[0] & 0xfe00) === 0xfc00 || (g[0] & 0xffc0) === 0xfe80 || (g[0] & 0xffc0) === 0xfec0 || (g[0] & 0xff00) === 0xff00) return true;
	if (g[0] === 0x64 && g[1] === 0xff9b) return g[2] === 1 || blockedV4(g[6] >> 8, g[6] & 255, g[7] >> 8, g[7] & 255);
	if (g[0] === 0x2002) return blockedV4(g[1] >> 8, g[1] & 255, g[2] >> 8, g[2] & 255);
	return false;
}

/**
 * The href a console link may use for `url`, or null when it must stay text. The rule (spec 5.3, Task 12):
 *  - the raw text starts with http:// or https:// (any case) and holds no control, format or space character and no
 *    backslash, and its authority holds no "@" (no user info, not even an empty one);
 *  - it parses as a URL; then every decision uses the PARSED host, so the numeric, octal, hex, full-width and
 *    percent-encoded spellings of a refused address are refused too;
 *  - the host is not the broker's origin, not a single label, not localhost or *.localhost, *.local, *.internal, *.lan,
 *    *.home.arpa (one trailing dot ignored; any other empty label refused), not a refused IPv4 or IPv6 literal;
 *  - lead's ruling T12-a: no non-ASCII character and no "%" in the raw host and no label of the parsed host starting "xn--" (an
 *    internationalised or look-alike name stays text, never a link).
 * The result is the canonical href (look-alike Unicode hosts as xn--, scheme and host lower-case); the renderer shows
 * exactly that string as the link's text, so what a reader sees is what opens.
 */
export function linkTarget(url) {
	if (typeof url !== "string" || url.length > MAX_URL || BAD_URL_CHARS.test(url)) return null;
	const m = /^https?:\/\/([^/?#]*)/i.exec(url);
	// "%" too (fix round 2, lead's ruling): a percent-encoded host may decode to non-ASCII (full-width letters fold to ASCII).
	if (!m || !m[1] || m[1].includes("@") || m[1].includes("%") || /[^\x21-\x7e]/.test(m[1])) return null;
	let u;
	try { u = new URL(url); } catch { return null; }
	if ((u.protocol !== "http:" && u.protocol !== "https:") || u.username || u.password || u.origin === BROKER_ORIGIN) return null;
	let host = u.hostname;
	if (!host || u.href.length > MAX_URL * 3) return null;
	if (host.startsWith("[")) return blockedV6(host.slice(1, -1)) ? null : u.href;
	if (host.endsWith(".")) host = host.slice(0, -1);
	const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
	if (v4) return blockedV4(+v4[1], +v4[2], +v4[3], +v4[4]) ? null : u.href;
	// An empty label ("intranet..", ".intranet", "a..b") would slip past the single-label and local-name tests: refuse it.
	if (!host.includes(".") || host.split(".").some((x) => !x || x.startsWith("xn--")) || LOCAL_NAME.test(host)) return null;
	// The last label of a name is never all digits (the parser would have read the host as IPv4): refuse anything odd.
	if (/^\d+$/.test(host.slice(host.lastIndexOf(".") + 1))) return null;
	return u.href;
}

// ============================================================================================================================
// Blocks
// ============================================================================================================================
//
// Block = { type: "p", inl } | { type: "h", level: 3 | 4, inl } | { type: "list", ordered, start, items: [{ task, blocks }] }
//       | { type: "table", align: ("left" | "center" | "right" | null)[], head: inl[], rows: inl[][] }
//       | { type: "quote", blocks } | { type: "code", info, lang, text, closed } | { type: "hr" }
// Inline = { t: "text", v } | { t: "code", v } | { t: "strong" | "em" | "del", c: Inline[] } | { t: "link", href, label }
//        | { t: "plan", id } | { t: "memory", id } | { t: "find", name }
// (label null for a bare URL; a link node exists only when linkTarget accepted the URL. Task 13: the plan brief wrote these
// nodes as { type: … }; they use the tree's existing key `t`. A find node FOLLOWS the name's text node: the name stays text.)

const isBlank = (l) => !/\S/.test(l);
const indentOf = (l) => { let n = 0; while (n < l.length && l.charCodeAt(n) === 32) n++; return n; };
const FENCE = /^( {0,3})(`{3,}|~{3,})(.*)$/;
const HEADING = /^ {0,3}(#{1,6})(?:[ \t]|$)/;
const QUOTE = /^ {0,3}>/;
const ITEM = /^( {0,3})([-*+]|\d{1,9}[.)])([ \t]+|$)/;
const HR = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;

/** A list item's marker on this line: { ordered, num, width (marker + spaces, the content's indent), rest } or null. */
function matchItem(l) {
	const m = ITEM.exec(l);
	if (!m) return null;
	const ordered = /\d/.test(m[2]);
	let spaces = m[3].length;
	const rest = l.slice(m[0].length);
	if (spaces > 4 || !rest) spaces = 1; // CommonMark: an item that starts with indented code, or an empty item, takes one space
	return { ordered, num: ordered ? parseInt(m[2], 10) : null, width: m[1].length + m[2].length + spaces, rest: m[3].length > 4 ? l.slice(m[1].length + m[2].length + 1) : rest };
}

/** A fence opener: { indent, ch, len, info } or null (a backtick fence's info string may not hold a backtick). */
function matchFence(l) {
	const m = FENCE.exec(l);
	if (!m || (m[2][0] === "`" && m[3].includes("`"))) return null;
	return { indent: m[1].length, ch: m[2][0], len: m[2].length, info: m[3].trim() };
}

/** The cells of a table row: split on "|" outside code spans and not escaped; the outer pipes dropped. */
function splitRow(l) {
	let s = l.trim();
	if (s.startsWith("|")) s = s.slice(1);
	if (s.endsWith("|") && !s.endsWith("\\|")) s = s.slice(0, -1);
	const cells = [];
	let cur = "", tick = 0;
	for (let i = 0; i < s.length; i++) {
		const c = s[i];
		if (c === "\\" && s[i + 1] === "|") { cur += "|"; i++; continue; }
		if (c === "`") { let k = 1; while (s[i + k] === "`") k++; tick = tick === 0 ? k : tick === k ? 0 : tick; cur += s.slice(i, i + k); i += k - 1; continue; }
		if (c === "|" && tick === 0) { cells.push(cur.trim()); cur = ""; continue; }
		cur += c;
	}
	cells.push(cur.trim());
	return cells;
}

/** The alignment row under a table head ("|:--|:-:|--:|"), as alignments, or null when the line is not one. */
function delimRow(l) {
	if (!l.includes("-")) return null;
	const cells = splitRow(l);
	const out = [];
	for (const c of cells) {
		if (!/^:?-+:?$/.test(c)) return null;
		out.push(c.startsWith(":") && c.endsWith(":") ? "center" : c.endsWith(":") ? "right" : c.startsWith(":") ? "left" : null);
	}
	return out;
}

/** Does this line start a table (it holds a pipe, and the next line is an alignment row with as many cells)? */
function tableStart(lines, i) {
	const l = lines[i];
	if (!l.includes("|") || i + 1 >= lines.length) return null;
	const align = delimRow(lines[i + 1]);
	if (!align || align.length > 64) return null;
	const head = splitRow(l);
	return head.length === align.length ? { head, align } : null;
}

/** Does this line start a block other than a paragraph (so it ends the paragraph before it)? */
function startsBlock(lines, i, containers) {
	const l = lines[i];
	return !!(matchFence(l) || HEADING.test(l) || HR.test(l) || (containers && (QUOTE.test(l) || matchItem(l))) || tableStart(lines, i));
}

/**
 * Parse model text into blocks (pure; see the Block shape above). `ctx.vmNames` (a Set or array of the CURRENT fleet's names;
 * absent = none) turns on the find nodes; plan and memory nodes are always made (the renderer shows them as plain text unless
 * its context has the hook). Everything counted "per entry" (CHIP_CAP, a name's first occurrence) is counted per call.
 */
export function parseRich(src, ctx = {}) {
	const lines = String(src ?? "").replace(/\r\n?/g, "\n").split("\n")
		.map((l) => (l.startsWith("\t") || l.startsWith(" \t") ? l.replace(/^[ \t]+/, (w) => w.replace(/\t/g, "    ")) : l));
	const outer = scan;
	scan = { chips: 0, seen: new Set(), ...nameMatcher(ctx?.vmNames) };
	try { return parseBlocks(lines, 0); }
	finally { scan = outer; }
}

// The parse in progress (set by parseRich for its synchronous run, like the renderer's budget): id chips made so far, the
// names already given a find node, and the name matcher (first: first character → the names starting with it, longest
// first, so most positions cost one Map look-up and a name that is a prefix of another is tried after the longer one).
let scan = null;
/** The longest fleet name considered (anything longer stays text): bounds the matcher. */
const MAX_NAME = 128;
function nameMatcher(vmNames) {
	const list = vmNames && typeof vmNames[Symbol.iterator] === "function"
		? [...new Set([...vmNames].filter((n) => typeof n === "string" && n.length > 0 && n.length <= MAX_NAME && /\S/.test(n)))] : [];
	if (!list.length) return { first: null };
	list.sort((a, b) => b.length - a.length);
	const first = new Map();
	for (const n of list) { if (!first.has(n[0])) first.set(n[0], []); first.get(n[0]).push(n); }
	return { first };
}
// Whole-word rules for ids and names (Task 13). A word is letters, digits, "_" and "-" (VM names hold hyphens). An id or name
// starts a word only after a non-word character that is not "/", ".", "@" or a backslash (a path, a domain, an address), and
// ends one only before a non-word character other than "/", "@" or a backslash, and never before a "." that runs on into a
// word ("m12." ends a sentence; "m12.5" and "db-01.example.net" are something else).
const WORD_CH = /[\p{L}\p{N}_-]/u;
const isWordCh = (c) => c !== undefined && WORD_CH.test(c);
const startsWord = (s, i) => { const p = s[i - 1]; return p === undefined || (!isWordCh(p) && p !== "/" && p !== "." && p !== "@" && p !== "\\"); };
const endsWord = (s, j) => { const c = s[j]; if (c === undefined) return true; if (isWordCh(c) || c === "/" || c === "@" || c === "\\") return false; return !(c === "." && isWordCh(s[j + 1])); };
const PLAN_AT = /p-[a-z0-9]{10,40}/y, MEMORY_AT = /m[1-9]\d{0,5}/y;
/** The id or fleet name starting at s[i] as a whole word: { kind: "plan" | "memory" | "name", v } or null. */
function wordAt(s, i) {
	const c = s[i];
	if (!startsWord(s, i)) return null;
	for (const [kind, re, ok] of [["plan", PLAN_AT, PLAN_ID_RE], ["memory", MEMORY_AT, MEMORY_ID_RE]]) {
		if (c !== kind[0] || scan.chips >= CHIP_CAP) continue;
		re.lastIndex = i;
		const m = re.exec(s);
		if (m && endsWord(s, i + m[0].length) && ok.test(m[0])) return { kind, v: m[0] };
	}
	for (const n of scan.first?.get(c) ?? []) if (s.startsWith(n, i) && endsWord(s, i + n.length)) return { kind: "name", v: n };
	return null;
}

/** Blocks of these lines at container depth `depth` (lists and quotes are recognised only below MAX_DEPTH). */
function parseBlocks(lines, depth) {
	const out = [];
	const containers = depth < MAX_DEPTH;
	const n = lines.length;
	let i = 0;
	while (i < n) {
		const l = lines[i];
		if (isBlank(l)) { i++; continue; }
		const f = matchFence(l);
		if (f) {
			const body = [];
			let closed = false;
			i++;
			for (; i < n; i++) {
				const c = lines[i];
				const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(c);
				if (close && close[1][0] === f.ch && close[1].length >= f.len) { closed = true; i++; break; }
				body.push(f.indent ? c.slice(Math.min(f.indent, indentOf(c))) : c);
			}
			out.push({ type: "code", info: f.info, lang: langOf(f.info), text: body.join("\n"), closed });
			continue;
		}
		if (HR.test(l)) { out.push({ type: "hr" }); i++; continue; }
		const hm = HEADING.exec(l);
		if (hm) { out.push({ type: "h", level: hm[1].length <= 2 ? 3 : 4, inl: parseInline(headingText(l.slice(l.indexOf("#") + hm[1].length)), 0, BIDI.test(l) ? NO_LINKS : null) }); i++; continue; }
		if (containers && QUOTE.test(l)) {
			const inner = [];
			while (i < n && QUOTE.test(lines[i])) { const q = lines[i]; const at = q.indexOf(">") + 1; inner.push(q[at] === " " ? q.slice(at + 1) : q.slice(at)); i++; }
			out.push({ type: "quote", blocks: parseBlocks(inner, depth + 1) });
			continue;
		}
		if (containers && matchItem(l)) { i = parseList(lines, i, depth, out); continue; }
		const t = tableStart(lines, i);
		if (t) {
			// The head is parsed before the rows (a name's first occurrence, and the chip cap, count in reading order).
			const headGate = BIDI.test(lines[i]) ? NO_LINKS : null;
			const head = t.head.map((c) => parseInline(c, 0, headGate));
			i += 2;
			const rows = [];
			while (i < n && !isBlank(lines[i]) && lines[i].includes("|") && !startsBlock(lines, i, containers)) {
				const row = lines[i++];
				const cells = splitRow(row).slice(0, t.head.length);
				while (cells.length < t.head.length) cells.push("");
				const gate = BIDI.test(row) ? NO_LINKS : null; // a bidi control anywhere in the row's line: no link in it
				rows.push(cells.map((c) => parseInline(c, 0, gate)));
			}
			out.push({ type: "table", align: t.align, head, rows });
			continue;
		}
		// A paragraph: this line and every following non-blank line that does not start another block.
		const para = [l.trim()];
		i++;
		while (i < n && !isBlank(lines[i]) && !startsBlock(lines, i, containers)) para.push(lines[i++].trim());
		const ptext = para.join("\n");
		out.push({ type: "p", inl: parseInline(ptext, 0, lineGate(ptext)) });
	}
	return out;
}

/** A heading's text: trimmed, with an optional closing run of "#" removed (written without a regex over spaces). */
function headingText(s) {
	let t = s.trim();
	let e = t.length;
	while (e > 0 && t[e - 1] === "#") e--;
	if (e < t.length && (e === 0 || t[e - 1] === " " || t[e - 1] === "\t")) t = t.slice(0, e).trim();
	return t;
}

/** A task marker at the start of an item's first line: [x] / [X] done, [ ] open. */
function taskOf(first) {
	const m = /^\[([ xX])\](?:[ \t]+|$)/.exec(first);
	return m ? { task: m[1] === " " ? "open" : "done", rest: first.slice(m[0].length) } : { task: null, rest: first };
}

/**
 * One list starting at lines[i] (at container depth `depth`: the list itself is level depth + 1). Pushes the list block
 * onto `out` and returns the index after it. An item's content is every following line indented at least to its
 * content column (blank lines inside included when more indented content follows), plus lazy continuation lines of its
 * paragraph. At the deepest level (MAX_DEPTH) item content is not parsed for further containers: every nested item line
 * becomes a further item of this list ("deeper flattens"), so no depth of input costs more than one pass at this level.
 */
function parseList(lines, i, depth, out) {
	const n = lines.length;
	const first = matchItem(lines[i]);
	const list = { type: "list", ordered: first.ordered, start: first.ordered ? first.num : null, items: [] };
	const deepest = depth + 1 >= MAX_DEPTH;
	while (i < n) {
		const m = matchItem(lines[i]);
		if (!m || m.ordered !== first.ordered) break;
		const body = [m.rest];
		i++;
		while (i < n) {
			const l = lines[i];
			if (isBlank(l)) {
				let j = i;
				while (j < n && isBlank(lines[j])) j++;
				if (j < n && indentOf(lines[j]) >= m.width) { for (; i < j; i++) body.push(""); continue; }
				break;
			}
			if (indentOf(l) >= m.width) { body.push(l.slice(m.width)); i++; continue; }
			if (matchItem(l) || isBlank(body[body.length - 1]) || startsBlock(lines, i, true)) break;
			body.push(l.trim()); // lazy continuation of the item's paragraph
			i++;
		}
		if (deepest) for (const seg of flatten(body)) list.items.push(seg);
		else { const t = taskOf(body[0]); body[0] = t.rest; list.items.push({ task: t.task, blocks: parseBlocks(body, depth + 1) }); }
		// Blank lines between items keep the list going when another item of the same kind follows.
		let j = i;
		while (j < n && isBlank(lines[j])) j++;
		if (j > i && j < n && matchItem(lines[j])?.ordered === first.ordered) i = j;
	}
	out.push(list);
	return i;
}

/** An item's lines at the deepest level, cut into items at every nested item marker (any indentation); no containers. */
function flatten(body) {
	const items = [];
	let cur = null;
	const close = () => { if (cur) { const t = taskOf(cur[0]); cur[0] = t.rest; items.push({ task: t.task, blocks: parseBlocks(cur, MAX_DEPTH) }); } };
	for (let k = 0; k < body.length; k++) {
		const trimmed = body[k].trimStart();
		const m = k > 0 ? matchItem(trimmed) : null;
		if (m) { close(); cur = [m.rest]; } else if (cur) cur.push(trimmed); else cur = [body[k]];
	}
	close();
	return items;
}

// ============================================================================================================================
// Inline
// ============================================================================================================================

const PUNCT = "!\"#$%&'()*+,-./:;<=>?@[\\]^_`{|}~";
const isWord = (c) => c !== undefined && /[\p{L}\p{N}]/u.test(c);
const isSpace = (c) => c === undefined || /\s/.test(c);

/** For each "[" (or "(") the index of its matching "]" (or ")"), -1 when unmatched. One pass, escapes skipped. */
function matchTable(s, open, close) {
	const t = new Int32Array(s.length).fill(-1);
	const stack = [];
	for (let i = 0; i < s.length; i++) {
		const c = s[i];
		if (c === "\\") { i++; continue; }
		if (c === open) stack.push(i);
		else if (c === close && stack.length) t[stack.pop()] = i;
	}
	return t;
}

/** Sorted positions where delimiter `d` may CLOSE an emphasis (not after a space; "_" not inside a word). */
function closers(s, d) {
	const out = [];
	for (let p = s.indexOf(d, 1); p !== -1; p = s.indexOf(d, p + 1)) {
		if (isSpace(s[p - 1]) || s[p - 1] === "\\") continue;
		// "_" closes only before a space, the end or punctuation other than "_", and a single "_" never next to another:
		// identifiers (snake_case, window.__x, __init__ inside a word) keep every underscore as text.
		if (d[0] === "_" && (isWord(s[p + d.length]) || s[p + d.length] === "_" || (d.length === 1 && s[p - 1] === "_"))) continue;
		out.push(p);
	}
	return out;
}
/** The first value in sorted `arr` at or after `min`, or -1 (binary search). */
function firstFrom(arr, min) {
	let lo = 0, hi = arr.length;
	while (lo < hi) { const mid = (lo + hi) >> 1; if (arr[mid] < min) lo = mid + 1; else hi = mid; }
	return lo < arr.length ? arr[lo] : -1;
}

/** A link gate that refuses every position (a heading or table row whose line holds a bidi control). */
const NO_LINKS = () => false;
/**
 * The link gate of a multi-line text: (from, to = from) -> may a link spanning positions from..to be made? False when ANY
 * line from the one holding `from` to the one holding `to` holds a bidi control (fix round 2: a labelled link may cross
 * lines, and its "]( … )" line counts as much as its "[" line). Null (no gate) when the text holds no control. Line starts
 * and a running count of bad lines are built once; each look-up is two binary searches.
 */
function lineGate(s) {
	if (!BIDI.test(s)) return null;
	const starts = [0];
	for (let k = s.indexOf("\n"); k !== -1; k = s.indexOf("\n", k + 1)) starts.push(k + 1);
	const badBefore = [0]; // badBefore[j] = number of bad lines among lines 0..j-1
	for (let j = 0; j < starts.length; j++) badBefore.push(badBefore[j] + (BIDI.test(s.slice(starts[j], j + 1 < starts.length ? starts[j + 1] : s.length)) ? 1 : 0));
	const lineOf = (pos) => { let lo = 0, hi = starts.length - 1; while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (starts[mid] <= pos) lo = mid; else hi = mid - 1; } return lo; };
	return (from, to = from) => { const a = lineOf(from), b = lineOf(Math.max(from, to)); return badBefore[b + 1] - badBefore[a] === 0; };
}

/** Inline nodes of one text (a paragraph, a heading, a cell). `depth` counts emphasis nesting. `gate` (or null = always)
 *  says whether a link covering positions from..to of `s` may be made (bidi rule, review C1). */
function parseInline(s, depth, gate = null) {
	const out = [];
	let buf = "";
	const text = (v) => { buf += v; };
	const flush = () => { if (buf) { out.push({ t: "text", v: buf }); buf = ""; } };
	const n = s.length;
	let brk = null, par = null; // bracket and parenthesis tables, built on first need
	const cl = new Map(); // delimiter → sorted closer positions, built on first need
	const failedTicks = new Set(); // backtick run lengths with no closer left
	const emph = depth < MAX_INLINE;
	let i = 0;
	while (i < n) {
		const c = s[i];
		if (c === "\\" && i + 1 < n && PUNCT.includes(s[i + 1])) { text(s[i + 1]); i += 2; continue; }
		if (c === "`") {
			let k = 1;
			while (s[i + k] === "`") k++;
			const run = "`".repeat(k);
			let end = -1;
			if (!failedTicks.has(k)) {
				for (let p = s.indexOf(run, i + k); p !== -1; p = s.indexOf(run, p + 1)) {
					let q = p + k;
					if (s[q] !== "`" && s[p - 1] !== "`") { end = p; break; }
					while (s[q] === "`") q++;
					p = q - 1;
				}
				if (end === -1) failedTicks.add(k);
			}
			if (end === -1) { text(run); i += k; continue; }
			let v = s.slice(i + k, end).replace(/\n/g, " ");
			if (v.length > 2 && v[0] === " " && v[v.length - 1] === " " && /\S/.test(v)) v = v.slice(1, -1);
			flush(); out.push({ t: "code", v }); i = end + k; continue;
		}
		if (c === "!" && s[i + 1] === "[") {
			// An image is never fetched and never a link: the whole ![alt](url) stays text, URL included.
			brk ??= matchTable(s, "[", "]"); par ??= matchTable(s, "(", ")");
			const b = brk[i + 1];
			if (b !== -1 && s[b + 1] === "(" && par[b + 1] !== -1) { text(s.slice(i, par[b + 1] + 1)); i = par[b + 1] + 1; continue; }
			text(c); i++; continue;
		}
		if (c === "[") {
			brk ??= matchTable(s, "[", "]"); par ??= matchTable(s, "(", ")");
			const b = brk[i];
			const pc = b !== -1 && s[b + 1] === "(" ? par[b + 1] : -1;
			if (pc !== -1) {
				const raw = s.slice(i, pc + 1);
				const url = s.slice(b + 2, pc).trim();
				const label = s.slice(i + 1, b);
				const href = /\s/.test(url) || BIDI.test(label) || (gate && !gate(i, pc)) ? null : linkTarget(url);
				if (href) { flush(); out.push({ t: "link", href, label }); } else text(raw);
				i = pc + 1; continue;
			}
			text(c); i++; continue;
		}
		if ((c === "h" || c === "H") && !isWord(s[i - 1]) && /^https?:\/\//i.test(s.slice(i, i + 8))) {
			let j = i;
			while (j < n && !isSpace(s[j]) && s[j] !== "<" && s[j] !== ">" && s[j] !== "\"" && s[j] !== "`") j++;
			let opens = 0, closes = 0;
			for (let k = i; k < j; k++) { if (s[k] === "(") opens++; else if (s[k] === ")") closes++; }
			// Trailing punctuation and an unbalanced closing parenthesis stay outside the link.
			for (;;) {
				const last = s[j - 1];
				if (".,;:!?".includes(last)) { j--; continue; }
				if (last === ")" && closes > opens) { j--; closes--; continue; }
				break;
			}
			const raw = s.slice(i, j);
			const href = gate && !gate(i, j - 1) ? null : linkTarget(raw);
			if (href) { flush(); out.push({ t: "link", href, label: null }); } else text(raw);
			i = j; continue;
		}
		// Task 13: an immutable id (a chip) or a current fleet name (followed by a find node, once per entry) as a whole word. Code,
		// images, links and URLs were consumed whole above, so none of them ever holds one.
		if (scan && (c === "p" || c === "m" || scan.first?.has(c))) {
			const w = wordAt(s, i);
			if (w) {
				if (w.kind === "name") {
					text(w.v);
					if (!scan.seen.has(w.v)) { scan.seen.add(w.v); flush(); out.push({ t: "find", name: w.v }); }
				} else { scan.chips++; flush(); out.push({ t: w.kind, id: w.v }); }
				i += w.v.length; continue;
			}
		}
		if (emph && (c === "*" || c === "_" || c === "~")) {
			const two = s[i + 1] === c;
			if (c === "~" && !two) { text(c); i++; continue; }
			const d = two ? c + c : c;
			// "_" opens only at the start, after a space or an opening bracket or quote (never inside a word or after ".").
			const opener = !isSpace(s[i + d.length]) && !(c === "_" && !(isSpace(s[i - 1]) || "([{\"'".includes(s[i - 1])));
			if (opener) {
				if (!cl.has(d)) cl.set(d, closers(s, d));
				const p = firstFrom(cl.get(d), i + d.length + 1);
				if (p !== -1) {
					flush();
					const off = i + d.length;
					out.push({ t: c === "~" ? "del" : two ? "strong" : "em", c: parseInline(s.slice(off, p), depth + 1, gate && ((q, r = q) => gate(off + q, off + r))) });
					i = p + d.length; continue;
				}
			}
			text(two && c !== "~" ? c : d); i += two && c !== "~" ? 1 : d.length; continue;
		}
		text(c); i++;
	}
	flush();
	return out;
}

// ============================================================================================================================
// Rendering
// ============================================================================================================================

/**
 * Build DOM for model text. ctx (RichCtx; chat.js fills it; every member optional, absent = inert):
 *   { vmNames: Set<string>, onFind(name), onPlan(id), onMemory(id), chart(spec, raw): HTMLElement, streaming: boolean }
 * `chart`: a ```chart fence whose text is JSON is handed to it (parsed spec and the raw text), and the element it returns is
 * shown; no hook, a throw, a non-element or text that is not JSON shows the fence as code.
 * `onPlan` / `onMemory` (Task 13): a plan or memory id becomes a button.rt-chip (data-kind, data-ref; its text is the id) whose
 * click calls the hook with the id, re-checked against PLAN_ID_RE / MEMORY_ID_RE here; without the hook the id is plain text.
 * `vmNames` + `onFind`: after a name's first occurrence a button.rt-find ("find <name>", data-name) calls onFind(name); the
 * name must be in vmNames again at render, and without onFind nothing is added. The hooks decide what a click does; this
 * module only guarantees that a VM name never becomes a chip and that every control is labelled with what it is.
 * `streaming: true` marks a partial still being written (the activity strip, lead's ruling T12-b): an open fence is
 * normal there, so the "not closed" note is left out. Returns a DocumentFragment of the fixed element set (see the header).
 */
/** The context for streamed partials (activity.js): no hooks (charts stay code, no chips) and no "not closed" note. */
export const INERT_CTX = Object.freeze({ streaming: true });
/**
 * One line of untrusted text for a plain text node (final review D6, SEC-3): control characters become spaces, and each run of
 * bidi controls becomes its visible escape ("<U+202E>", bidiLabel), as rich text shows them (ruling T12-c). The review strip, the
 * tray's note and the activity strip use it; set the result with textContent (or as a title), never as markup.
 * @param {unknown} s  @returns {string}
 */
export function plainLine(s) { return String(s ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(BIDI_RUNS, (run) => bidiLabel(run)); }

export function renderRich(src, ctx = {}) {
	const frag = document.createDocumentFragment();
	// spans made so far in this message (SPAN_BUDGET), bidi escape spans (BIDI_SPAN_CAP), bidi controls dropped past the cap
	const st = { spans: 0, bidi: 0, dropped: 0, chips: 0 };
	const outer = budget;
	budget = st;
	try { for (const b of parseRich(src, ctx ?? {})) frag.append(renderBlock(b, ctx ?? {}, st)); }
	finally { budget = outer; }
	if (st.dropped) {
		const note = el("div", "rt-note rt-bidi-note");
		note.append(document.createTextNode(`${st.dropped} more direction-control character${st.dropped === 1 ? " was" : "s were"} removed`));
		frag.append(note);
	}
	return frag;
}

function el(tag, cls) { const e = document.createElement(tag); if (cls) e.className = cls; return e; }
/** At most this many bidi escape spans per message (each also counts against SPAN_BUDGET). Past it the remaining controls
 *  are DROPPED (never drawn, raw or escaped) and one note at the message's end counts them (fix round 3, lead's ruling:
 *  escapes merged as plain text made Chrome's layout take 10-19 s on 200 KB). Link decisions are made on the parsed text,
 *  so a dropped control still blocks a link on its line range. */
export const BIDI_SPAN_CAP = 2000;
const LANGLE = String.fromCharCode(0x27e8), RANGLE = String.fromCharCode(0x27e9), TIMES = String.fromCharCode(0xd7);
// The message being rendered (set by renderRich for its synchronous run): its span count and bidi escape count.
let budget = null;

/** The visible escape of a RUN of bidi controls: "<U+202E>" for one, "<U+202E x200>" for a run of one kind, and for a mixed
 *  run its groups in order ("<U+202E x2 U+2066>"), at most 8 groups, then "... N in all". Never a raw control. */
function bidiLabel(run) {
	const groups = [];
	for (let k = 0; k < run.length && groups.length <= 8; ) {
		let e = k + 1;
		while (e < run.length && run[e] === run[k]) e++;
		groups.push(`U+${run.charCodeAt(k).toString(16).toUpperCase().padStart(4, "0")}${e - k > 1 ? ` ${TIMES}${e - k}` : ""}`);
		k = e;
	}
	const more = groups.length > 8 ? ` \u2026 ${run.length} in all` : "";
	return `${LANGLE}${groups.slice(0, 8).join(" ")}${more}${RANGLE}`;
}

/** Text for the page: a plain text node, or (when it holds bidi controls) text with each RUN of controls replaced by a
 *  visible escape in a span.rt-bidi while the message's caps allow; past them the run is dropped and counted for the
 *  message's closing note. No raw control ever reaches the screen (review C1). */
function txt(v) {
	if (!BIDI.test(v)) return document.createTextNode(v);
	const frag = document.createDocumentFragment();
	let at = 0, pending = "";
	for (const m of v.matchAll(BIDI_RUNS)) {
		pending += v.slice(at, m.index);
		at = m.index + m[0].length;
		if (budget && (budget.bidi >= BIDI_SPAN_CAP || budget.spans >= SPAN_BUDGET)) { budget.dropped += m[0].length; continue; }
		if (pending) { frag.append(document.createTextNode(pending)); pending = ""; }
		const esc = el("span", "rt-bidi");
		esc.append(document.createTextNode(bidiLabel(m[0])));
		frag.append(esc);
		if (budget) { budget.bidi++; budget.spans++; }
	}
	pending += v.slice(at);
	if (pending) frag.append(document.createTextNode(pending));
	return frag;
}

function renderBlock(b, ctx, st) {
	switch (b.type) {
		case "p": return inlineInto(el("p"), b.inl, ctx);
		case "h": return inlineInto(el(b.level === 3 ? "h3" : "h4"), b.inl, ctx);
		case "hr": return el("hr");
		case "quote": { const q = el("blockquote"); for (const x of b.blocks) q.append(renderBlock(x, ctx, st)); return q; }
		case "list": {
			const l = el(b.ordered ? "ol" : "ul");
			if (b.ordered && b.start !== 1 && Number.isInteger(b.start)) l.setAttribute("start", String(b.start));
			for (const item of b.items) {
				const li = el("li");
				if (item.task) {
					const box = el("input", `task ${item.task}`);
					box.type = "checkbox"; box.disabled = true;
					if (item.task === "done") box.setAttribute("checked", "");
					box.setAttribute("aria-label", item.task === "done" ? "done" : "to do");
					li.append(box);
				}
				// A tight item (one paragraph, perhaps followed by nested lists) puts its text straight into the li.
				let rest = item.blocks;
				if (rest[0]?.type === "p") { inlineInto(li, rest[0].inl, ctx); rest = rest.slice(1); }
				for (const x of rest) li.append(renderBlock(x, ctx, st));
				l.append(li);
			}
			return l;
		}
		case "table": {
			const wrap = el("div", "rt-table");
			const t = el("table");
			const cell = (tag, inl, k) => inlineInto(el(tag, b.align[k] ? `al-${b.align[k]}` : null), inl, ctx);
			const thead = el("thead"), hr = el("tr");
			b.head.forEach((inl, k) => hr.append(cell("th", inl, k)));
			thead.append(hr);
			const tbody = el("tbody");
			for (const row of b.rows) { const tr = el("tr"); row.forEach((inl, k) => tr.append(cell("td", inl, k))); tbody.append(tr); }
			t.append(thead, tbody);
			wrap.append(t);
			return wrap;
		}
		case "code": {
			// Ruling IA-1: the chart hook runs only for a CLOSED fence whose info string is exactly "chart" (case-sensitive; trailing
			// whitespace allowed, nothing else). An unclosed fence (still streaming, or never closed), "Chart", "CHART" or "chart foo"
			// are ordinary code blocks, so a half-written or oddly labelled entry can never draw a chart.
			if (b.closed && b.info.trim() === "chart" && typeof ctx.chart === "function") {
				try {
					const drawn = ctx.chart(JSON.parse(b.text), b.text);
					if (drawn && drawn.nodeType === 1) return drawn;
				} catch { /* not JSON, or the hook failed: show the fence as code */ }
			}
			return renderCode(b, st, ctx);
		}
		default: return txt("");
	}
}

/** An id chip (Task 13): a button whose text is the id and whose click hands the id to the context's hook. */
function chip(kind, id, hook, title) {
	const b = el("button", "rt-chip");
	b.type = "button";
	b.dataset.kind = kind; b.dataset.ref = id; // (not data-id: transcript entries are [data-id], and selectors count them)
	b.title = title;
	b.append(txt(id));
	b.addEventListener("click", (ev) => { ev.preventDefault(); hook(id); });
	return b;
}

/** Append inline nodes to `parent` (text nodes and the fixed inline elements only); returns parent. */
function inlineInto(parent, inl, ctx = {}) {
	for (const node of inl) {
		if (node.t === "text") parent.append(txt(node.v));
		else if (node.t === "code") { const c = el("code"); c.append(txt(node.v)); parent.append(c); }
		else if (node.t === "link") {
			const href = linkTarget(node.href); // checked again: the renderer never trusts a tree it did not just parse
			if (node.label !== null) parent.append(txt(`${node.label} `));
			if (!href) { parent.append(txt(node.href)); continue; }
			const a = el("a");
			a.setAttribute("href", href);
			a.setAttribute("target", "_blank");
			a.setAttribute("rel", "noopener noreferrer");
			a.append(txt(href));
			parent.append(a);
		} else if (node.t === "plan" || node.t === "memory") {
			// Re-checked here (the renderer never trusts a tree it did not just parse): the shape, the hook, the message's cap.
			const plan = node.t === "plan", id = String(node.id ?? ""), hook = plan ? ctx.onPlan : ctx.onMemory;
			const ok = (plan ? PLAN_ID_RE : MEMORY_ID_RE).test(id) && typeof hook === "function" && (!budget || budget.chips < CHIP_CAP);
			if (!ok) { parent.append(txt(id)); continue; }
			if (budget) budget.chips++;
			parent.append(chip(node.t, id, hook, plan ? `open ${id} in the reviews tray (the current broker record)` : `open memory entry ${id}`));
		} else if (node.t === "find") {
			// A labelled search, never a selection: the name's own text is already on the page (the node follows it).
			const name = String(node.name ?? "");
			if (typeof ctx.onFind !== "function" || typeof ctx.vmNames?.has !== "function" || !ctx.vmNames.has(name)) continue;
			const b = el("button", "rt-find");
			b.type = "button";
			b.dataset.name = name;
			b.setAttribute("aria-label", `find ${name} in the fleet search`);
			b.title = `type ${name} into the fleet search (selects nothing)`;
			b.append(txt(`find ${name}`));
			const onFind = ctx.onFind;
			b.addEventListener("click", (ev) => { ev.preventDefault(); onFind(name); });
			parent.append(b);
		} else if (node.t === "strong" || node.t === "em" || node.t === "del") parent.append(inlineInto(el(node.t), node.c, ctx));
	}
	return parent;
}

/** A code block: head (language label, copy, wrap), a line-number gutter past GUTTER_LINES lines, highlighted text. */
function renderCode(b, st, ctx) {
	const box = el("div", "rt-code");
	const head = el("div", "rt-code-head");
	const label = el("span", "rt-code-lang");
	label.append(txt(b.info.split(/\s/)[0].slice(0, 24) || "text"));
	const copy = el("button", "rt-copy");
	copy.type = "button";
	copy.append(txt("copy"));
	let timer = null;
	const say = (word) => { copy.textContent = word; clearTimeout(timer); timer = setTimeout(() => { copy.textContent = "copy"; }, 2000); };
	copy.addEventListener("click", () => {
		let p;
		try { p = navigator.clipboard.writeText(b.text); } catch { p = Promise.reject(new Error("no clipboard")); }
		Promise.resolve(p).then(() => say("copied"), () => say("copy failed"));
	});
	const wrapBtn = el("button", "rt-wrap");
	wrapBtn.type = "button";
	wrapBtn.setAttribute("aria-pressed", "false");
	wrapBtn.append(txt("wrap"));
	head.append(label, copy, wrapBtn);

	const body = el("div", "rt-code-body");
	let lines = 1;
	for (let k = b.text.indexOf("\n"); k !== -1; k = b.text.indexOf("\n", k + 1)) lines++;
	if (lines > GUTTER_LINES) {
		// One text node for every number: cheap at any length, and never part of a copied selection (CSS user-select).
		const gutter = el("div", "rt-lines");
		gutter.setAttribute("aria-hidden", "true");
		gutter.append(txt(Array.from({ length: lines }, (_, k) => k + 1).join("\n")));
		body.append(gutter);
	}
	const pre = el("pre");
	const code = el("code");
	const toks = b.lang && b.text.length <= HL_LIMIT ? tokenise(b.lang, b.text) : null;
	const spans = toks ? toks.reduce((k, x) => k + (x.c === null ? 0 : 1), 0) : 0;
	const plainWhy = !b.lang ? null : !toks ? "not highlighted: longer than 64 KB" : st.spans + spans > SPAN_BUDGET ? "not highlighted: this answer holds too much code" : null;
	if (toks && !plainWhy) {
		st.spans += spans;
		for (const tok of toks) {
			if (tok.c === null) code.append(txt(tok.t));
			else { const sp = el("span", `hl-${tok.c}`); sp.append(txt(tok.t)); code.append(sp); }
		}
	} else code.append(txt(b.text));
	pre.append(code);
	body.append(pre);
	wrapBtn.addEventListener("click", () => {
		const on = !pre.classList.contains("wrap");
		pre.classList.toggle("wrap", on);
		wrapBtn.setAttribute("aria-pressed", String(on));
	});
	box.append(head, body);
	if (plainWhy) { const note = el("div", "rt-note"); note.append(txt(plainWhy)); box.append(note); }
	if (!b.closed && !ctx.streaming) { const note = el("div", "rt-note"); note.append(txt("the code block was not closed")); box.append(note); }
	return box;
}
