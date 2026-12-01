// scrub.ts: the agent's SECOND scrubbing pass (the broker does the first; PLAN.md "Secrets", point 3).
//
// The agent holds no vmh000 credential values, so it cannot redact exact values the way the broker does;
// it redacts secret-SHAPED text only. The patterns are the same as broker.ts SHAPES (kept in step by hand;
// a deliberate copy, because the container cannot import from the broker's folder). Value patterns never
// consume a backslash, so escaped quotes in JSON text are never split.
// The PEM marker is assembled from parts so this file never contains a literal key header.
const PK = "PRIV" + "ATE KEY";
const SHAPES: [RegExp, string][] = [
	[new RegExp(`-----BEGIN [A-Z ]*${PK}-----[\\s\\S]*?-----END [A-Z ]*${PK}-----`, "g"), "[REDACTED:private-key]"],
	[/\$(?:1|2[aby]?|5|6|y|gy|7|argon2(?:id|i|d)?)\$[^\s"',;\\]{8,}/g, "[REDACTED:hash]"],
	[/authenticationToken=[^\s"';,\\]+/gi, "authenticationToken=[REDACTED]"],
	[/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/g, "$1 [REDACTED]"],
	[/"([^"\\]*(?:passw(?:or)?d|passphrase|secret|token|api[_-]?key|private[_-]?key|credential)[^"\\]*)"\s*:\s*"(?:[^"\\]|\\.)*"/gi, '"$1":"[REDACTED]"'],
	// Upper-case env names with = or : (XO_AGENT_TOKEN=…, PASSWORD: …); lower-case names only with "=",
	// because prose like "agent token: host connected" must not be mangled (over-redaction seen 2026-11-30).
	[/\b((?:[A-Z0-9_]*_)?(?:PASSWORD|PASSWD|SECRET|TOKEN|API_KEY))\s*[=:]\s*[^\s"',;\\]{4,}/g, "$1=[REDACTED]"],
	[/\b([a-z0-9_]*(?:password|passwd|secret|token|api_key))=[^\s"',;\\]{4,}/gi, "$1=[REDACTED]"],
];

/** Redact secret-shaped text. Exact known values are the broker's job. */
export function scrubShapes(text: string): string {
	let t = text;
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

/** Extra exact values to redact (the agent's own tokens), registered at start-up. */
const own: string[] = [];
export function registerOwnSecret(value: string) { if (value.length >= 8) own.push(value); }
export function scrubAll(text: string): string {
	let t = scrubShapes(text);
	for (const v of own) t = t.split(v).join("[REDACTED:agent-token]");
	return t;
}
