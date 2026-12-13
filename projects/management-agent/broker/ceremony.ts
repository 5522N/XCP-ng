// ceremony.ts: the broker's own approval page and its tokenless /ceremony/ routes (roadmap 3.2, Task 3; since stage 2, Task 5,
// the ONLY place a plan is approved or a passkey registered: the console's approve and passkey routes answer 410).
//
// Why: the owner's Touch ID approves what the BROKER shows from its own plan record, never what the agent container draws
// (design docs/superpowers/specs/2026-12-13-approval-ceremony-design.md, Rulings B-D). This module serves:
//   - a FIXED list of static files (approve-web/: the page, its script and style, the Intersect tokens, an icon, and the two
//     font files the console already vendors in agent/web/fonts) at /approve/…, plus the page itself at /approve/<plan id>
//     and /approve/passkeys. No directory listing and no path is ever joined from the request: a path not in the list is 404.
//   - JSON under /ceremony/: GET plans, GET plans/<id>, POST plans/<id>/options|approve|deny, GET passkeys,
//     POST passkeys/register-options|register|test-options|test.
//
// Rules (global constraints, binding):
//   - Routed BEFORE the bearer-token check (broker.ts startServer). No token: the container can reach Mac loopback through
//     Docker Desktop's proxy, so NOTHING here changes state without a verified user-verified assertion from a registered
//     passkey at the broker's origin, except the deny of a PENDING plan and the FIRST passkey's registration, which is refused
//     unless the broker itself runs with PASSKEY_FIRST_USE=1 (firstUseAllowed; owner only). Final review I3: the tokenless
//     deny is pending-only (an approved plan is withdrawn only on the console's token route: 409 here), and every tokenless
//     denial writes its LOG.md line and pushes a fixed-text notice (at most one a minute; extra ones counted into the next,
//     which a 60 s timer sends even when no further denial comes: approval follow-up F5).
//   - `Host` must be exactly localhost:8471 (DNS rebinding); every POST needs `Origin: http://localhost:8471` and
//     `Sec-Fetch-Site: same-origin`. Every answer (errors included) carries CEREMONY_HEADERS.
//   - The options routes are rate-limited (20 a minute per route, not per plan) and the challenge map is capped (webauthn.ts),
//     so a loopback caller cannot churn challenges.
//   - Replies go through the broker's `respond` (its JSON send: scrubbed like every other reply). The page renders every
//     string with textContent.
//
// This module imports no broker state: broker.ts passes everything in (createCeremony's deps), so the self-test and the dev
// page check can run it against scratch stores. Importing it has no side effects.
import { readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ORIGIN_BROKER, RP_ID, WebAuthnError } from "./webauthn.ts";

/** The one Host the tokenless surface answers (from ORIGIN_BROKER: "localhost:8471"). */
export const CEREMONY_HOST = new URL(ORIGIN_BROKER).host;
/** Headers on EVERY tokenless answer (static files, JSON, refusals). The CSP allows only same-origin scripts, styles, fonts
 *  and images: no inline script or style, no framing, no <base>, no form posts. */
export const CEREMONY_HEADERS: Readonly<Record<string, string>> = Object.freeze({
	"content-security-policy": "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
	"x-frame-options": "DENY",
	"cache-control": "no-store",
	"referrer-policy": "no-referrer",
	"x-content-type-options": "nosniff",
	// Fix round 1 (I1): no other page keeps a window handle to this one (the console opens it in a new tab and could otherwise
	// navigate it to another plan between the owner's reading and clicking), and no other origin may embed its files.
	"cross-origin-opener-policy": "same-origin",
	"cross-origin-resource-policy": "same-origin",
});
/** Fix round 1 (I2), stage 2 (Task 5): the text of the refusal of a FIRST passkey on these tokenless routes. It names the
 *  owner's switch (the console's registration route is gone, so this page is the only place left to register). */
export const FIRST_USE_REFUSED = "no passkey is registered, and the broker page registers the first one only while the broker runs with PASSKEY_FIRST_USE=1 in its environment (the owner sets it, restarts the broker, registers, then removes it); a further passkey needs a signature from a registered one";
/** Fix round 1 (I2), stage 2 (Task 5, controller note 2): may these tokenless routes register the FIRST passkey (trust on first
 *  use)? Any loopback caller (every Docker container, through Docker Desktop's proxy) can reach them, so only while the
 *  broker's OWN environment says so: PASSKEY_FIRST_USE exactly "1" (not "true", not " 1"), which only the owner sets in the
 *  broker LaunchAgent and removes after registering. The ONE place this is decided, with no other override (the dev page
 *  check sets the same variable in the environment it passes). `env` is read at each call (default process.env; the
 *  self-test and the page check pass their own). A further passkey never
 *  depends on this: it always needs an assertion from a registered one (webauthn.ts register). */
