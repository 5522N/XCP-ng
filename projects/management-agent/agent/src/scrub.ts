// scrub.ts: the agent's SECOND scrubbing pass (the broker does the first; PLAN.md "Secrets", point 3).
//
// The agent holds no vmh000 credential values, so it cannot redact exact values the way the broker does;
// it redacts secret-SHAPED text only. The patterns are the same as broker.ts SHAPES (kept in step by hand;
// a deliberate copy, because the container cannot import from the broker's folder). Value patterns never
// consume a backslash, so escaped quotes in JSON text are never split. JSON-encoded text is scrubbed with scrubJson
// (below), whose PEM pass never crosses from one JSON string into another (F21).
// The PEM marker is assembled from parts so this file never contains a literal key header.
const PK = "PRIV" + "ATE KEY";
// F05: the PEM private-key redaction is a one-pass scan (redactPem below), not one regex. The regex
// `BEGIN…-----[\s\S]*?-----END…` ran a lazy scan to the end of the text from EVERY BEGIN header that had no END
// after it, so text of key headers was quadratic (about 1 s per MiB here, 40 s for 3 MiB in the broker's copy).
// The scan redacts exactly the same spans: from each BEGIN header to the first END marker after it.
const PEM_BEGIN = new RegExp(`-----BEGIN [A-Z ]*${PK}-----`, "g");
const PEM_END = new RegExp(`-----END [A-Z ]*${PK}-----`, "g");
function redactPem(text: string): string {
	let out = "", pos = 0;
	for (;;) {
		PEM_BEGIN.lastIndex = pos;
		const b = PEM_BEGIN.exec(text);
		if (!b) break;
		PEM_END.lastIndex = b.index + b[0].length;
		const e = PEM_END.exec(text);
		// No END after this header: no later header can have one either, so the rest is left as it is (as before).
		if (!e) break;
		out += text.slice(pos, b.index) + "[REDACTED:private-key]";
		pos = e.index + e[0].length;
	}
	return pos === 0 ? text : out + text.slice(pos);
}
// JSON fields whose NAME says secret, matched in two steps: SECRET_FIELD_HEAD finds the head (the quote before the name
// up to the quote that opens the value), and stringValueEnd() walks the value by hand to its closing quote.
// F05: the keyword test is a lookahead, which V8 never re-enters once it has matched, and the name is then one plain
// run. The old form `"([^"\\]*(?:keyword)[^"\\]*)"` tried the rest of the pattern at every place the keyword occurs
// in the name, which is quadratic for a long quoted name made of a repeated keyword. Same matches: a name (no quote,
// no backslash) that contains a keyword.
// H27 (broker review N1) wrote the value unrolled, "[^"\\]*(?:\\.[^"\\]*)*", because the alternation "(?:[^"\\]|\\.)*"
// took one backtrack entry per character. F34 (2026-12-02, as in the broker's copy): the unrolled loop still took one
// entry per ESCAPE, so a value made almost wholly of escapes (about 7 MiB of "\a", which a patched guest can put in the
// failed-unit text the patching duty reads) overflowed V8's regexp stack and scrubbing threw (RangeError) instead of
// redacting. The hand walk uses no stack, is linear, and accepts exactly the values the expression did.
const SECRET_FIELD_HEAD = /"(?=[^"\\]*(?:passw(?:or)?d|passphrase|secret|token|api[_-]?key|private[_-]?key|credential))([^"\\]*)"\s*:\s*"/gi;
/** Walk a JSON-style string value whose body starts at `i` (just after its opening quote), as the old value expression
 *  did: any character but a quote or a backslash, or a backslash followed by any character except a line terminator
 *  (LF, CR, U+2028, U+2029: what "." refuses without the s flag). Returns the index of the closing quote, or -1 when
 *  there is none (the text ends first, or a backslash is followed by a line terminator or ends the text). */
function stringValueEnd(t: string, i: number): number {
	for (let j = i; j < t.length; j++) {
		const c = t.charCodeAt(j);
		if (c === 0x22) return j; // the closing quote
		if (c !== 0x5c) continue; // a plain character
		const d = j + 1 < t.length ? t.charCodeAt(j + 1) : -1;
		if (d === -1 || d === 0x0a || d === 0x0d || d === 0x2028 || d === 0x2029) return -1;
		j++; // skip the escaped character, whatever it is
	}
	return -1;
}
/** Redact every complete secret-named field to "name":"[REDACTED]", as the old global replace did. A head whose value
 *  does not close is left alone, and the search goes on from the character after its first quote (where the old
 *  expression tried again). Built by concatenation, so a "$" in a name is kept as "$1" kept it. */
function redactSecretFields(t: string): string {
	let out = "", pos = 0;
	SECRET_FIELD_HEAD.lastIndex = 0;
	for (let m: RegExpExecArray | null; (m = SECRET_FIELD_HEAD.exec(t)); ) {
		const end = stringValueEnd(t, SECRET_FIELD_HEAD.lastIndex);
		if (end < 0) { SECRET_FIELD_HEAD.lastIndex = m.index + 1; continue; }
		out += t.slice(pos, m.index) + '"' + m[1] + '":"[REDACTED]"';
		pos = SECRET_FIELD_HEAD.lastIndex = end + 1;
	}
	return out + t.slice(pos);
}
// A shape is a regular expression with its replacement, or a function that makes its own pass (F34: the secret field).
const SHAPES: ([RegExp, string] | ((t: string) => string))[] = [
	[/\$(?:1|2[aby]?|5|6|y|gy|7|argon2(?:id|i|d)?)\$[^\s"',;\\]{8,}/g, "[REDACTED:hash]"],
	[/authenticationToken=[^\s"';,\\]+/gi, "authenticationToken=[REDACTED]"],
	[/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/g, "$1 [REDACTED]"],
	// JSON fields whose NAME says secret (SECRET_FIELD_HEAD above), in this place of the order as before.
	redactSecretFields,
	// Upper-case env names with = or : (XO_AGENT_TOKEN=…, PASSWORD: …); lower-case names only with "=",
	// because prose like "agent token: host connected" must not be mangled (over-redaction seen 2026-11-30).
	[/\b((?:[A-Z0-9_]*_)?(?:PASSWORD|PASSWD|SECRET|TOKEN|API_KEY))\s*[=:]\s*[^\s"',;\\]{4,}/g, "$1=[REDACTED]"],
	[/\b([a-z0-9_]*(?:password|passwd|secret|token|api_key))=[^\s"',;\\]{4,}/gi, "$1=[REDACTED]"],
];

/** Redact secret-shaped text. Exact known values are the broker's job. */
export function scrubShapes(text: string): string {
	let t = redactPem(text);
	for (const s of SHAPES) t = typeof s === "function" ? s(t) : t.replace(s[0], s[1]);
	return t;
}

/** Text reduced to ONE printable line for the Watch feed and the duty status (F03): every line break and other
 *  white-space control (CR, LF, tab, VT, FF, NEL, U+2028, U+2029) becomes a space, and every other C0 control, DEL and
 *  C1 control (ESC, BEL, BS, U+009B ...) is shown as a visible "\xNN" escape. Ordinary spaces are left alone, so
 *  ordinary texts are unchanged. Why: the operator's CLI prints feed items raw, one per line; guest-written text with a
 *  raw ESC could drive the terminal, and one with a line break could print as a forged feed item. */
export function printableLine(s: string): string {
	return s.replace(/[\t\n\v\f\r\u0085\u2028\u2029]/g, " ").replace(/[\x00-\x1f\x7f-\x9f]/g, (c) => `\\x${c.charCodeAt(0).toString(16).padStart(2, "0")}`);
}

/** The multi-line form of printableLine, for the one feed item that keeps its lines: the triage report (main.ts), whose
 *  SUMMARY / EVIDENCE / CAUSE / ACTION lines must stay lines (H01, the triage half of F03). CR LF and a lone CR become LF;
 *  every other C0 control (tab included), DEL and C1 control is shown as a visible "\xNN". The report is model text
 *  that may quote guest output (guest_diag journal lines), so without this a raw ESC or a CR could reach the operator's
 *  terminal through the feed. Splitting the feed into display lines is left to the readers (cli.ts encodes at its sink). */
export function printableLines(s: string): string {
	return s.replace(/\r\n?/g, "\n").replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, (c) => `\\x${c.charCodeAt(0).toString(16).padStart(2, "0")}`);
}

/** Extra exact values to redact (the agent's own tokens), registered at start-up. */
const own: string[] = [];
export function registerOwnSecret(value: string) { if (value.length >= 8) own.push(value); }
export function scrubAll(text: string): string {
	let t = scrubShapes(text);
	for (const v of own) t = t.split(v).join("[REDACTED:agent-token]");
	return t;
}

/** F21: the PEM pass for ENCODED JSON, done one JSON string literal at a time (values and property names alike): a
 *  span runs from a BEGIN header to the first END marker in the SAME string, never across a string boundary.
 *  Why: redactPem over a whole response cut from a BEGIN in one string to the first END in ANY later string, through
 *  every field and array item between them. Guest journal lines reach the Watch feed as separate items, so a guest user
 *  who logged a BEGIN header in one sweep and an END marker in a later one made every feed item between the two (guard
 *  findings, containments, triage reports) vanish from the console, `cli.ts watch`, vm-activity and MCP agent_watch.
 *  Same result as before for every key held inside one string: the markers are made of capital letters, spaces and
 *  dashes, which JSON never escapes, so they read the same in the encoded text as in the raw string; and outside string
 *  literals JSON holds only punctuation, numbers and true/false/null, which cannot form a marker. A key split over two
 *  strings (BEGIN in one, END in another) is no longer redacted by this pass; the broker's own pass still sees whatever
 *  arrives in one of its replies. One forward scan, linear in the text (a backslash skips the character it escapes, so
 *  \" and \\ are read correctly). A string still open at the end (only for text that is not valid JSON) is treated as
 *  running to the end of the text, so its content is redacted rather than skipped. */
function redactPemPerJsonString(json: string): string {
	// Fast path: a text with no BEGIN header has nothing to redact (every PEM_BEGIN match starts with this text).
	if (!json.includes("-----BEGIN ")) return json;
	let out = "", copied = 0, open = -1; // `open`: index just after the opening quote of the string being read, or -1
	/** Redact json[from, to) (the content of one string literal); copy what lies before it only when something changed. */
	const take = (from: number, to: number) => {
		const s = json.slice(from, to), r = redactPem(s);
		if (r !== s) { out += json.slice(copied, from) + r; copied = to; }
	};
	for (let i = 0; i < json.length; i++) {
		const c = json.charCodeAt(i);
		if (open < 0) { if (c === 0x22 /* " */) open = i + 1; }
		else if (c === 0x5c /* \ */) i++; // the escaped character (\" \\ \n \uXXXX ...) never ends the string
		else if (c === 0x22) { take(open, i); open = -1; }
	}
	if (open >= 0) take(open, json.length);
	return copied === 0 ? json : out + json.slice(copied);
}

/** scrubAll for a JSON-ENCODED text (what JSON.stringify returned): the agent's HTTP replies (main.ts send(), ui.ts
 *  json()), the console's event stream (ui.ts) and MCP tool results (mcp.ts). Identical to scrubAll except that the PEM
 *  pass is confined to one string literal (redactPemPerJsonString above, F21); the SHAPES patterns and the agent's own
 *  token values already stay local: none of them runs past the string, or the one "name":"value" pair, it started in.
 *  The order is the same as scrubAll's: keys, shapes, own tokens. Plain text (log lines, the triage report, error
 *  messages) keeps using scrubAll. */
export function scrubJson(json: string): string {
	let t = redactPemPerJsonString(json);
	// SHAPES holds regex/replacement pairs and, since F34, functions (the stack-free secret-field walk): run each kind.
	for (const s of SHAPES) t = typeof s === "function" ? s(t) : t.replace(s[0], s[1]);
	for (const v of own) t = t.split(v).join("[REDACTED:agent-token]");
	return t;
}
