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
//   - Roadmap 3.3 (incident memory, Task 3): the owner confirms memory drafts here, in batches, with ONE Touch ID per batch:
//     GET memory/drafts (the open drafts, in draft-id order), POST memory/options { drafts: [{ id, content }] } (the batch as
//     the broker will write it: the cleaned contents and the purpose hash, then a challenge for
//     memory:<sorted ids>:<content hash>), POST memory/confirm { drafts, assertion } (everything re-derived from the drafts as
//     they stand NOW, the assertion verified for exactly that purpose at the broker's origin, then the broker's one memory write
//     path: one entry per draft, ONE audit memory record) and POST memory/drafts/<id>/dismiss (an OPEN draft only: no passkey,
//     like the tokenless deny of a pending plan; LOG.md line and a throttled fixed-text push). Drafts are model-written text
//     (triage reads guest output): the page shows them as text only. Memory never acts.
//
// Rules (global constraints, binding):
//   - Routed BEFORE the bearer-token check (broker.ts startServer). No token: the container can reach Mac loopback through
//     Docker Desktop's proxy, so NOTHING here changes state without a verified user-verified assertion from a registered
//     passkey at the broker's origin, except the deny of a PENDING plan and the FIRST passkey's registration, which is refused
//     unless the broker itself runs with PASSKEY_FIRST_USE=1 (firstUseAllowed; owner only). Final review I3: the tokenless
//     deny is pending-only (an approved plan is withdrawn only on the console's token route: 409 here), and every tokenless
//     denial writes its LOG.md line and pushes a fixed-text notice (at most one a minute; extra ones counted into the next,
//     which a 60 s timer sends even when no further denial comes: approval follow-up F5). Roadmap 3.3 Task 3 adds a THIRD
//     tokenless change: the dismissal of an OPEN memory draft (never a confirmed one; LOG.md line and the same throttled
//     fixed-text push). Reads may also append status lines to the drafts file by themselves: an expired line for a draft past
//     its 14 days, and a confirmed line for a draft an owner entry already came from (memory.ts draftsNow). A memory ENTRY is
//     written only after a verified assertion for exactly its batch.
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
import { entryContent, memoryPurpose } from "./audit.ts";
import { batchHash, CAUSE_MAX, DRAFTS_OPEN_MAX, FIX_MAX, MEMORY_WITHHELD, MemoryError, sortDraftIds, TITLE_MAX, type MemoryContent } from "./memory.ts";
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

/** Roadmap 3.3 Task 3: the fixed push of a tokenless draft dismissal (no draft id, no draft text). */
export const DISMISS_PUSH_TITLE = "Memory draft dismissed on the approval page";
/** "N memory drafts dismissed …", with the count of dismissals the push covers (throttled exactly like the plan denials). */
export const dismissPushText = (n: number) => `${n} memory draft${n === 1 ? "" : "s"} dismissed on the approval page. If it was not you, open the broker's LOG.md.`;
/** At most this many drafts in one confirmed batch (the open-draft cap: a batch can hold every open draft). */
export const MEMORY_BATCH_MAX = DRAFTS_OPEN_MAX;
/** Fix round 1 (review I1): the refusal when the entry a supersede or retract draft replaces is no longer current. */
export const targetGone = (draft: string, target: unknown) => `the entry draft ${draft} replaces (${String(target)}) is no longer current: nothing was confirmed; dismiss the draft`;
/** RSI R1 Task 2: the refusal when the entry a reinstate draft names is no longer suspended (reinstated, superseded or retracted). */
export const targetNotSuspended = (draft: string, target: unknown) => `the entry draft ${draft} reinstates (${String(target)}) is no longer suspended: nothing was confirmed; dismiss the draft`;
/** A draft id in a route or a request (memory.ts writes d1, d2, …). */
const DRAFT_ID_RE = /^d[1-9]\d{0,8}$/;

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
	// Roadmap 3.3 Task 3: the memory drafts page and its script.
	"/approve/memory": { file: join(WEB, "memory.html"), type: T.html },
	"/approve/approve.js": { file: join(WEB, "approve.js"), type: T.js },
	"/approve/passkeys.js": { file: join(WEB, "passkeys.js"), type: T.js },
	"/approve/memory.js": { file: join(WEB, "memory.js"), type: T.js },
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
	verifyAssertion: (a: any, purpose: string, origin: string) => { credential: { id: string; label: string; fingerprint: string }; purpose: string; nonce: string;
		raw: { authenticatorData: string; clientDataJSON: string; signature: string } };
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
/** Roadmap 3.3 Task 3: the incident memory as the confirm page needs it. The store calls are memory.ts createMemory's (the
 *  broker's own store); `write` is the broker's ONE memory write path (broker.ts memoryWrite: audit gate, prepare, content-hash
 *  check against what the Touch ID signed, append, one audit memory record, cut back on failure). The self-test and the page
 *  check pass a scratch store and a store-only write (they cannot import broker.ts). */
