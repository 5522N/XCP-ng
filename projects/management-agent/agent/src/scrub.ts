// scrub.ts: the agent's SECOND scrubbing pass (the broker does the first; PLAN.md "Secrets", point 3).
//
// The agent holds no vmh000 credential values, so it cannot redact exact values the way the broker does;
// it redacts secret-SHAPED text only. The patterns are the same as broker.ts SHAPES (kept in step by hand;
// a deliberate copy, because the container cannot import from the broker's folder). Value patterns never
// consume a backslash, so escaped quotes in JSON text are never split.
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
const SHAPES: [RegExp, string][] = [
	[/\$(?:1|2[aby]?|5|6|y|gy|7|argon2(?:id|i|d)?)\$[^\s"',;\\]{8,}/g, "[REDACTED:hash]"],
	[/authenticationToken=[^\s"';,\\]+/gi, "authenticationToken=[REDACTED]"],
	[/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/g, "$1 [REDACTED]"],
	// F05: the keyword test is a lookahead, which V8 never re-enters once it has matched, and the name is then one plain
	// run. The old form `"([^"\\]*(?:keyword)[^"\\]*)"` tried the rest of the pattern at every place the keyword occurs
	// in the name, which is quadratic for a long quoted name made of a repeated keyword. Same matches: a name (no quote,
	// no backslash) that contains a keyword.
	// H27 (broker review N1): the value is written unrolled, "[^"\\]*(?:\\.[^"\\]*)*", the same strings as the old
	// "(?:[^"\\]|\\.)*": the alternation took one backtrack entry per character, so a value of about 8 MiB overflowed V8's
	// regexp stack and scrubbing threw (RangeError) instead of redacting.
	[/"(?=[^"\\]*(?:passw(?:or)?d|passphrase|secret|token|api[_-]?key|private[_-]?key|credential))([^"\\]*)"\s*:\s*"[^"\\]*(?:\\.[^"\\]*)*"/gi, '"$1":"[REDACTED]"'],
	// Upper-case env names with = or : (XO_AGENT_TOKEN=…, PASSWORD: …); lower-case names only with "=",
	// because prose like "agent token: host connected" must not be mangled (over-redaction seen 2026-11-30).
	[/\b((?:[A-Z0-9_]*_)?(?:PASSWORD|PASSWD|SECRET|TOKEN|API_KEY))\s*[=:]\s*[^\s"',;\\]{4,}/g, "$1=[REDACTED]"],
	[/\b([a-z0-9_]*(?:password|passwd|secret|token|api_key))=[^\s"',;\\]{4,}/gi, "$1=[REDACTED]"],
];

/** Redact secret-shaped text. Exact known values are the broker's job. */
export function scrubShapes(text: string): string {
	let t = redactPem(text);
	for (const [re, rep] of SHAPES) t = t.replace(re, rep);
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