export function firstUseAllowed(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
	return env.PASSKEY_FIRST_USE === "1";
}
/** Fix round 1 (I3c): the fixed text of the throttling notice (LOG.md and push). */
export const THROTTLE_TEXT = "ceremony routes throttled by another local caller";
/** Final review I3: the refusal (409) of a tokenless deny on a plan the owner already approved. */
export const WITHDRAW_ON_CONSOLE = "this plan is already approved: an approval is withdrawn only on the console's approval card, not on this page";
/** Final review I3: the fixed push of a tokenless denial (no plan id, verb, VM name or summary). */
export const DENY_PUSH_TITLE = "Plan denied on the approval page";
/** F5: "N plans denied from the approval page", with the count of denials the push covers. */
export const denyPushText = (n: number) => `${n} plan${n === 1 ? "" : "s"} denied from the approval page. If it was not you, open the console's approvals.`;
/** F6: while another caller keeps the options routes throttled, LOG.md gets the first line at once, then at most one line per
 *  this long, each stating how many requests were refused since the line before. */
export const THROTTLE_LOG_EVERY_MS = 10 * 60_000;
/** Options routes: at most this many per route per minute (roadmap 3.2 Task 3, controller ruling). */
export const OPTIONS_PER_MINUTE = 20;
/** The audit footer's verify result is recomputed at most this often (a full verify reads the whole chain). */
export const AUDIT_VERIFY_EVERY_MS = 10 * 60_000;

/** True for every path this module owns (and so answers WITHOUT the bearer token). */
export const isCeremonyPath = (p: string) => p === "/approve" || p.startsWith("/approve/") || p === "/ceremony" || p.startsWith("/ceremony/");

const HERE = dirname(fileURLToPath(import.meta.url));
const WEB = join(HERE, "approve-web");
// The console's vendored fonts (OFL; copied from the intersect-design skill). Served from the agent's folder by a fixed
// mapping rather than copied a second time (380 KB of binaries); the container has no bind mount of this folder.
const FONTS = join(HERE, "..", "agent", "web", "fonts");
const T = { html: "text/html; charset=utf-8", js: "text/javascript; charset=utf-8", css: "text/css; charset=utf-8", svg: "image/svg+xml", ttf: "font/ttf" };
/** The complete list of static files: request path -> file and type. Nothing else is ever read for a request. */
export const STATIC_FILES: Readonly<Record<string, { file: string; type: string }>> = Object.freeze({
	"/approve": { file: join(WEB, "index.html"), type: T.html },
	"/approve/": { file: join(WEB, "index.html"), type: T.html },
	"/approve/passkeys": { file: join(WEB, "passkeys.html"), type: T.html },
	"/approve/approve.js": { file: join(WEB, "approve.js"), type: T.js },
	"/approve/passkeys.js": { file: join(WEB, "passkeys.js"), type: T.js },
	"/approve/common.js": { file: join(WEB, "common.js"), type: T.js },
	"/approve/approve.css": { file: join(WEB, "approve.css"), type: T.css },
	"/approve/tokens.css": { file: join(WEB, "tokens.css"), type: T.css },
	"/approve/favicon.svg": { file: join(WEB, "favicon.svg"), type: T.svg },
	"/approve/fonts/InstrumentSans-var.ttf": { file: join(FONTS, "InstrumentSans-var.ttf"), type: T.ttf },
	"/approve/fonts/JetBrainsMono-var.ttf": { file: join(FONTS, "JetBrainsMono-var.ttf"), type: T.ttf },
});
const PLAN = "(p-[a-z0-9]{10,40})";
/** /approve/<plan id> serves the page (index.html); the page reads the id from its own address. */
const PLAN_PAGE = new RegExp(`^/approve/${PLAN}$`);

/** The plan store calls this module needs (plans.ts createPlans' result has them all). Views come back without the kept
 *  assertion (plans.ts withoutAssertion). */