export type CeremonyMemory = {
	openDrafts: () => any[];
	getDraft: (id: string) => any;
	validate: (c: unknown) => { ok: true; content: MemoryContent } | { ok: false; why: string };
	setDraft: (id: string, status: "confirmed" | "dismissed" | "expired") => any;
	/** The draft ids an owner entry carries, from the COVERED entries only (memory.ts ownedDraftIds); null while memory is held
	 *  back or the entries file cannot be read (fix round 3, re-review N6: then options and confirm answer MEMORY_WITHHELD). */
	ownedDrafts: () => Set<string> | null;
	/** The current entries (memory.ts current): a supersede or retract draft shows the entry it replaces from here, and is
	 *  refused when that entry is no longer current (fix round 1, review I1). */
	current: () => any[];
	/** RSI R1 Task 2: the suspended heads (memory.ts suspended): a retract, supersede or reinstate draft may name one, and the page
	 *  shows it as the entry the draft replaces. Optional: a store without it has none (every target must then be current). */
	suspended?: () => any[];
	/** RSI R1 Task 5 (controller's ruling T2d): the store's dry run of a batch (memory.ts prepare: the lines it WOULD write, each
	 *  built on the ones before; nothing written). The review step runs it so drafts that rule each other out (a retract and a
	 *  reinstate of one head, a retract and a supersede) are refused BEFORE any Touch ID. Optional: without it the confirm's
	 *  own prepare still refuses such a batch (nothing written). */
	prepare?: (items: { kind: string; content: MemoryContent | null; meta: Record<string, unknown> }[]) => any[];
	/** RSI R1 Task 5: a draft's TRIAL line (trials.ts trialCard), or null. Evidence for the owner's eyes, like `evidence`: never
	 *  part of the batch hash, so a trial landing between review and confirm does not void a batch. Optional. */
	trialOf?: (draft: any) => unknown | null;
	write: (items: { kind: "entry" | "supersede" | "retract" | "reinstate"; content: MemoryContent | null; meta: Record<string, unknown> }[],
		rec: { author: "owner"; drafts: string[]; assertion: Record<string, unknown>; content_hash: string }) => Promise<any[]>;
};
export type CeremonyDeps = {
	plans: () => CeremonyPlans;
	wa: () => CeremonyWebAuthn;
	/** Roadmap 3.3 Task 3: the incident memory, or null when the broker has none (the memory routes answer 503). Absent: the same. */
	memory?: () => CeremonyMemory | null;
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
	let throttleHandle: unknown = null, stopped = false;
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
	// Roadmap 3.3 Task 3: the same rule, as one helper, for a second kind of tokenless change (a memory draft dismissed): its
	// own counter, timer, fixed text and shutdown line, so the two kinds never share a count.
	type Burst = { hit: () => void; stop: () => string | null };
	function burst(title: string, text: (n: number) => string, shutdownLine: (n: number) => string): Burst {
		let last = -Infinity, unpushed = 0, armed = false, handle: unknown = null;
		function flush(): void {
			armed = false; handle = null;
			if (stopped) return;
			if (!d.push || !unpushed) return;
			last = now();
			const n = unpushed; unpushed = 0;
			void Promise.resolve(d.push(title, text(n))).catch(() => {});
		}
		return {
			hit: () => {
				unpushed++;
				if (!d.push || armed) return;
				const wait = last + 60_000 - now();
				if (wait <= 0) { flush(); return; }
				armed = true; handle = setTimer(flush, wait);
			},
			// Shutdown: cancel the timer and hand back the LOG.md line for what was counted but not pushed (null: nothing).
			stop: () => {
				if (handle !== null && handle !== undefined) { try { clearTimer(handle); } catch { /* already gone */ } }
				handle = null; armed = false;
				const n = unpushed; unpushed = 0;
				return n ? shutdownLine(n) : null;
			},
		};
	}
	const denies = burst(DENY_PUSH_TITLE, denyPushText, (n) => `Ceremony denials** (broker approval page): ${denyPushText(n)} (counted, not yet pushed when the broker stopped)`);
	const dismissals = burst(DISMISS_PUSH_TITLE, dismissPushText, (n) => `Ceremony memory dismissals** (broker approval page): ${dismissPushText(n)} (counted, not yet pushed when the broker stopped)`);
	const deniedHere = () => denies.hit();

	// ---- roadmap 3.3 Task 3: memory drafts --------------------------------------------------------------------------------
	const mem = (): CeremonyMemory => { const m = d.memory?.() ?? null; if (!m) throw new CeremonyError(503, "the incident memory is not available on this broker"); return m; };
	// Confirms and dismissals run one at a time (each re-reads the drafts inside), so two overlapping confirms of the same draft
	// cannot both pass the "still open" check and write two entries, and a dismissal cannot slip between a confirm's check and
	// its write.
	let memQueue: Promise<unknown> = Promise.resolve();
	const serial = <T>(fn: () => Promise<T> | T): Promise<T> => { const r = memQueue.then(fn, fn); memQueue = r.then(() => {}, () => {}); return r; };
	/** The page's view of one draft (memory.ts MemoryDraft without anything else): the text fields as stored, the source as text. */
	function draftCard(x: any, current: Map<string, any>, suspended: Map<string, any> = new Map(), trialOf?: (d: any) => unknown | null) {
		const src = x?.source && typeof x.source === "object" ? x.source : {};
		// Fix round 1 (review I1): a supersede or retract draft carries the CURRENT entry it replaces, from the broker's own file
		// (the owner reads what the Touch ID replaces); null when that entry is no longer current (the draft cannot be confirmed).
		// RSI R1 Task 2: or the SUSPENDED head it names (a reinstate draft only a suspended one): headFor decides.
		const t = x.kind !== "entry" ? headFor(x, current, suspended) : undefined;
		const replaces = x.kind === "entry" ? undefined : t
			? { id: t.id, kind: t.kind, title: t.title, cause: t.cause, fix: t.fix, match: t.match ?? {}, plans: t.plans ?? [], refs: t.refs ?? [], author: t.author, at: t.at }
			: null;
		return { ...(replaces !== undefined ? { replaces } : {}), id: x.id, kind: x.kind, ...(x.target !== undefined ? { target: x.target } : {}), ...(x.reason !== undefined ? { reason: x.reason } : {}),
			match: x.match ?? {}, title: x.title, cause: x.cause, fix: x.fix, plans: x.plans ?? [], refs: x.refs ?? [], at: x.at, expires: x.expires, status: x.status,
			source: { conversation: src.conversation, ...(src.submission !== undefined ? { submission: src.submission } : {}), by: src.by },
			// Controller's ruling (Task 5 review): what backs the draft, for the owner's eyes only (the page shows it as text under
			// "Backed by"); never part of the entry nor of the purpose hash.
			...(x.evidence && typeof x.evidence === "object" ? { evidence: { alerts: Array.isArray(x.evidence.alerts) ? x.evidence.alerts : [], plans: Array.isArray(x.evidence.plans) ? x.evidence.plans : [] } } : {}),
			// RSI R1 Task 5: the draft's TRIAL line (spec section 5), evidence like the above: shown, never hashed.
			...trialField(x, trialOf) };
	}
	/** The card's `trial` field from CeremonyMemory.trialOf (absent when the store gives none or it fails). */
	function trialField(x: any, trialOf?: (d: any) => unknown | null): { trial?: unknown } {
		if (!trialOf) return {};
		try { const t = trialOf(x); return t ? { trial: t } : {}; } catch { return {}; }
	}
	/** RSI R1 Task 5 (ruling T2d): a placeholder with the shape of a kept passkey assertion, ONLY for the review step's dry run
	 *  (memory.ts build checks an owner line's assertion by shape). Never written, never verified, never sent anywhere. */
	const DRY_ASSERTION = { credential: "dry-run", purpose: "dry-run", nonce: "dry-run", authenticatorData: "dry-run", clientDataJSON: "dry-run", signature: "dry-run" };
	/** Ruling T2d: refuse a batch whose drafts rule each other out, with words the owner can act on, by running the store's own
	 *  prepare over the batch WITHOUT writing. Drafts naming the same head are named; any other refusal of the dry run keeps the
	 *  store's words. Called by the review step (and again by confirm) before any challenge is issued. */
	function refuseClashes(m: CeremonyMemory, drafts: any[], contents: MemoryContent[]): void {
		if (!m.prepare) return;
		const items = drafts.map((dr: any, i: number) => ({ kind: dr.kind, content: repeatsHead(dr.kind) ? null : contents[i],
			meta: { author: "owner", draft: dr.id, assertion: DRY_ASSERTION, ...(dr.target !== undefined ? { target: dr.target } : {}), ...(dr.reason !== undefined ? { reason: dr.reason } : {}) } }));
		try { m.prepare(items); } catch (e: any) {
			// Fix round 1 (review item 5): a broken file (500) is rethrown unchanged, so this tokenless page answers only "internal
			// error" (handle()) and never carries the store's message.
			if (!(e instanceof MemoryError) || e.status >= 500) throw e;
			const byTarget = new Map<string, string[]>();
			for (const dr of drafts) if (dr.kind !== "entry" && typeof dr.target === "string") byTarget.set(dr.target, [...(byTarget.get(dr.target) ?? []), `${dr.id} (${dr.kind})`]);
			const clash = [...byTarget.entries()].find(([, ds]) => ds.length > 1);
			if (clash) throw new CeremonyError(409, `${clash[1].join(", ")} all name ${clash[0]} and rule each other out: confirming one changes ${clash[0]} so the others no longer fit. Tick only one of them (dismiss the others). Nothing was asked for and nothing was written.`);
			throw new CeremonyError(e.status === 400 || e.status === 404 ? e.status : 409, `${e.message}: nothing was asked for and nothing was written`);
		}
	}
	const isObj = (v: unknown): v is Record<string, any> => !!v && typeof v === "object" && !Array.isArray(v);
	/** RSI R1 Task 2: the head a supersede, retract or reinstate draft names, as the store's build() would accept it NOW: supersede
	 *  and retract a current or a suspended head, reinstate a suspended one only; undefined when the draft cannot be confirmed. */
	function headFor(x: any, current: Map<string, any>, suspended: Map<string, any>): any {
		if (typeof x?.target !== "string") return undefined;
		if (x.kind === "reinstate") return suspended.get(x.target);
		return current.get(x.target) ?? suspended.get(x.target);
	}
	/** A draft kind whose content is the head's, never the owner's edit (retract; RSI R1 Task 2: reinstate). */
	const repeatsHead = (kind: unknown) => kind === "retract" || kind === "reinstate";
	const suspendedMap = (m: CeremonyMemory) => new Map<string, any>((m.suspended ? m.suspended() : []).map((e: any) => [e.id, e]));
	/**
	 * One batch as the broker would write it NOW, from the request's `drafts: [{ id, content }]` and the drafts as stored:
	 *   - ids: d<n>, none twice (refused, never silently merged), 1 to MEMORY_BATCH_MAX, put in THE draft order (sortDraftIds);
	 *   - every draft must exist (404) and be OPEN (409: confirmed, dismissed or expired since the page was drawn), and no owner
	 *     entry may already carry its id (409: a confirm whose draft status line failed after its write);
	 *   - kind, target, reason and refs come from the STORED draft, never the request; the owner edits match, title, cause, fix
	 *     and plans of an entry or supersede draft (validated and cleaned by the store exactly as it will store them: over-limit
	 *     text is 400); a retract draft carries no edit (its content is the current target's, which the retract line repeats).
	 * Returns the ordered drafts, the contents the entries will hold, their content hash and the purpose. Throws (400/404/409).
	 */
	function batchOf(m: CeremonyMemory, body: any) {
		const list = body?.drafts;
		if (!Array.isArray(list) || !list.length) throw new CeremonyError(400, "choose at least one draft");
		if (list.length > MEMORY_BATCH_MAX) throw new CeremonyError(400, `at most ${MEMORY_BATCH_MAX} drafts in one batch`);
		const sent = new Map<string, unknown>();
		for (const it of list) {
			if (!isObj(it) || typeof it.id !== "string" || !DRAFT_ID_RE.test(it.id)) throw new CeremonyError(400, "each draft needs an id (d<n>)");
			if (sent.has(it.id)) throw new CeremonyError(400, `draft ${it.id} is named twice`);
			sent.set(it.id, it.content);
		}
		const ids = sortDraftIds([...sent.keys()]);
		const current = new Map<string, any>(m.current().map((e: any) => [e.id, e]));
		const suspended = suspendedMap(m);
		// Fix round 3 (re-review N6): "already confirmed" is decided from the covered entries only, as reconciliation is; while it is
		// not known which entries the trail covers, nothing is decided (409, the fixed text GET /v1/memory uses too).
		const owned = m.ownedDrafts();
		if (owned === null) throw new CeremonyError(409, MEMORY_WITHHELD);
		const drafts = ids.map((id) => {
			const x = m.getDraft(id);
			if (!x) throw new CeremonyError(404, `no draft ${id}`);
			if (x.status !== "open") throw new CeremonyError(409, `draft ${id} is ${x.status}, not open: nothing was confirmed`);
			if (owned.has(id)) throw new CeremonyError(409, `draft ${id} was already confirmed into an entry`);
			// Fix round 1 (review I1): what a supersede or retract replaces must still be current (the page showed it). RSI R1 Task 2:
			// or suspended (a reinstate: suspended only). Each draft is judged against the memory as it stands before the batch; the
			// write prepares the batch in order, so drafts that name the same head may still be refused there (nothing written).
			if (x.kind !== "entry" && !headFor(x, current, suspended)) throw new CeremonyError(409, x.kind === "reinstate" ? targetNotSuspended(id, x.target) : targetGone(id, x.target));
			return x;
		});
		const contents: MemoryContent[] = drafts.map((x) => {
			const c = sent.get(x.id);
			if (repeatsHead(x.kind)) {
				if (c !== undefined && c !== null) throw new CeremonyError(400, `draft ${x.id} is a ${x.kind}: its content cannot be edited`);
				return entryContent(headFor(x, current, suspended)); // the line repeats the head's content (current or suspended)
			}
			if (!isObj(c)) throw new CeremonyError(400, `draft ${x.id} needs its content`);
			const v = m.validate({ match: c.match, title: c.title, cause: c.cause, fix: c.fix, plans: c.plans, refs: x.refs });
			if (!v.ok) throw new CeremonyError(400, `draft ${x.id}: ${v.why}`);
			return v.content;
		});
		// Fix round 1 (controller's addition): the hash covers each item's kind and target with its content (memory.ts batchHash),
		// the same form memoryWrite checks and the audit verifier recomputes. The purpose string's format is unchanged.
		// RSI R1 Task 5 (ruling T2d): drafts that rule each other out are refused here, at review, before any Touch ID.
		refuseClashes(m, drafts, contents);
		const hash = batchHash(drafts.map((x, i) => ({ kind: x.kind, ...(x.kind !== "entry" ? { target: x.target } : {}), ...contents[i] })));
		return { ids, drafts, contents, hash, purpose: memoryPurpose(ids, hash) };
	}
	/** A refusal a store call throws keeps its status here (400, 404, 409); a 500 (a broken file) answers only "internal error" on this
	 *  surface (handle(), fix round 1 M1), its detail going to the broker log. */
	const memCall = <T>(fn: () => T): T => { try { return fn(); } catch (e) { if (e instanceof MemoryError) throw new CeremonyError(e.status, e.message); throw e; } };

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
		// Roadmap 3.3 Task 3: the OPEN drafts in THE draft order (the page keeps this order; the routes sort again anyway), with
		// the limits the page shows. Expired drafts are marked expired by the store on this read and are not listed.
		[/^\/ceremony\/memory\/drafts$/, () => {
			const m = mem();
			const open = memCall(() => m.openDrafts());
			const order = sortDraftIds(open.map((x: any) => x.id));
			const byId = new Map(open.map((x: any) => [x.id, x]));
			const current = new Map<string, any>(memCall(() => m.current()).map((e: any) => [e.id, e]));
			const suspended = memCall(() => suspendedMap(m));
			return { origin, rp_id: RP_ID, drafts: order.map((id) => draftCard(byId.get(id), current, suspended, m.trialOf)),
				limits: { title: TITLE_MAX, cause: CAUSE_MAX, fix: FIX_MAX, batch: MEMORY_BATCH_MAX }, audit: footer() };
		}],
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
		// ---- roadmap 3.3 Task 3: memory drafts ----
		// Fix round 1 (review M8): GET /ceremony/memory/drafts and refused options calls are not charged to any limit, as plan GETs
		// are not; both read the files on every call and may append expiry or reconcile lines. Acceptable at loopback scale.
		// Options for a batch as the broker would write it NOW: the batch is checked first (a refusal is never charged to the
		// rate limit), then ONE challenge for memory:<sorted ids>:<content hash> at this origin. The cleaned contents go back
		// with the hash, so the page shows exactly what the Touch ID will sign (and stops when the cleaning changed a field).
		[/^\/ceremony\/memory\/options$/, (b) => {
			const m = mem();
			const x = memCall(() => batchOf(m, b));
			const o = limited("memory-options", () => d.wa().assertionOptions(x.purpose, origin));
			return { purpose_hash: x.hash, ids: x.ids, drafts: x.ids.map((id, i) => ({ id, kind: x.drafts[i].kind, content: x.contents[i] })), nonce: o.nonce, publicKey: o.publicKey };
		}],
		// Confirm: the batch re-derived from the drafts as they stand NOW (a draft edited after options gives another purpose;
		// one dismissed, expired or already confirmed is 409), the assertion verified for exactly that purpose at the broker's
		// origin (single-use challenge: a replay, another batch's assertion or a console-signed one is refused), then the
		// broker's one write path with the kept assertion; only then are the drafts marked confirmed. Nothing is written
		// unless every step before the write passed.
		[/^\/ceremony\/memory\/confirm$/, (b) => serial(async () => {
			const m = mem();
			const x = memCall(() => batchOf(m, b));
			const v = d.wa().verifyAssertion(b?.assertion, x.purpose, origin);
			// Kept on every entry of the batch and on its audit record, as plans keep theirs (plans.ts keepAssertion).
			const kept = { credential: v.credential.id, purpose: v.purpose, nonce: v.nonce, origin,
				authenticatorData: v.raw.authenticatorData, clientDataJSON: v.raw.clientDataJSON, signature: v.raw.signature };
			const items = x.drafts.map((dr: any, i: number) => ({ kind: dr.kind, content: repeatsHead(dr.kind) ? null : x.contents[i],
				meta: { author: "owner", draft: dr.id, assertion: kept, ...(dr.target !== undefined ? { target: dr.target } : {}), ...(dr.reason !== undefined ? { reason: dr.reason } : {}) } }));
			const written = await m.write(items, { author: "owner", drafts: x.ids, assertion: { via: "passkey", ...kept, approved_at: new Date(now()).toISOString() }, content_hash: x.hash });
			// The entries are written and covered by their audit record: the drafts are now confirmed (the write order stays:
			// entries and record first, status lines after). Fix round 1 (review I2): a status line that fails (or a draft that
			// expired between the check and here: the store allows expired -> confirmed when an owner entry carries its id) is
			// reported as `stuck`; the store's next read reconciles it (memory.ts draftsNow writes the missing line once, with a
			// LOG.md line), dismiss refuses it, and batchOf refuses a second confirm.
			const stuck: string[] = [];
			for (const id of x.ids) { try { m.setDraft(id, "confirmed"); } catch { stuck.push(id); } }
			const pairs = x.ids.map((id, i) => `${id} -> ${written[i]?.id ?? "?"}`).join(", ");
			await Promise.resolve(d.logmd(`Memory confirmed** (broker approval page, roadmap 3.3): ${pairs} by the owner with passkey \`${v.credential.fingerprint}\` (Touch ID; content ${x.hash.slice(0, 8)}).${stuck.length ? ` The draft status of ${stuck.join(", ")} could not be written now; the next read of the drafts marks ${stuck.length === 1 ? "it" : "them"} confirmed.` : ""}`)).catch(() => {});
			return { ok: true, purpose_hash: x.hash, entries: written.map((e: any, i: number) => ({ id: e.id, kind: e.kind, ...(e.target !== undefined ? { target: e.target } : {}), draft: x.ids[i] })), stuck };
		})],
		// Dismiss an OPEN draft: needs no passkey (any loopback caller reaches this route), exactly like the tokenless deny of a
		// pending plan: a confirmed, dismissed or expired draft is 409 (the store decides it), every real dismissal writes a
		// LOG.md line and counts towards a fixed-text push (at most one a minute).
		[/^\/ceremony\/memory\/drafts\/(d[1-9]\d{0,8})\/dismiss$/, (_b, mm) => serial(async () => {
			const m = mem();
			const x = memCall(() => m.setDraft(mm[1], "dismissed"));
			await Promise.resolve(d.logmd(`Memory draft dismissed** (broker approval page, roadmap 3.3): ${mm[1]} (no passkey; open drafts only).`)).catch(() => {});
			dismissals.hit();
			return { ok: true, draft: { id: x.id, status: x.status } };
		})],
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
			// Roadmap 3.3 Task 3: the memory store's refusals (MemoryError) keep their status too (400 over-limit text, 409 a draft
			// that is not open); a broken memory file (500) answers only "internal error", its detail to the broker log.
			const memError = e instanceof MemoryError && Number.isInteger(e.status) && e.status >= 400 && e.status < 600;
			const status = e instanceof CeremonyError || e instanceof WebAuthnError || verbError || memError ? e.status : 500;
			if (res.headersSent) { res.destroy(); return status; }
			if (e?.close === true) { res.setHeader("connection", "close"); res.once("finish", () => req.destroy()); }
			if (status === 500) d.warn?.(`ceremony: ${String(e?.stack ?? e).slice(0, 400)}`);
			// Fix round 1 (review M1): a 500 on this tokenless surface says only "internal error" (any local program reads it, and
			// a file-system error can name the Mac's home folder); the detail goes to the broker log (warn above).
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
		if (throttleHandle !== null && throttleHandle !== undefined) { try { clearTimer(throttleHandle); } catch { /* already gone */ } }
		throttleHandle = null; throttleTimer = false;
		const lines: string[] = [];
		// Plan denials first (as before), then memory draft dismissals (roadmap 3.3 Task 3), then the throttled requests.
		for (const b of [denies, dismissals]) { const l = b.stop(); if (l) lines.push(l); }
		if (throttledSinceLine) lines.push(`Ceremony throttled** (broker approval page): ${THROTTLE_TEXT}; ${throttledSinceLine} more request${throttledSinceLine === 1 ? "" : "s"} refused with 429 before the broker stopped.`);
		throttledSinceLine = 0;
		for (const l of lines) { try { await d.logmd(l); } catch { /* the record is best effort at shutdown */ } }
	}
	return { handle, footer, shutdown };
}