export type CeremonyPlans = {
	list: (status?: string) => any[];
	get: (id: string) => any;
	approveOptions: (id: string, origin?: string) => any;
	approve: (id: string, assertion: any, origin?: string) => Promise<any>;
	deny: (id: string, reason: unknown, opts?: { pendingOnly?: boolean }) => Promise<any>;
};
/** The passkey store calls (webauthn.ts createWebAuthn's result). */
export type CeremonyWebAuthn = {
	registrationOptions: (origin: string) => any;
	register: (r: any, origin: string) => { label: string; fingerprint: string; created: string; alg: number };
	assertionOptions: (purpose: string, origin: string) => any;
	verifyAssertion: (a: any, purpose: string, origin: string) => { credential: { label: string; fingerprint: string } };
	list: () => unknown[];
	count: () => number;
};
/** The audit trail as the footer reads it: the head and count kept in memory (cheap), and a full verify (costly: cached). */
export type CeremonyAudit = { status: () => { head: { seq: number; hash: string } | null; count: number; off?: string | null }; verify: () => any };
/** What the verifier is given (broker.ts passkeyVerifyInput): the passkeys' public keys (store, then retired) and, when the
 *  retired file could not be read, why (F3). A bare list is accepted too (no retired-file error). */
export type VerifyInput = readonly any[] | { credentials: readonly any[]; retiredError?: string | null };
/** The footer's source from an audit.ts trail (createAudit's result): the head and count from memory, and the same full verify
 *  GET /v1/audit?verify=1 runs (key.pub, the passkey store's public keys, LOG.md's anchors). broker.ts and the self-test both
 *  build the footer through this, so the wiring under test is the wiring that runs. */
export function auditFooterSource(a: { status: () => any; view: (n: number, v?: { credentials: readonly any[]; retiredError?: string | null }) => any }, input: () => VerifyInput): CeremonyAudit {
	return { status: () => a.status(), verify: () => { const i = input(); return a.view(1, Array.isArray(i) ? { credentials: i } : (i as any))?.verify; } };
}
export type CeremonyDeps = {
	plans: () => CeremonyPlans;
	wa: () => CeremonyWebAuthn;
	/** Null when the broker has no audit trail (no key yet, or the self-test before it builds one). */
	audit: () => CeremonyAudit | null;
	/** The broker's JSON answer (broker.ts send: scrubbed). The security headers are already set on `res` when it is called. */
	respond: (res: ServerResponse, status: number, body: unknown) => void;
	readBody: (req: IncomingMessage) => Promise<any>;
	logmd: (text: string) => Promise<unknown>;
	/** Log a fault this module answered with 500 (broker.ts: scrubbed to its log). */
	warn?: (text: string) => void;
	/** The broker's VerbError class (broker.ts cannot be imported here: importing it starts the broker). Its instances keep
	 *  their HTTP status; anything else that is not this module's own refusal is a 500. */
	VerbError: abstract new (...a: any[]) => Error & { status: number };
	/** A phone push with FIXED text (fix round 1: every passkey registration and the throttling notice). Never a label, VM
	 *  name or other free text. Without it nothing is pushed. */
	push?: (title: string, text: string) => Promise<unknown>;
	/** The broker's environment, read at each first-use decision (default process.env; the self-test passes its own). */
	env?: () => Readonly<Record<string, string | undefined>>;
	/** Only the self-test and the dev page check change these: the Host and origin the surface accepts. Production passes
	 *  nothing: CEREMONY_HOST and ORIGIN_BROKER. */
	host?: string;
	origin?: string;
	now?: () => number;
	/** F5, F6: a one-shot timer that never keeps the process alive (default setTimeout(...).unref()); the self-test passes one
	 *  it fires by hand, with its own clock. */
	setTimer?: (fn: () => void, ms: number) => unknown;
	/** Approval follow-up 2 (P2): cancels a timer setTimer returned (default clearTimeout). shutdown() calls it; a timer that
	 *  fires after shutdown does nothing either way. */
	clearTimer?: (handle: unknown) => void;
};

/** An answer with a status (403, 404, 405, 409, 429…); `status` decides the HTTP status. */
class CeremonyError extends Error {
	status: number;
	constructor(status: number, message: string) { super(message); this.status = status; }
}

/** A per-route minute limiter (sliding window of the last `windowMs`). Fix round 1 (I3a): asking (`can`) costs nothing; only a
 *  challenge really issued is charged (`charge`), so refusals (404, 409, a bad request) never use up the owner's budget.
 *  Exported for the self-test. */
export function createLimiter(limit: number, windowMs: number, now: () => number) {
	const hits = new Map<string, number[]>();
	const live = (key: string) => { const t = now(); const kept = (hits.get(key) ?? []).filter((x) => t - x < windowMs); hits.set(key, kept); return kept; };
	return {
		can: (key: string): boolean => live(key).length < limit,
		charge: (key: string): void => { live(key).push(now()); },
	};
}

/** The page's view of one plan: the broker's own record (id, verb, resolved arguments, summary), the FULL digest the owner's
 *  Touch ID is bound to, the times, the owner-day hints the plan store computes (quiet hours `starts`, `held`), and its
 *  decision without the kept assertion. */
function card(p: any) {
	const dc = p?.decision && typeof p.decision === "object"
		? { kind: p.decision.kind, at: p.decision.at, ...(p.decision.by ? { by: p.decision.by } : {}), ...(p.decision.via ? { via: p.decision.via } : {}), ...(p.decision.reason ? { reason: p.decision.reason } : {}) }
		: null;
	return { id: p.id, verb: p.verb, summary: p.summary, resolved: p.resolved ?? {}, digest: p.digest, status: p.status, created: p.created, expires: p.expires,
		...(typeof p.starts === "string" ? { starts: p.starts } : {}), ...(typeof p.held === "string" ? { held: p.held } : {}), decision: dc };
}

export function createCeremony(d: CeremonyDeps) {
	const host = d.host ?? CEREMONY_HOST;
	const origin = d.origin ?? ORIGIN_BROKER;
	const now = d.now ?? Date.now;
	const limiter = createLimiter(OPTIONS_PER_MINUTE, 60_000, now);
	const setTimer = d.setTimer ?? ((fn: () => void, ms: number): unknown => setTimeout(fn, ms).unref());
	const clearTimer = d.clearTimer ?? ((h: unknown) => { clearTimeout(h as ReturnType<typeof setTimeout>); });
	// Approval follow-up 2 (P2): the F5/F6 timers in flight, so shutdown() can cancel them; `stopped` makes a late fire a no-op.
	let throttleHandle: unknown = null, denyHandle: unknown = null, stopped = false;
	// Fix round 1 (I3c): a refusal for throttling is made visible (one push an hour). F6: the FIRST refusal of a flood writes its
	// LOG.md line at once; while it goes on, a timer writes at most one line per THROTTLE_LOG_EVERY_MS with the count of
	// refusals since the line before; a timer that finds none ends the flood (the next refusal is a first line again).
	let lastThrottlePush = -Infinity, throttledSinceLine = 0, throttleTimer = false;
	const throttleLogLine = (first: boolean, n: number) => void Promise.resolve(d.logmd(first
		? `Ceremony throttled** (broker approval page): ${THROTTLE_TEXT}; the owner's options requests are refused with 429 until it stops.`
		: `Ceremony throttled** (broker approval page): ${THROTTLE_TEXT}; still going: ${n} more request${n === 1 ? "" : "s"} refused with 429 in the last ${THROTTLE_LOG_EVERY_MS / 60_000} minutes.`)).catch(() => {});
	function throttleFlush(): void {
		throttleTimer = false; throttleHandle = null;
		if (stopped) return;
		if (!throttledSinceLine) return; // the flood stopped
		const n = throttledSinceLine; throttledSinceLine = 0;
		throttleLogLine(false, n);
		throttleTimer = true; throttleHandle = setTimer(throttleFlush, THROTTLE_LOG_EVERY_MS);
	}
	function throttled(): void {
		const t = now();
		if (!throttleTimer) { throttleLogLine(true, 1); throttleTimer = true; throttleHandle = setTimer(throttleFlush, THROTTLE_LOG_EVERY_MS); }
		else throttledSinceLine++;
		if (d.push && t - lastThrottlePush >= 3_600_000) { lastThrottlePush = t; void Promise.resolve(d.push("Approval page throttled", `${THROTTLE_TEXT}. Open the broker log.`)).catch(() => {}); }
	}
	const THROTTLED = "too many requests for this ceremony: probably another local program is calling the broker page; wait a minute and try again";
	/** Run an options route under the limiter: refused (429, noticed) when the route's minute budget is spent; charged only
	 *  when `issue` returns (a challenge was issued). A full challenge pool (webauthn.ts 429) is noticed the same way. */
	function limited<T>(key: string, issue: () => T): T {
		if (!limiter.can(key)) { throttled(); throw new CeremonyError(429, THROTTLED); }
		let r: T;
		try { r = issue(); } catch (e: any) { if (e instanceof WebAuthnError && e.status === 429) throttled(); throw e; }
		limiter.charge(key);
		return r;
	}
	/** A registration succeeded: the LOG.md line and a push with fixed text. */
	async function registered(c: { label: string; fingerprint: string; alg: number }, count: number) {
		await d.logmd(`Passkey registered** (broker approval page, roadmap 3.2): label "${c.label}", fingerprint \`${c.fingerprint}\`, ${c.alg === -7 ? "ES256" : "RS256"}, ${count} registered now. Approvals of agent actions now need this passkey with Touch ID.`);
		if (d.push) void Promise.resolve(d.push("Passkey registered", "A passkey was added on the broker page. If it was not you, open the broker's passkey page now.")).catch(() => {});
	}
	/** Fix round 1 (I2), Task 5: refuse the FIRST passkey on these routes unless firstUseAllowed (PASSKEY_FIRST_USE=1). */
	const refuseFirstUse = (wa: CeremonyWebAuthn) => { if (wa.count() === 0 && !firstUseAllowed(d.env?.() ?? process.env)) throw new CeremonyError(409, FIRST_USE_REFUSED); };
	let verified: { at: number; result: any } | null = null;
	// Final review I3: tokenless denials pushed at most once a minute; those inside the minute are counted into the next push.
	// F5: a denial counted inside the minute arms ONE timer for the minute's end, which pushes the count even when no further
	// denial comes, so every burst is reported with its size.
	let lastDenyPush = -Infinity, deniesUnpushed = 0, denyTimer = false;
	function flushDenies(): void {
		denyTimer = false; denyHandle = null;
		if (stopped) return;
		if (!d.push || !deniesUnpushed) return;
		lastDenyPush = now();
		const n = deniesUnpushed; deniesUnpushed = 0;
		void Promise.resolve(d.push(DENY_PUSH_TITLE, denyPushText(n))).catch(() => {});
	}
	function deniedHere(): void {
		deniesUnpushed++;
		if (!d.push || denyTimer) return;
		const wait = lastDenyPush + 60_000 - now();
		if (wait <= 0) { flushDenies(); return; }
		denyTimer = true; denyHandle = setTimer(flushDenies, wait);
	}

	/** The footer: the chain head (seq + first 16 hex), the count, and the last verify result (at most every 10 min). */
	function footer() {
		const a = d.audit();
		if (!a) return { available: false, note: "no audit trail in this broker yet" };
		const s = a.status();
		// An empty chain (no audit key yet: deploy 1 runs before audit-key.sh create) has nothing to verify; a verify would only
		// report key.pub missing. Shown as neutral, with the trail's own note ("no audit key …"), not as a broken chain.
		if (!s.count) return { available: true, head: null, count: 0, ...(s.off ? { note: String(s.off).slice(0, 200) } : {}), verify: { ok: null, why: "nothing recorded yet" } };
		if (!verified || now() - verified.at >= AUDIT_VERIFY_EVERY_MS) {
			let r: any;
			try { r = a.verify(); } catch (e: any) { r = { ok: false, why: `verify failed: ${String(e?.message ?? e).slice(0, 120)}` }; }
			verified = { at: now(), result: r ?? { ok: false, why: "no verify result" } };
		}
		const v = verified.result;
		return { available: true, head: s.head ? { seq: s.head.seq, hash16: String(s.head.hash).slice(0, 16) } : null, count: s.count,
			...(s.off ? { note: String(s.off).slice(0, 200) } : {}),
			// Final review I2b, approval follow-up F1: a failure says its kind ("integrity": hash links, broker signatures or anchors
			// are broken; "proof-failed": some approvals are NOT proven; "key-missing": some cannot be checked, their passkey is in
			// neither file; "approval" only from an older verifier), `failed` of them, and how many of each kind. F3: how many proven
			// approvals rest on retired passkeys, and a retired file that could not be read.
			verify: { ok: v?.ok === true, ...(v?.ok === true ? {} : { seq: v?.seq ?? null, why: String(v?.why ?? "unknown").slice(0, 200),
				...(["integrity", "proof-failed", "key-missing", "approval"].includes(v?.kind) ? { kind: v.kind } : {}),
				...(Number.isInteger(v?.approval_failures?.count) ? { failed: v.approval_failures.count } : {}),
				...(Number.isInteger(v?.approval_failures?.proof_failed) ? { proof_failed: v.approval_failures.proof_failed } : {}),
				...(Number.isInteger(v?.approval_failures?.key_missing) ? { key_missing: v.approval_failures.key_missing } : {}) }),
				...(Number.isInteger(v?.counts?.retired) ? { retired: v.counts.retired } : {}),
				...(typeof v?.retired_error === "string" ? { retired_error: v.retired_error.slice(0, 200) } : {}),
				at: new Date(verified.at).toISOString() } };
	}

	type Get = (m: RegExpMatchArray) => unknown | Promise<unknown>;
	type Post = (b: any, m: RegExpMatchArray) => unknown | Promise<unknown>;
	const GETS: [RegExp, Get][] = [
		[/^\/ceremony\/plans$/, () => ({ origin, rp_id: RP_ID, plans: d.plans().list("pending").map(card), audit: footer() })],
		[new RegExp(`^/ceremony/plans/${PLAN}$`), (m) => ({ origin, rp_id: RP_ID, plan: card(d.plans().get(m[1])), audit: footer() })],
		[/^\/ceremony\/passkeys$/, () => ({ origin, rp_id: RP_ID, credentials: d.wa().list(), audit: footer() })],
	];
	const POSTS: [RegExp, Post][] = [
		// Options for the plan's content as the broker holds it NOW (purpose approve:<id>:<digest>); the page compares the digest
		// with the one it shows before it asks for Touch ID. Only the digest and the WebAuthn options go back (not the record).
		[new RegExp(`^/ceremony/plans/${PLAN}/options$`), (_b, m) => limited("plan-options", () => {
			const o = d.plans().approveOptions(m[1], origin);
			return { digest: o.digest, nonce: o.nonce, publicKey: o.publicKey };
		})],
		// The plan store's one approve function (plans.ts approve: digest re-computed from the file, assertion verified at THIS
		// origin, kept on the plan), then the plan as the broker now holds it. Since stage 2 nothing else calls it.
		[new RegExp(`^/ceremony/plans/${PLAN}/approve$`), async (b, m) => {
			await d.plans().approve(m[1], b?.assertion, origin);
			return { plan: card(d.plans().get(m[1])) };
		}],
		// Deny a PENDING plan: needs no passkey (any loopback caller reaches this route). Final review I3: pending-only (the plan
		// store decides it in the same call, so no check-then-act race): an approved plan stays approved and the answer is 409
		// (withdrawing is the console's, on its token route). Each real denial here writes the plan store's LOG.md line and
		// pushes a fixed-text notice (deniedHere). The reason is fixed text.
		[new RegExp(`^/ceremony/plans/${PLAN}/deny$`), async (_b, m) => {
			const before = d.plans().get(m[1])?.status;
			const p = await d.plans().deny(m[1], "denied on the broker approval page", { pendingOnly: true });
			if (p?.status === "approved") throw new CeremonyError(409, WITHDRAW_ON_CONSOLE);
			if (before === "pending" && p?.status === "denied") deniedHere();
			return { plan: card(d.plans().get(m[1])) };
		}],
		[/^\/ceremony\/passkeys\/register-options$/, () => { refuseFirstUse(d.wa()); return limited("register-options", () => d.wa().registrationOptions(origin)); }],
		// A FURTHER passkey here needs an assertion from a registered one (webauthn.ts register); the FIRST only while the broker
		// runs with PASSKEY_FIRST_USE=1 (refuseFirstUse, checked again at register in case the store was emptied between the two
		// calls).
		[/^\/ceremony\/passkeys\/register$/, async (b) => {
			const wa = d.wa();
			refuseFirstUse(wa);
			const c = wa.register(b, origin);
			await registered(c, wa.count());
			return { ok: true, fingerprint: c.fingerprint, label: c.label, created: c.created, registered: wa.count() };
		}],
		[/^\/ceremony\/passkeys\/test-options$/, () => limited("test-options", () => d.wa().assertionOptions("assert-test", origin))],
		[/^\/ceremony\/passkeys\/test$/, (b) => { const c = d.wa().verifyAssertion(b, "assert-test", origin).credential; return { ok: true, fingerprint: c.fingerprint, label: c.label }; }],
	];

	/** Answer one request on a ceremony path (isCeremonyPath). Returns the HTTP status sent. Never throws: every fault is
	 *  answered here, with the security headers. `blocked` (final review I1): the server's fixed refusal while the broker
	 *  could not bind the IPv6 loopback of its port (broker.ts startServer): then EVERY ceremony path, the page's files
	 *  included, answers 503 with that text, so no Touch ID is asked for while another program may serve the same origin. */
	async function handle(req: IncomingMessage, res: ServerResponse, url: URL, blocked?: string | null): Promise<number> {
		for (const [k, v] of Object.entries(CEREMONY_HEADERS)) res.setHeader(k, v);
		const answer = (status: number, body: unknown) => { d.respond(res, status, body); return status; };
		try {
			if (blocked) throw new CeremonyError(503, blocked);
			// DNS rebinding: only the exact Host the page is served under (a name that resolves to loopback is not enough).
			if (req.headers.host !== host) throw new CeremonyError(403, `refused: this page answers only at ${host}`);
			const path = url.pathname;
			if (req.method === "POST") {
				// A write is accepted only from the broker's own page: the browser sets both headers, a page elsewhere cannot.
				if (req.headers.origin !== origin) throw new CeremonyError(403, `refused: a write must come from ${origin}`);
				if (req.headers["sec-fetch-site"] !== "same-origin") throw new CeremonyError(403, "refused: a write must come from the page itself (Sec-Fetch-Site: same-origin)");
				for (const [re, route] of POSTS) {
					const m = path.match(re);
					if (m) return answer(200, await route(await d.readBody(req), m));
				}
				throw new CeremonyError(404, "no such ceremony");
			}
			if (req.method !== "GET") throw new CeremonyError(405, "only GET and POST here");
			const file = STATIC_FILES[path] ?? (PLAN_PAGE.test(path) ? STATIC_FILES["/approve/"] : undefined);
			if (file) {
				let data: Buffer;
				try { data = readFileSync(file.file); } catch { throw new CeremonyError(404, "not found"); }
				res.writeHead(200, { "content-type": file.type, "content-length": String(data.length) });
				res.end(data);
				return 200;
			}
			for (const [re, route] of GETS) {
				const m = path.match(re);
				if (m) return answer(200, await route(m));
			}
			throw new CeremonyError(404, "not found");
		} catch (e: any) {
			// The plan store's refusals are the broker's VerbError (passed in: broker.ts cannot be imported here); anything else
			// is a fault (500, logged).
			const verbError = e instanceof d.VerbError && Number.isInteger(e.status) && e.status >= 400 && e.status < 600;
			const status = e instanceof CeremonyError || e instanceof WebAuthnError || verbError ? e.status : 500;
			if (res.headersSent) { res.destroy(); return status; }
			if (e?.close === true) { res.setHeader("connection", "close"); res.once("finish", () => req.destroy()); }
			if (status === 500) d.warn?.(`ceremony: ${String(e?.stack ?? e).slice(0, 400)}`);
			return answer(status, { error: status === 500 ? "internal error" : String(e?.message ?? e) });
		}
	}
	/** Approval follow-up 2 (P2): the broker is stopping (SIGTERM, SIGINT). Cancels the F5/F6 timers and writes what they
	 *  still held to LOG.md (never a push: a push at shutdown could be lost or late, and LOG.md is the record): the
	 *  tokenless denials counted but not yet pushed, and the throttled options requests counted since the last line.
	 *  Resolves when the lines are written (or failed); idempotent (a second call writes nothing). Never throws. */
	async function shutdown(): Promise<void> {
		if (stopped) return;
		stopped = true;
		for (const h of [throttleHandle, denyHandle]) if (h !== null && h !== undefined) { try { clearTimer(h); } catch { /* already gone */ } }
		throttleHandle = denyHandle = null; throttleTimer = denyTimer = false;
		const lines: string[] = [];
		if (deniesUnpushed) lines.push(`Ceremony denials** (broker approval page): ${denyPushText(deniesUnpushed)} (counted, not yet pushed when the broker stopped)`);
		if (throttledSinceLine) lines.push(`Ceremony throttled** (broker approval page): ${THROTTLE_TEXT}; ${throttledSinceLine} more request${throttledSinceLine === 1 ? "" : "s"} refused with 429 before the broker stopped.`);
		deniesUnpushed = 0; throttledSinceLine = 0;
		for (const l of lines) { try { await d.logmd(l); } catch { /* the record is best effort at shutdown */ } }
	}
	return { handle, footer, shutdown };
}
