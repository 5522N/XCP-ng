// ui.ts: everything the web interface needs from the agent's HTTP server (PLAN.md phase 4, read-only).
//
//   Login       The browser never sees AGENT_API_TOKEN. `node cli.ts ui` (on the Mac, which can read the
//               Keychain) asks POST /api/ui/login-code for a one-time code (2 min), then opens
//               /login?code=… ; the agent swaps it for a random session id in an HttpOnly, SameSite=Strict
//               cookie (30 days). Only a SHA-256 of each session id is stored, in a durable Session
//               document, so sessions survive restarts and a copy of the store cannot be replayed.
//               State-changing requests made with the cookie must also carry the header
//               "X-Requested-With: vmh000-ui" (a page on another origin cannot set it without CORS).
//   Static      /, /app.js, /app.css, /intersect/*.css, /fonts/*.ttf from web/ (whitelisted names only),
//               with a strict Content-Security-Policy: the page loads nothing from outside the agent.
//   Views       GET /api/view/<verb> proxies the broker's read verbs (vms, host, srs, networks, health,
//               backups, patch-status, log, lock; phase 9: inventory, guard, autopilot, sandboxes, and per VM with
//               ?name=: vm, vm-inventory, vm-stats, vm-activity), scrubbed again on the way out. vm-activity adds the
//               agent's own Watch-feed items that name the VM (mergeActivity below). Roadmap 3.2: audit (the broker's
//               signed audit trail, GET /v1/audit, ?verify=1 passes) read field by field by audit-view.ts.
//   Reports     (roadmap 2.3) GET /api/view/reports and /api/view/report/<id>: the incident reports from the agent's own
//               state (reports-view.ts), not proxied to the broker.
//   Digest      (roadmap 2.4 + 2.8) GET /api/view/digest?kind=since|daily|weekly[&id=][&since=ISO] and /api/view/digests?kind=
//               daily|weekly: the agent's own digests (digest-wire.ts), shaped by digest-view.ts. Opening kind=since records
//               a look: the console's with a session cookie, the session's with the bearer token (the CLI; ruling 4: the
//               CLI and MCP share one time). GET /api/view/capacity?from&to proxies /v1/capacity for the tab's tables.
//   Inventory   (phase 9) POST /api/inventory/refresh {"vm"?} asks the broker for a fresh inventory collection
//               (read-only on the guests, so no plan or approval); its 409 (one running) and 429 (too soon) pass through.
//   Stream      GET /api/conversations/<name>/stream?after=<entryId> is a Server-Sent Events stream fed by
//               pi-durable's conversation.watch(): new transcript entries and a summary of the live run
//               (busy, partial answer, running tools, why a run failed).
//   Approvals   (phase 5) GET /api/approvals lists the broker's plans (pending first). Since roadmap 3.2 stage 2
//               the console approves nothing: the owner approves on the broker's own page (each card links
//               to http://localhost:8471/approve/<plan id>), and approval-watch.ts wakes the waiting tool call.
//               POST …/deny needs no passkey and stays: after the broker records the denial, the waiting tool
//               call is woken with the signal vmh000.approval (writes.ts); the tool then asks the broker itself.
import { createHash, randomBytes } from "node:crypto";
import { readFileSync, existsSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { defineDoc } from "@earendil-works/pi-durable";
import { brokerGet, brokerPost, type BrokerConfig } from "./skills.ts";
import { SITE } from "./site.ts";
// scrubJson, not scrubAll, for every JSON reply and event below: its PEM pass stays inside one JSON string, so two guest
// journal lines in different Watch-feed items (or two sandbox outputs in different transcript entries) cannot cut away
// everything between them (F21).
import { scrubJson } from "./scrub.ts";
import { Approval, DECISION_KEY, taskIdOfKey } from "./writes.ts";
import { Feed } from "./duties.ts";
import { Ledger, ledgerList, recurringSection, setLedgerState } from "./ledger.ts";
import { REPORT_ID_RE, reportDetailView, reportsListView, type ReportsSnapshot } from "./reports-view.ts";
import { DIGEST_ID_RE, digestConsoleView, digestItemLabel, latestWithId, sinceParam, type DigestsLike } from "./digest-view.ts";
import { DECISION_ID_RE } from "./digest-extra.ts";
import { DecisionError } from "./digest-wire.ts";
import { restoresConsoleView, restoresFacts } from "./restores-view.ts";
import { biosFacts } from "./bios-view.ts";
// Roadmap 3.3: the incident memory's console view (memory-view.ts reads the broker's answer field by field).
import { byNewest, memoryFacts, memoryHistoryFacts, MEMORY_APPROVE, MEMORY_ID_RE } from "./memory-view.ts";
import { fixHoldWords, type EntryInsight } from "./memory-insight.ts";
// Roadmap 3.2: the audit trail's view (pure; it imports nothing from broker/, which the container does not hold).
import { auditConsoleView, auditFacts } from "./audit-view.ts";
// Atlas Task 18: a console send's own record by its request id (pure apart from one read; no text from the record).
import { readRequest, REQUEST_ID_RE } from "./send-request.ts";

const WEB_DIR = process.env.WEB_DIR ?? fileURLToPath(new URL("../web/", import.meta.url));
const SESSION_DAYS = 30;
const COOKIE = "vmh_session";
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

const Sessions = defineDoc<{ byHash: Record<string, number> }>({
	kind: "vmh000.ui-sessions", version: 1, scope: "session", history: "latest",
	initial: () => ({ byHash: {} }), checkpointWhen: () => true,
} as any);

const TYPES: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".ttf": "font/ttf", ".svg": "image/svg+xml" };
const SECURITY_HEADERS = {
	"content-security-policy": "default-src 'self'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
	"x-content-type-options": "nosniff", "referrer-policy": "no-referrer", "x-frame-options": "DENY",
};
// Phase 9: the console is split into ES modules at web/'s root (app.js, core.js, fleet.js ...), so any lower-case root
// .js name is served; still only names of letters, digits and "-" (no dots, slashes or "..": sendFile also checks the path).
// Every file matched here (each root .js included) is served WITHOUT sign-in (handle() runs before any session check, so
// the login page can load): never put anything secret or site-specific in web/; data reaches the page only through /api/.
// The 3D tab (phase 9, web/scene3d*.js, also root modules) adds exactly two more kinds of file: its stylesheet and the two
// vendored three.js files (MIT, web/vendor/r<release>/, loaded only when the 3D tab is first opened). The release is in
// the path because these files are cached for a day (an upgrade gets a new folder, never a mix of old and new files).
// Nothing else under vendor/ is served.
// Atlas phase 3 Task 1 (design P3-6): the folder may carry a letter (vendor/r185a/: the same core plus add-ons), and the map's
// three.js add-ons are served by NAME, a fixed list of nine files under addons/ (RoomEnvironment, the composer and bloom passes
// and the shaders they import; written by web-dev/vendor-addons.mjs). No wildcard: OutputPass and any other add-on file stay
// unserved, and no dot segment can match. Keep this a ONE-LINE literal: web-dev/serve-dev.mjs reads it from this source.
// Atlas phase 1 (Task 1): the console's stylesheets are a closed list, app, scene3d, atlas (the Atlas theme's tokens) and
// shell (the Atlas shell, from Task 3); any other root .css is not served.
const STATIC = /^\/([a-z][a-z0-9-]*\.js|(?:app|scene3d|atlas|shell)\.css|favicon\.svg|vendor\/r\d{1,4}[a-z]?\/(?:three\.(?:core|module)\.min\.js|addons\/(?:environments\/RoomEnvironment|postprocessing\/(?:EffectComposer|RenderPass|UnrealBloomPass|ShaderPass|Pass|MaskPass)|shaders\/(?:CopyShader|LuminosityHighPassShader))\.js)|login\.html|intersect\/[a-z-]+\.css|fonts\/[A-Za-z0-9\[\],-]+\.ttf)$/;
// Roadmap 3.2 stage 2: no passkey ceremony is relayed any more (registering, testing and approving are on the broker's own
// page at http://localhost:8471/approve/); the console only lists the registered passkeys (GET /api/passkeys, read only).
/** The verbs of the host plans that run for minutes to days: the console shows them as a running card (GET /api/approvals `running`). */
// Roadmap 2.2: host_bios too (a BIOS cooling experiment: one or two host cycles and a 30-minute watch).
const HOST_PLAN_VERBS = new Set(["host_maintenance", "host_guests_up", "host_firmware", "host_bios"]);
const VIEW_VERBS = new Set(["vms", "vm", "host", "srs", "networks", "health", "backups", "patch-status", "log", "lock",
	"inventory", "vm-inventory", "vm-stats", "vm-activity", "guard", "autopilot", "sandboxes", "hardware", "firmware", "metrics",
	"availability", "outages", "arc-gaps", "capacity",
	// Roadmap 2.7: the Backups tab's restore proofs (GET /v1/restores; no query passes: viewPath's fall-through is the bare verb).
	"restores",
	// Roadmap 2.2 (host_bios): the host tab's BIOS line and experiment cards (GET /v1/bios; no query passes).
	"bios",
	// Roadmap 3.2: the Audit tab (GET /v1/audit; only ?verify=1 passes, see viewPath).
	"audit",
	// Roadmap 3.3: the Memory tab (GET /v1/memory, the current entries and the open drafts' count). Final review I4: one query
	// passes, ?history=<m-id> (shape-checked in viewPath), for an entry's chain of supersedes and its retract.
	"memory"]);
/** Views that take a VM name (?name=), and the broker path each one reads. The broker validates the name against XO's
 *  list (404 for an unknown VM); the agent only refuses names that could change the path. */
const VM_VIEWS: Record<string, (encoded: string) => string> = {
	vm: (n) => `vms/${n}`,
	"vm-inventory": (n) => `vms/${n}/inventory`,
	"vm-stats": (n) => `vms/${n}/stats`,
	"vm-activity": (n) => `vms/${n}/activity`,
};
/** How many of the agent's own Watch-feed items vm-activity adds (newest first). */
const ACTIVITY_WATCH_MAX = 15;

/** A VM name the console may pass on: non-empty, at most 200 characters, no "/", and not "." or ".." (review fix 5:
 *  encodeURIComponent leaves those unchanged, so vm-inventory?name=.. became /v1/vms/../inventory, which the URL parser
 *  resolves to /v1/inventory). The name is put into a broker path, encoded. */
export function validVmName(name: unknown): name is string {
	return typeof name === "string" && name.length > 0 && name.length <= 200 && !name.includes("/") && name !== "." && name !== "..";
}

/** The console's metrics view (Wave 1.1): only series, from, to, points and list reach the broker, each validated, everything
 *  else is dropped. A bad series is refused (it would otherwise be a path or query injection); a loose from/to is dropped (the
 *  broker then uses its default range); points is an integer clamped to 10..1000; list is passed only when it is exactly "1", and
 *  unusual (roadmap 3.6: the chart's bands) likewise. */
const METRIC_SERIES = /^[a-z0-9._-]{1,80}\*?(,[a-z0-9._-]{1,80}\*?){0,79}$/;
const ISO_8601 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/;
function metricsViewPath(params: URLSearchParams): { path: string } | { error: string } {
	if (params.get("list") === "1") return { path: "metrics?list=1" };
	const parts: string[] = [];
	const series = params.get("series");
	if (series !== null) {
		if (!METRIC_SERIES.test(series)) return { error: "bad series" };
		parts.push(`series=${encodeURIComponent(series)}`);
	}
	for (const k of ["from", "to"]) {
		const v = params.get(k);
		if (v !== null && ISO_8601.test(v) && Number.isFinite(Date.parse(v))) parts.push(`${k}=${encodeURIComponent(v)}`);
	}
	const pt = params.get("points");
	if (pt !== null && /^\d{1,9}$/.test(pt)) parts.push(`points=${Math.min(Math.max(Number(pt), 10), 1000)}`);
	// Roadmap 3.6 (Explain this): the Trends chart's bands are the broker's unusual runs, served only with exactly unusual=1.
	if (params.get("unusual") === "1") parts.push("unusual=1");
	return { path: parts.length ? `metrics?${parts.join("&")}` : "metrics" };
}

/** The console's availability views (VM history and availability, roadmap 2.5/2.6). Each takes only the parameters named here,
 *  each validated; everything else is dropped, so nothing from the page can change the broker path or add a parameter.
 *    availability  ?vm=<uuid|name>&days=7|30      -> /v1/availability   (7-day figures and the badge, one VM or all)
 *    outages       ?vm=&from=&to=                 -> /v1/availability/outages   (a VM's history, newest first)
 *    arc-gaps      ?format=json|csv&from=&to=     -> /v1/availability/arc-gaps  (the CSV comes back inside the JSON)
 *  A bad value is refused (400) rather than dropped, except a loose from/to, which is dropped (the broker then uses its
 *  default range), as for metrics. */
const AV_PATHS: Record<string, string> = { availability: "availability", outages: "availability/outages", "arc-gaps": "availability/arc-gaps" };
function availabilityViewPath(verb: string, params: URLSearchParams): { path: string } | { error: string } {
	const parts: string[] = [];
	const vm = params.get("vm");
	if (vm !== null && vm !== "") {
		if (!validVmName(vm)) return { error: "bad VM name" };
		parts.push(`vm=${encodeURIComponent(vm)}`);
	}
	if (verb === "availability") {
		const days = params.get("days");
		if (days !== null && days !== "") { if (days !== "7" && days !== "30") return { error: "days must be 7 or 30" }; parts.push(`days=${days}`); }
	} else {
		for (const k of ["from", "to"]) {
			const v = params.get(k);
			if (v !== null && ISO_8601.test(v) && Number.isFinite(Date.parse(v))) parts.push(`${k}=${encodeURIComponent(v)}`);
		}
	}
	if (verb === "arc-gaps") {
		const f = params.get("format");
		if (f !== null && f !== "") { if (f !== "json" && f !== "csv") return { error: "format must be json or csv" }; parts.push(`format=${f}`); }
	}
	// Only the availability and outages views take a VM; arc-gaps is fleet-wide, so a vm for it is dropped.
	const kept = verb === "arc-gaps" ? parts.filter((x) => !x.startsWith("vm=")) : parts;
	return { path: kept.length ? `${AV_PATHS[verb]}?${kept.join("&")}` : AV_PATHS[verb] };
}

/** The Digest tab's capacity view (/v1/capacity for one digest's window): only from and to reach the broker, each a strict
 *  ISO time (a loose one is dropped, and the broker then uses its default, the last 24 h), as for metrics. */
function capacityViewPath(params: URLSearchParams): { path: string } {
	const parts: string[] = [];
	for (const k of ["from", "to"]) {
		const v = params.get(k);
		if (v !== null && ISO_8601.test(v) && Number.isFinite(Date.parse(v))) parts.push(`${k}=${encodeURIComponent(v)}`);
	}
	return { path: parts.length ? `capacity?${parts.join("&")}` : "capacity" };
}

/** The broker path for a console view, or why it is refused. `verb` must already be in VIEW_VERBS. Exported for tests. */
export function viewPath(verb: string, params: URLSearchParams): { path: string } | { error: string } {
	if (!VIEW_VERBS.has(verb)) return { error: "no such view" };
	if (verb === "log") return { path: `log?entries=${Math.min(Math.max(Number(params.get("entries") ?? 12) || 12, 1), 50)}` };
	if (verb === "metrics") return metricsViewPath(params);
	if (Object.hasOwn(AV_PATHS, verb)) return availabilityViewPath(verb, params);
	if (verb === "capacity") return capacityViewPath(params);
	// Roadmap 3.2: the broker verifies the whole chain only when asked (?verify=1); nothing else passes.
	if (verb === "audit") return { path: params.get("verify") === "1" ? "audit?verify=1" : "audit" };
	// Final review I4: the Memory tab's history of one entry (?history=m<n>, the entry id shape only); nothing else passes.
	if (verb === "memory") {
		const hist = params.get("history");
		if (hist === null) return { path: "memory" };
		if (!MEMORY_ID_RE.test(hist)) return { error: "bad entry id" };
		return { path: `memory?history=${hist}` };
	}
	if (Object.hasOwn(VM_VIEWS, verb)) {
		const name = params.get("name") ?? "";
		if (!validVmName(name)) return { error: "bad VM name" };
		return { path: VM_VIEWS[verb](encodeURIComponent(name)) };
	}
	return { path: verb };
}

/**
 * Atlas Task 17 (Codex 003-03): the console's vms view, the broker's list with each guest's ROLE as evidence establishes it:
 * "xo" when its address equals the site's Xen Orchestra address, "gateway" when it equals the sandbox gateway's (agent-gw on
 * the LAN), as the broker identifies the XO VM (inventory.ts policyOf: by address). Only the role WORD is added; the site
 * values are compared here and never sent (web/ is served without sign-in and holds no site value). Any role the broker or a
 * guest sent is replaced. A sandbox never takes a role: its address is written by the guest (the broker's policyOf checks the
 * sandbox tag first too). Works on a copy (the view cache keeps the broker's own body). A body that is not a list passes
 * through untouched. Exported for tests. `site` defaults to the agent's SITE (its xo and agw addresses).
 */
export function consoleVms(body: unknown, site: { xo: string; agw: string } = SITE): unknown {
	if (!Array.isArray(body)) return body;
	return body.map((v: any) => {
		if (!v || typeof v !== "object") return v;
		const ip = typeof v.ip === "string" ? v.ip : null, sandbox = Array.isArray(v.tags) && v.tags.includes("sandbox");
		const role = sandbox || ip === null ? null : ip === site.xo ? "xo" : ip === site.agw ? "gateway" : null;
		return { ...v, role };
	});
}

/** Roadmap 2.7, review M8: the console's restores view, built here by restores-view.ts from the broker's answer (facts only:
 *  no reason text, no copy names, a screenshot flag; each VM's proof state by the duty's rule). Throws on a malformed answer. */
export function consoleRestores(body: unknown, now = Date.now()) { return restoresConsoleView(restoresFacts(body), now); }

/** Roadmap 2.2 (host_bios): the console's BIOS view, the broker's GET /v1/bios read field by field by bios-view.ts (no
 *  read_error text, no run notes; verdicts and the sampling sentence verbatim when of their fixed shape). Throws on an answer
 *  that is not an object. */
export function consoleBios(body: unknown) { return biosFacts(body); }

/** Roadmap 3.3: the console's Memory view (and cli.ts memory's), the broker's GET /v1/memory read field by field by
 *  memory-view.ts: current entries newest first, every text field flattened and cut to the broker's limits, the open drafts'
 *  COUNT only (their text never reaches the agent) and the broker page where the owner confirms them. Never throws: an answer
 *  of another shape gives `error: true`. */
export function consoleMemory(body: unknown, insight?: MemoryInsightSnapshot | null) {
	const f = memoryFacts(body);
	// Task 5: each entry's computed figures (memory-insight.ts entryInsights, from the wiring's last computation): the fix
	// check in fixed words, possibly obsolete, the reports whose checked citation contradicted it. Absent: no figures.
	const by = insight && isObjU(insight.byId) ? insight.byId : null;
	const entries = byNewest(f.entries).map((e) => {
		const x = by && Object.hasOwn(by, e.id) ? by[e.id] : null;
		return x ? { ...e, insight: { verdict: x.hold.verdict, before14d: x.hold.before14d, since: x.hold.since, fixed_at: x.hold.fixed_at, words: fixHoldWords(x.hold), obsolete: x.obsolete, contradicted_in: x.contradicted_in, cited_in: x.cited_in, supersede_filed: x.supersede_filed === true } } : e;
	});
	// RSI R1 Task 5: the suspended entries in their own list (newest first), for the tab's "suspended" group.
	return { ...f, entries, suspended: byNewest(f.suspended ?? []), approve_at: MEMORY_APPROVE, ...(by && Number.isFinite(insight!.at) ? { insight_at: new Date(insight!.at).toISOString() } : {}) };
}
/** The wiring's last computation of the memory's figures (main.ts, every MEMORY_INSIGHT_MS): when, and per entry id. */
export type MemoryInsightSnapshot = { at: number; byId: Record<string, EntryInsight> };
const isObjU = (x: unknown): x is Record<string, any> => !!x && typeof x === "object" && !Array.isArray(x);

/** Roadmap 3.2: the console's Audit view, the broker's GET /v1/audit read field by field by audit-view.ts (no assertion blobs
 *  reach it: the broker's light view has none; hashes cut to 16 hex, digests to 8; free text flattened and cut). Never throws:
 *  an answer of another shape gives `error: true`. */
export function consoleAudit(body: unknown) { return auditConsoleView(auditFacts(body)); }

/** The largest boot screenshot passed on (the broker's own cap, restores.ts SCREENSHOT_MAX). */
const SHOT_MAX = 4 * 1024 * 1024;
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
/**
 * Roadmap 2.7, ruling M: the newest boot screenshot of one long-lived VM, fetched from the broker (GET /v1/restores/<uuid>/
 * screenshot, bearer token) for the signed-in console. Passed on only when it is what it claims: HTTP 200, content type
 * image/png, at most SHOT_MAX bytes, the PNG signature first. Never parsed or decoded here (R5: a guest drew it).
 * Returns the status for the console (400 bad uuid, 404 none, 502 broker away or a wrong answer) and, on 200, the bytes.
 */
export async function restoreShot(cfg: BrokerConfig, uuid: string, fetchFn: typeof fetch = fetch): Promise<{ status: number; type?: string; body?: Buffer; error?: string }> {
	if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(uuid)) return { status: 400, error: "bad uuid" };
	let r: Response;
	try { r = await fetchFn(`${cfg.url}/v1/restores/${uuid}/screenshot`, { headers: { authorization: `Bearer ${cfg.token}` }, signal: AbortSignal.timeout(30_000) }); }
	catch { return { status: 502, error: "the broker did not answer" }; }
	if (r.status === 404) return { status: 404, error: "no boot screenshot recorded for this VM" };
	if (r.status !== 200 || r.headers.get("content-type") !== "image/png") return { status: 502, error: `the broker answered HTTP ${r.status} without a PNG` };
	const len = Number(r.headers.get("content-length") ?? 0);
	if (len > SHOT_MAX) return { status: 502, error: "the screenshot is over the size limit" };
	const body = Buffer.from(await r.arrayBuffer());
	if (body.length > SHOT_MAX || body.length < PNG_SIG.length || !body.subarray(0, PNG_SIG.length).equals(PNG_SIG)) return { status: 502, error: "the broker's answer is not a PNG of the allowed size" };
	return { status: 200, type: "image/png", body };
}

/** True when `text` names the VM `vm` as a whole word, by EXACTLY the broker's rule for /v1/vms/<name>/activity (review
 *  fix 4: the two halves of one activity view must agree): case-sensitive, the name matched literally (escaped; names may
 *  hold brackets, dots or spaces), not preceded by a letter, digit, "_", "." or "-", and not followed by a letter, digit,
 *  "_" or "-", nor by "." or "/" plus a letter or digit. So "web-01" is not named by "my-web-01" or "web-01b", "xo" not by
 *  "lab.xo" or "xo.sh", while "xo." at a sentence end and "(xo)" still name it. */
export function namesVm(text: string, vm: string): boolean {
	if (!vm) return false;
	const esc = vm.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	return new RegExp(`(?<![A-Za-z0-9_.-])${esc}(?![A-Za-z0-9_-]|[./][A-Za-z0-9])`).test(text);
}

/** vm-activity: the broker's plans and LOG.md entries for one VM, plus the agent's own Watch-feed items whose text names
 *  it (`items` is the feed, newest LAST, as stored): `watch`, newest first, at most 15. Exported for tests. */
export function mergeActivity(body: any, items: unknown, vm: string): any {
	const feed = Array.isArray(items) ? items : [];
	const watch = feed.filter((i: any) => i && typeof i.text === "string" && namesVm(i.text, vm))
		.slice(-ACTIVITY_WATCH_MAX).reverse()
		.map((i: any) => ({ at: i.at, duty: i.duty, level: i.level, text: i.text }));
	return { ...(body && typeof body === "object" ? body : {}), watch };
}

type Deps = {
	harness: any; context: any; broker: BrokerConfig; log: (m: string) => void;
	/** Roadmap 3.2 (approval-watch.ts claim): called BEFORE this relay signals a plan's task; false = the watcher already
	 *  signalled it, so this relay does not (exactly one path signals a plan). Absent: the relay always signals. */
	claimWake?: (planId: string) => boolean;
	/** Task 5 (controller note 7): called when this relay's signal THREW after it claimed the plan, so the watcher's next scan
	 *  signals it instead (approval-watch.ts release). Absent: nothing is released. */
	releaseWake?: (planId: string) => void;
	/** Task 5 (fast start path): a console STOP/RELEASE plan just proposed and pending: approval-watch.ts track(). */
	trackStart?: (planId: string) => void;
	conversationByName: (name: string, create: boolean) => Promise<any>;
	simplify: (e: any) => any; textOf: (c: any) => string;
	/** Task 4b: the Incidents block for /api/watch (incidents-wire.ts incidentsView: counts, duties, VM names from scope;
	 *  never alert text). Optional so tests can build the UI without it. */
	incidents?: () => unknown;
	/** Incident reports (roadmap 2.3, Task 6): the wiring's mode and state, or undefined while reports are not wired in
	 *  (the list is then empty in mode off). Optional so tests and older wiring can build the UI without it. */
	reports?: () => ReportsSnapshot;
	/** Daily and weekly digest (Task 5): Task 4's createDigests object, or undefined while not wired in (the tab then reads
	 *  "digest off"). Only the members the routes use are named. */
	digests?: DigestsLike;
	/** The local time zone for the digest's labels; default the process's own (the container's TZ). Tests pin it. */
	tz?: string;
	/** Roadmap 3.3 Task 5: the memory's computed figures (main.ts keeps the last computation), for the Memory tab. Optional. */
	memoryInsight?: () => MemoryInsightSnapshot | null;
};
export function createUi(d: Deps) {
	const { harness, context } = d;
	const codes = new Map<string, number>(); // one-time login codes → expiry (memory only, 2 minutes)
	// View cache: every open console tab polls, and an uncached `health` runs SSH checks on dom0 and xo.
	// Health is kept 5 minutes (the agent's own host_health tool still runs fresh checks on request);
	// everything else 10 s.
	const viewCache = new Map<string, { at: number; body: unknown }>();
	// Phase 9: the inventory changes only every 6 h (or on a refresh, which drops it from the cache), but the console polls
	// it on every fleet page: 30 s; a VM's live rates 10 s; its activity 15 s.
	const VIEW_TTL: Record<string, number> = { health: 300_000, inventory: 30_000, "vm-inventory": 30_000, "vm-stats": 10_000, "vm-activity": 15_000 };

	const cookieOf = (req: IncomingMessage) => {
		const m = String(req.headers.cookie ?? "").match(new RegExp(`(?:^|;\\s*)${COOKIE}=([A-Za-z0-9_-]{20,100})`));
		return m?.[1];
	};
	/** True when the request carries a live session cookie. */
	async function hasSession(req: IncomingMessage): Promise<boolean> {
		const id = cookieOf(req);
		if (!id) return false;
		const doc = (await harness.snapshot(Sessions as any, context)) as any;
		const exp = doc?.byHash && Object.hasOwn(doc.byHash, sha(id)) ? doc.byHash[sha(id)] : undefined;
		return typeof exp === "number" && exp > Date.now();
	}
	/** Cookie-authenticated requests that change something must carry the custom header (CSRF guard). */
	const csrfOk = (req: IncomingMessage) => req.method === "GET" || req.headers["x-requested-with"] === "vmh000-ui";

	function sendFile(res: ServerResponse, rel: string) {
		const file = join(WEB_DIR, rel);
		if (!file.startsWith(WEB_DIR) || !existsSync(file)) { res.writeHead(404, SECURITY_HEADERS); return res.end("not found"); }
		const ext = rel.slice(rel.lastIndexOf("."));
		// Fonts and the vendored three.js (about 740 KB, pinned and never edited) may be cached for a day; the console's own
		// files are revalidated every time so a deploy shows at once.
		res.writeHead(200, { "content-type": TYPES[ext] ?? "application/octet-stream", "cache-control": ext === ".ttf" || rel.startsWith("vendor/") ? "max-age=86400" : "no-cache", ...SECURITY_HEADERS });
		res.end(readFileSync(file));
	}
	const json = (res: ServerResponse, status: number, body: unknown) => {
		res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...SECURITY_HEADERS });
		res.end(scrubJson(JSON.stringify(body)));
	};

	/** Summary of pi-durable's live run document ("pi.live", type LiveState in harness/live.d.ts, 1.7.0):
	 *  run (present while a run works), generation.message (the partial answer), generation.retry,
	 *  tools[] (slots: name, status pending|running|sleeping|waiting|done), compactions[], runFailure. */
	function liveSummary(live: any) {
		if (!live) return { busy: false };
		const gen = live.generation;
		const tools = (Array.isArray(live.tools) ? live.tools : []).filter((t: any) => t?.status !== "done")
			.map((t: any) => ({ name: t.name, status: t.status }));
		const compaction = Array.isArray(live.compactions) && live.compactions.length ? live.compactions[0] : undefined;
		return {
			busy: !!live.run,
			partial: gen?.message ? d.textOf(gen.message.content) : "",
			tools,
			retry: gen?.retry ? String(gen.retry.error ?? "").slice(0, 160) : undefined,
			compacting: compaction ? `${compaction.trigger}${compaction.blocking ? ", blocking" : ""}` : undefined,
			failure: live.runFailure ? `${live.runFailure.reason}${live.runFailure.detail ? `: ${String(live.runFailure.detail).slice(0, 160)}` : ""}` : undefined,
		};
	}

	/** Handle a UI route; returns true when it did. `apiAuthed` = valid bearer token. */
	async function handle(req: IncomingMessage, res: ServerResponse, url: URL, apiAuthed: boolean): Promise<boolean> {
		const p = url.pathname;
		// ---- one-time login code: bearer token only (the CLI on the Mac), never the cookie
		if (req.method === "POST" && p === "/api/ui/login-code") {
			if (!apiAuthed) { json(res, 401, { error: "bearer token required" }); return true; }
			const code = randomBytes(18).toString("base64url");
			codes.set(code, Date.now() + 120_000);
			d.log("ui: login code issued (valid 2 min, one use)");
			json(res, 200, { code, expires_in_s: 120, url: `/login?code=${code}` });
			return true;
		}
		// ---- swap the code for a session cookie
		if (req.method === "GET" && p === "/login") {
			// On 127.0.0.1 (AGENT_URL may point there), send the code on to localhost BEFORE it is used (finding E070):
			// the cookie set here would belong to 127.0.0.1, the "/" it redirects to is sent on to localhost (below),
			// where that cookie does not exist, and the one-time code would already be spent. Only a base64url code is
			// copied into the Location header; anything else goes to the plain login page.
			if (/^127\.0\.0\.1(:\d+)?$/.test(String(req.headers.host ?? ""))) {
				const raw = url.searchParams.get("code") ?? "";
				const q = /^[A-Za-z0-9_-]{1,100}$/.test(raw) ? `?code=${raw}` : "";
				res.writeHead(302, { location: `http://localhost:${String(req.headers.host).split(":")[1] ?? "8470"}/login${q}`, ...SECURITY_HEADERS });
				res.end();
				return true;
			}
			const code = url.searchParams.get("code") ?? "";
			const exp = codes.get(code);
			codes.delete(code);
			if (!exp || exp < Date.now()) { sendFile(res, "login.html"); return true; }
			const id = randomBytes(32).toString("base64url");
			const until = Date.now() + SESSION_DAYS * 86400_000;
			await harness.commit(async (tx: any) => {
				const doc = await tx.doc(Sessions);
				for (const [h, e] of Object.entries(doc.byHash)) if ((e as number) < Date.now()) delete doc.byHash[h]; // prune expired
				doc.byHash[sha(id)] = until;
			}, context);
			d.log("ui: session created (30 days)");
			res.writeHead(303, { location: "/", "set-cookie": `${COOKIE}=${id}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_DAYS * 86400}`, ...SECURITY_HEADERS });
			res.end();
			return true;
		}
		if (req.method === "POST" && p === "/api/ui/logout") {
			const id = cookieOf(req);
			if (id && csrfOk(req)) await harness.commit(async (tx: any) => { delete (await tx.doc(Sessions)).byHash[sha(id)]; }, context);
			res.writeHead(204, { "set-cookie": `${COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`, ...SECURITY_HEADERS });
			res.end();
			return true;
		}
		// ---- the console lives at http://localhost:8470: send the pages there. The session cookie is per host, so a tab left
		// on 127.0.0.1 from phase 4 would otherwise look signed in on one host and signed out on the other (2026-11-30; the
		// passkey ceremonies that first needed it moved to the broker's page in roadmap 3.2 stage 2).
		if (req.method === "GET" && (p === "/" || p === "/index.html" || p === "/passkeys") && /^127\.0\.0\.1(:\d+)?$/.test(String(req.headers.host ?? ""))) {
			res.writeHead(302, { location: `http://localhost:${String(req.headers.host).split(":")[1] ?? "8470"}${p}`, ...SECURITY_HEADERS });
			res.end();
			return true;
		}
		// ---- the browser reports a failed console action (a deny, a Stop) here, so a failure leaves a trace in the agent log
		if (req.method === "POST" && p === "/api/ui/client-error" && csrfOk(req) && await hasSession(req)) {
			const body = await new Promise<any>((resolve) => { let s = ""; req.on("data", (c) => { if (s.length < 4000) s += c; }); req.on("end", () => { try { resolve(JSON.parse(s)); } catch { resolve({}); } }); });
			const clip = (v: unknown) => String(v ?? "").replace(/[^\x20-\x7e]/g, "?").slice(0, 300);
			d.log(`ui: browser error during ${clip(body.what)}: ${clip(body.name)}: ${clip(body.message)} (page host ${clip(req.headers.host)}, ${clip(req.headers["user-agent"]).slice(0, 120)})`);
			res.writeHead(204, SECURITY_HEADERS); res.end();
			return true;
		}
		// ---- static files
		if (req.method === "GET" && (p === "/" || p === "/index.html")) { sendFile(res, (await hasSession(req)) ? "index.html" : "login.html"); return true; }
		if (req.method === "GET" && p === "/passkeys") { sendFile(res, (await hasSession(req)) ? "passkeys.html" : "login.html"); return true; }
		if (req.method === "GET" && STATIC.test(p)) { sendFile(res, p.slice(1)); return true; }
		return false;
	}

	/** Routes that need an authenticated caller (bearer or session); returns true when handled. `viaBearer` (task 9 review
	 *  M1): main.ts says the caller came with the bearer token (the CLI on the Mac) rather than a console session; only the
	 *  Stop record uses it, to name who stopped a cycle. */
	async function handleAuthed(req: IncomingMessage, res: ServerResponse, url: URL, viaBearer = false): Promise<boolean> {
		const p = url.pathname;
		let m: RegExpMatchArray | null;
		if (req.method === "GET" && p === "/api/passkeys") {
			try { json(res, 200, await brokerGet(d.broker, "passkeys")); } catch (e: any) { json(res, 502, { error: String(e?.message ?? e) }); }
			return true;
		}
		// ---- watch feed (phase 4b): duty statuses and the newest reports
		if (req.method === "GET" && p === "/api/watch") {
			const f = ((await harness.snapshot(Feed as any, context)) as any) ?? { items: [], status: {} };
			const n = Math.min(Math.max(Number(url.searchParams.get("items") ?? 50) || 50, 1), 300);
			// Roadmap 0.5: the recurring section (top 10 open fingerprints, with their cleaned patterns; the console renders
			// them as text, like the feed items).
			const l = ((await harness.snapshot(Ledger as any, context)) as any) ?? { byId: {} };
			json(res, 200, { status: f.status, items: f.items.slice(-n).reverse(), recurring: recurringSection(l, Date.now()), ...(d.incidents ? { incidents: d.incidents() } : {}) });
			return true;
		}
		// ---- the recurring-alert ledger (roadmap 0.5): every fingerprint; ack / fixed are notes in the agent's store only
		// (nothing on the host changes), so they need no Touch ID: a bearer token or a console session with its CSRF header.
		if (req.method === "GET" && p === "/api/ledger") {
			const l = ((await harness.snapshot(Ledger as any, context)) as any) ?? { byId: {} };
			json(res, 200, { entries: ledgerList(l, Date.now()) });
			return true;
		}
		if (req.method === "POST" && (m = p.match(/^\/api\/ledger\/([0-9a-f]{16})\/(ack|fixed)$/))) {
			const id = m[1], state = m[2] === "ack" ? "acknowledged" : "fixed";
			let ok = false;
			await harness.commit(async (tx: any) => { ok = setLedgerState(await tx.doc(Ledger), id, state, Date.now()); }, context);
			if (!ok) { json(res, 404, { error: `no ledger entry ${id}` }); return true; }
			d.log(`ui: ledger ${id} marked ${state}`);
			json(res, 200, { id, state });
			return true;
		}
		// ---- approvals (phase 5)
		if (req.method === "GET" && p === "/api/approvals") {
			try {
				const all = (await brokerGet(d.broker, "plans")) as any[];
				const pending = all.filter((x) => x.status === "pending" && Date.parse(x.expires) > Date.now());
				// A host plan can run for days (a power-off waits for the owner), so it must not fall off the 10 newest
				// decisions: `running` lists every executing or resuming host plan whatever its age, and `recent` leaves them out.
				const running = all.filter((x) => (x.status === "executing" || x.status === "resuming") && HOST_PLAN_VERBS.has(x.verb));
				// Quiet hours: a plan held until 09:00 can wait 11 hours, so it is listed first in `recent` whatever its age (its
				// row carries the withdraw button), then the 10 newest other decisions as before.
				const rest = all.filter((x) => !pending.includes(x) && !running.includes(x));
				const held = rest.filter((x) => x.status === "approved" && typeof x.held_until === "string");
				json(res, 200, { pending, recent: [...held, ...rest.filter((x) => !held.includes(x)).slice(0, 10)], running });
			} catch (e: any) { json(res, 502, { error: String(e?.message ?? e) }); }
			return true;
		}
		// ---- phase 10 stage 3: delegated windows (open ones) and the owner's Revoke (no passkey: closing is always safe).
		if (req.method === "GET" && p === "/api/delegations") {
			try { json(res, 200, await brokerGet(d.broker, "delegations?open=1")); }
			catch (e: any) { json(res, e?.status === 404 ? 404 : 502, { error: String(e?.message ?? e) }); }
			return true;
		}
		if (req.method === "POST" && (m = p.match(/^\/api\/delegations\/(w-[a-z0-9]{6,30})\/revoke$/))) {
			try {
				const w: any = await brokerPost(d.broker, `delegations/${m[1]}/revoke`, { reason: "revoked by the owner in the console" });
				d.log(`ui: window ${m[1]} revoked in the console`);
				json(res, 200, w);
			} catch (e: any) { json(res, e?.status === 404 ? 404 : 502, { error: String(e?.message ?? e) }); }
			return true;
		}
		// ---- the owner's emergency STOP and RELEASE (PHASE8.md 8c). The plan acts for the administrator "ops": a
		// sandbox is paused at once (policy); any other VM, and every release, waits for the owner's Touch ID on the broker's
		// approval page (the card links to it). No agent tool waits for it: approval-watch.ts starts it within a few seconds of
		// the approval (startHarnessPlan), with the minute loop (startApprovedHarnessPlans) as the fallback.
		if (req.method === "POST" && (m = p.match(/^\/api\/vms\/([^/]{1,200})\/(contain|release)$/))) {
			const body = await new Promise<any>((resolve) => { let s = ""; req.on("data", (c) => { if (s.length < 8_000) s += c; }); req.on("end", () => { try { resolve(s ? JSON.parse(s) : {}); } catch { resolve({}); } }); });
			let name: string;
			try { name = decodeURIComponent(m[1]); } catch { json(res, 400, { error: "bad VM name" }); return true; }
			const reason = typeof body.reason === "string" ? body.reason.slice(0, 200) : "";
			try {
				const plan: any = await brokerPost(d.broker, "plans", { verb: m[2] === "contain" ? "vm_contain" : "vm_release",
					args: { name, reason: reason || (m[2] === "release" ? "released by the owner in the console" : ""), ...(m[2] === "contain" && body.mode === "shutdown" ? { mode: "shutdown" } : {}) },
					as_owner: "ops", key: `console-${m[2]}-${Date.now()}` });
				const done: any = plan.status === "approved" ? await brokerPost(d.broker, `plans/${plan.id}/execute`, {}) : plan;
				// Fast start path (Task 5): tell the watcher at once, so it reads every few seconds and starts the plan the moment
				// the owner approves it on the broker page (it would otherwise first see it at its next idle scan, up to a minute).
				if (plan.status === "pending") d.trackStart?.(String(plan.id));
				d.log(`ui: console ${m[2]} ${name}: plan ${plan.id} ${done.status}`);
				json(res, 200, { plan: done });
			} catch (e: any) { json(res, [400, 403, 404, 409].includes(e?.status) ? e.status : 502, { error: String(e?.message ?? e) }); }
			return true;
		}
		// Roadmap 3.2 stage 2: the console's deny (and the withdrawal of an approved plan not yet started). No passkey: a denial
		// is always safe. Approving is NOT routed here at all any more (the broker's page only).
		if (req.method === "POST" && (m = p.match(/^\/api\/approvals\/(p-[a-z0-9]{10,40})\/deny$/))) {
			const body = await new Promise<any>((resolve) => { let s = ""; req.on("data", (c) => { if (s.length < 32_000) s += c; }); req.on("end", () => { try { resolve(s ? JSON.parse(s) : {}); } catch { resolve({}); } }); });
			const id = m[1];
			try {
				const plan: any = await brokerPost(d.broker, `plans/${id}/deny`, { reason: typeof body.reason === "string" ? body.reason.slice(0, 200) : undefined });
				// Wake the waiting tool call. Its task id comes from the plan's key (digits only, checked), never
				// from the request. The tool ignores the value and asks the broker, so a lost or extra signal is harmless.
				const taskId = taskIdOfKey(plan.key);
				// Exactly one path signals (approval-watch.ts claim); a signal that throws gives the claim back (note 7), so the
				// watcher's next scan signals the call instead of it sleeping until the plan's expiry.
				let threw = false;
				const woke = taskId === undefined ? "no task" : !(d.claimWake?.(id) ?? true) ? "already signalled by the approval watch"
					: await harness.signal(taskId, Approval, DECISION_KEY, { outcome: plan.status === "approved" ? "approved" : "denied" }, context).catch((e: any) => { threw = true; return `error: ${e?.message ?? e}`; });
				if (threw) d.releaseWake?.(id);
				d.log(`ui: plan ${id} ${plan.status}; wake: ${typeof woke === "string" ? woke : JSON.stringify(woke)}`);
				json(res, 200, { plan, wake: typeof woke === "string" ? woke : (woke as any)?.kind ?? woke });
			} catch (e: any) {
				d.log(`ui: plan ${id} deny refused: ${String(e?.message ?? e)}`);
				json(res, [400, 404, 409].includes(e?.status) ? e.status : 502, { error: String(e?.message ?? e) });
			}
			return true;
		}
		// ---- a running host plan (host_maintenance, host_guests_up, host_firmware, host_bios): its last job lines, and the owner's Stop.
		// Stop needs no Touch ID (it only ends a cycle early at the next safe point, never changes the host by itself) and is
		// NEVER an MCP or model tool: only this console route and the CLI reach it. The broker refuses a Stop of any other
		// verb (409) and says when the plan is unknown (404); both are passed through.
		if (req.method === "GET" && (m = p.match(/^\/api\/plans\/(p-[a-z0-9]{10,40})\/job$/))) {
			// lines: whole number, clamped to 1..40 (not a number means the default 15). The broker's output may quote guest
			// or iLO text: it goes to the console as JSON and is shown there with textContent only.
			const asked = Number.parseInt(url.searchParams.get("lines") ?? "", 10);
			const n = Number.isFinite(asked) ? Math.min(40, Math.max(1, asked)) : 15;
			// Task 9 review M2: this route exists for the running host plans' cards only, so a plan of any other verb (a
			// vm_exec's guest output, say) is 404 here; the broker names the verb in its reply, and a reply without one is 404 too.
			try {
				const body: any = await brokerGet(d.broker, `plans/${m[1]}/job?lines=${n}`);
				if (!HOST_PLAN_VERBS.has(String(body?.verb))) { json(res, 404, { error: `plan ${m[1]} is not a host plan` }); return true; }
				json(res, 200, body);
			}
			catch (e: any) { json(res, [404, 409].includes(e?.status) ? e.status : 502, { error: String(e?.message ?? e) }); }
			return true;
		}
		if (req.method === "POST" && (m = p.match(/^\/api\/plans\/(p-[a-z0-9]{10,40})\/stop$/))) {
			try {
				const r: any = await brokerPost(d.broker, `plans/${m[1]}/stop`, { by: viaBearer ? "owner (CLI)" : "owner (console)" });
				d.log(`ui: plan ${m[1]} stop requested ${viaBearer ? "from the CLI" : "in the console"}`);
				json(res, 200, r);
			} catch (e: any) { json(res, [404, 409].includes(e?.status) ? e.status : 502, { error: String(e?.message ?? e) }); }
			return true;
		}
		// ---- incident reports (roadmap 2.3, Task 6; reports-view.ts): the agent's own state, read fresh (never cached, never
		// the broker). Before the generic view route, which would refuse "reports" as no such broker view.
		if (req.method === "GET" && p === "/api/view/reports") { json(res, 200, reportsListView(d.reports?.())); return true; }
		// ---- daily and weekly digest (Task 5; digest-view.ts): the agent's own store and live view, never cached (the live
		// view's end is "now"). Off (AGENT_DIGEST=off, or not wired) is a 200 { mode: "off" }, so the tab can say "digest off"
		// rather than show an error; latest() alone could not tell "off" from "none stored yet".
		if (req.method === "GET" && (p === "/api/view/digest" || p === "/api/view/digests")) {
			const dg = d.digests;
			if (!dg || dg.mode === "off") { json(res, 200, { mode: "off" }); return true; }
			const kind = url.searchParams.get("kind") ?? (p === "/api/view/digest" ? "since" : "");
			if (p === "/api/view/digests") {
				if (kind !== "daily" && kind !== "weekly") { json(res, 400, { error: "kind must be daily or weekly" }); return true; }
				json(res, 200, { mode: "on", kind, items: dg.list(kind).slice(0, 120).map((id) => ({ id, label: digestItemLabel(kind, id) })) });
				return true;
			}
			if (kind === "since") {
				const from = sinceParam(url.searchParams.get("since"));
				if (from !== undefined && !Number.isFinite(from)) { json(res, 400, { error: "since must be an ISO time such as 2026-12-11T09:00:00Z" }); return true; }
				const who = viaBearer ? "session" : "console";
				try {
					const x = await dg.since(from, who);
					// The look is recorded only once the view was built, and at the view's own end (recording it first would make
					// the start "not a past time"). The console passes the start it opened with on every repaint (since=), so a
					// look recorded each minute while the tab stays open never shrinks the window on show.
					dg.looked(who, typeof x?.to === "number" ? x.to : Date.now());
					json(res, 200, digestConsoleView(x, null, d.tz));
				} catch (e: any) {
					if (e?.message === "digest off") { json(res, 200, { mode: "off" }); return true; }
					// A fixed reason: an error's own text could carry a path or a broker answer.
					d.log(`ui: digest live view failed (${String(e?.code ?? e?.name ?? "error").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 40)})`);
					json(res, 502, { error: "the live digest could not be built now" });
				}
				return true;
			}
			if (kind !== "daily" && kind !== "weekly") { json(res, 400, { error: "kind must be since, daily or weekly" }); return true; }
			const id = url.searchParams.get("id");
			if (id !== null && id !== "" && !DIGEST_ID_RE[kind].test(id)) { json(res, 400, { error: "bad digest id" }); return true; }
			const hit = id ? (() => { const x = dg.get(kind, id); return x ? { id, d: x } : null; })() : latestWithId(dg, kind);
			if (!hit) { json(res, 404, { error: id ? `no ${kind} digest ${id}` : `no ${kind} digest yet` }); return true; }
			json(res, 200, digestConsoleView(hit.d, hit.id, d.tz));
			return true;
		}
		// ---- the owner's decisions (Task 6b, ambition 5; digest-wire.ts decisionsStore): decisions.json in the agent volume. Read by
		// the console or the CLI; WRITTEN only through cli.ts decision add|done (spec: "written only through cli.ts"), so the
		// two POST routes take the bearer token alone (403 for a console session). Not an MCP tool, never the model's.
		if ((req.method === "GET" && p === "/api/decisions") || (req.method === "POST" && (p === "/api/decisions" || /^\/api\/decisions\/[^/]{1,40}\/done$/.test(p)))) {
			const dg = d.digests;
			if (!dg || dg.mode === "off" || !dg.decisions) { json(res, req.method === "GET" ? 200 : 409, req.method === "GET" ? { mode: "off" } : { error: "digest off" }); return true; }
			if (req.method === "POST" && !viaBearer) { json(res, 403, { error: "decisions are written only through cli.ts decision add|done" }); return true; }
			try {
				if (req.method === "GET") { json(res, 200, { mode: "on", items: dg.decisions.list() }); return true; }
				if (p === "/api/decisions") {
					const body = await new Promise<any>((resolve) => { let s = ""; req.on("data", (c) => { if (s.length < 4_000) s += c; }); req.on("end", () => { try { resolve(s ? JSON.parse(s) : {}); } catch { resolve({}); } }); });
					const x = dg.decisions.add(body?.due, body?.text);
					d.log(`ui: decision ${x.id} added (due ${x.due})`);
					json(res, 200, { decision: x });
					return true;
				}
				const id = p.split("/")[3];
				if (!DECISION_ID_RE.test(id)) { json(res, 400, { error: "bad decision id" }); return true; }
				const x = dg.decisions.done(id);
				if (!x) { json(res, 404, { error: `no open decision ${id}` }); return true; }
				d.log(`ui: decision ${id} done`);
				json(res, 200, { decision: x });
			} catch (e: any) {
				// A refused request (DecisionError: bad date or text, unreadable file) has a fixed message, safe to show; anything else is not.
				if (e instanceof DecisionError) { json(res, 400, { error: e.message }); return true; }
				if (e?.message === "digest off") { json(res, 409, { error: "digest off" }); return true; }
				d.log(`ui: decisions failed (${String(e?.code ?? e?.name ?? "error").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 40)})`);
				json(res, 500, { error: "the decisions file could not be changed now" });
			}
			return true;
		}
		if (req.method === "GET" && (m = p.match(/^\/api\/view\/report\/([^/]{1,64})$/))) {
			if (!REPORT_ID_RE.test(m[1])) { json(res, 400, { error: "bad report id" }); return true; }
			const r = reportDetailView(d.reports?.(), m[1]);
			if (!r) { json(res, 404, { error: `no report ${m[1]}` }); return true; }
			json(res, 200, r);
			return true;
		}
		// Roadmap 2.7, ruling M: a long-lived VM's newest boot screenshot for its proof card. Signed in only (this handler runs
		// after the session or bearer check; the open static paths never reach it). image/png with the console's security
		// headers, never cached; restoreShot checks type, size and signature. An <img> asks with the session cookie (a GET).
		if (req.method === "GET" && (m = p.match(/^\/api\/restores\/([0-9a-f-]{36})\/screenshot$/))) {
			const r = await restoreShot(d.broker, m[1]);
			if (r.status !== 200 || !r.body) { json(res, r.status, { error: r.error ?? "no screenshot" }); return true; }
			res.writeHead(200, { "content-type": "image/png", "content-length": String(r.body.length), "cache-control": "no-store", ...SECURITY_HEADERS });
			res.end(r.body);
			return true;
		}
		if (req.method === "GET" && (m = p.match(/^\/api\/view\/([a-z-]+)$/))) {
			if (!VIEW_VERBS.has(m[1])) { json(res, 404, { error: "no such view" }); return true; }
			const target = viewPath(m[1], url.searchParams);
			if ("error" in target) { json(res, 400, { error: target.error }); return true; }
			const verb = target.path;
			// vm-activity: only the broker's part is cached; the Watch-feed items are read fresh from the agent's own store.
			const finish = async (body: unknown) => {
				if (m![1] === "vms") return consoleVms(body); // (Atlas Task 17: the role word from the site's addresses)
				if (m![1] === "restores") return consoleRestores(body);
				if (m![1] === "bios") return consoleBios(body);
				// Final review I4: ?history=<id> is the chain of one entry (memory-view.ts memoryHistoryFacts), text only.
				if (m![1] === "memory") return url.searchParams.has("history") ? memoryHistoryFacts(body) : consoleMemory(body, d.memoryInsight?.() ?? null);
				if (m![1] === "audit") return consoleAudit(body);
				if (m![1] !== "vm-activity") return body;
				const f = ((await harness.snapshot(Feed as any, context)) as any) ?? {};
				return mergeActivity(body, f.items, url.searchParams.get("name") ?? "");
			};
			const ttl = VIEW_TTL[m[1]] ?? 10_000;
			// Metrics views are never cached: their key carries from/to (which move on every call), so they would never hit,
			// and each stored one only crowds the small cache that the fixed views share.
			// The availability views are not cached either (their answer carries "now": a badge's minutes, an open outage's length).
			// Capacity (the Digest tab) is not cached either: the broker keeps its own 60 s cache per window.
			const cached = m[1] !== "metrics" && m[1] !== "capacity" && !Object.hasOwn(AV_PATHS, m[1]);
			const hit = cached ? viewCache.get(verb) : undefined;
			try {
				if (hit && Date.now() - hit.at < ttl) { json(res, 200, await finish(hit.body)); return true; }
				const body = await brokerGet(d.broker, verb);
				if (cached) viewCache.set(verb, { at: Date.now(), body });
				json(res, 200, await finish(body));
			}
			// The broker's 400 (bad name) and 404 (unknown VM) pass through; anything else is the broker or XO being away.
			catch (e: any) { json(res, [400, 404, 409].includes(e?.status) ? e.status : 502, { error: String(e?.message ?? e) }); }
			return true;
		}
		// ---- phase 9: ask the broker for a fresh inventory collection (all VMs, or one). Read-only on the guests, so no
		// plan or approval; the broker allows one collection at a time (409) and the same scope once in 2 minutes (429).
		// main.ts has already checked the caller (bearer, or a session with the CSRF header).
		if (req.method === "POST" && p === "/api/inventory/refresh") {
			const body = await new Promise<any>((resolve) => { let s = ""; req.on("data", (c) => { if (s.length < 8_000) s += c; }); req.on("end", () => { try { resolve(s ? JSON.parse(s) : {}); } catch { resolve({}); } }); });
			const vm = body?.vm;
			if (vm !== undefined && vm !== null && vm !== "" && !validVmName(vm)) { json(res, 400, { error: "bad VM name" }); return true; }
			try {
				const r = await brokerPost(d.broker, "inventory/refresh", validVmName(vm) ? { vm } : {});
				// Drop the cached inventory views, so the console sees the new collection as soon as the broker has it.
				for (const k of [...viewCache.keys()]) if (k === "inventory" || k.endsWith("/inventory")) viewCache.delete(k);
				d.log(`ui: inventory refresh asked for ${validVmName(vm) ? vm : "all VMs"}`);
				json(res, 200, r);
			} catch (e: any) { json(res, [400, 404, 409, 429].includes(e?.status) ? e.status : 502, { error: String(e?.message ?? e) }); }
			return true;
		}
		// ---- older entries for the console (Atlas phase 2 Task 7): GET /api/conversations/<name>/entries?before=<id>&limit=<n>.
		// main.ts's guard has already checked the bearer token or the session cookie before handleAuthed runs, and the route
		// only reads. It answers ONLY when `before` is present: without it this returns false and main.ts's own
		// `entries?after=` route (the CLI's, unchanged) answers. Same simplify as the stream; json() scrubs the reply.
		// `before` is an entry id (no leading zero, at most 15 digits); `limit` is 1 to 3 digits, default 100, clamped to
		// 1..200. One more than `limit` is read, to say whether still older entries exist (`more`). Entries come back ascending.
		if (req.method === "GET" && (m = p.match(/^\/api\/conversations\/([a-z0-9][a-z0-9-]{0,40})\/entries$/)) && url.searchParams.has("before")) {
			const beforeRaw = url.searchParams.get("before") ?? "", limitRaw = url.searchParams.get("limit") ?? "100";
			if (!/^[1-9][0-9]{0,14}$/.test(beforeRaw)) { json(res, 400, { error: "bad before" }); return true; }
			if (url.searchParams.has("after")) { json(res, 400, { error: "before and after cannot be combined" }); return true; }
			if (!/^[0-9]{1,3}$/.test(limitRaw)) { json(res, 400, { error: "bad limit" }); return true; }
			const limit = Math.min(Math.max(Number(limitRaw), 1), 200), before = Number(beforeRaw);
			const conv = await d.conversationByName(m[1], false);
			if (!conv) { json(res, 404, { error: `no conversation called ${m[1]}` }); return true; }
			try {
				const page: any = await conv.entries({ order: "descending", maxEntryId: before - 1 }, limit + 1, undefined, context);
				const items = [...page.items].reverse();
				const more = items.length > limit;
				json(res, 200, { conversation: m[1], entries: (more ? items.slice(1) : items).map(d.simplify), more });
			} catch (e: any) { d.log(`ui: older entries of ${m[1]} failed: ${String(e?.message ?? e).slice(0, 200)}`); json(res, 502, { error: "entries could not be read" }); }
			return true;
		}
		// ---- one console send, by its own request id (Atlas Task 18; Codex H1, ST-7): GET /api/conversations/<name>/requests/<id>
		// → { state: queued | placed | done | withdrawn | unknown, entry? } from pi-durable's submission record (send-request.ts).
		// The composer's Check and its stream settle a send ONLY on the entry its request id maps to, never on matching text.
		// main.ts's guard has already checked the bearer token or the session cookie; the route only reads (so the read-only
		// rules of incident-* and explain-* do not apply: reading changes nothing). The id must be the console's UUID form (400
		// before any read); the conversation must exist (404). Nothing of the record but the state and the entry id is returned.
		if (req.method === "GET" && (m = p.match(/^\/api\/conversations\/([a-z0-9][a-z0-9-]{0,40})\/requests\/([^/]*)$/))) {
			if (!REQUEST_ID_RE.test(m[2])) { json(res, 400, { error: "bad request id" }); return true; }
			const conv = await d.conversationByName(m[1], false);
			if (!conv) { json(res, 404, { error: `no conversation called ${m[1]}` }); return true; }
			try { json(res, 200, await readRequest(conv, m[2], context)); }
			catch (e: any) { d.log(`ui: request read in ${m[1]} failed: ${String(e?.message ?? e).slice(0, 200)}`); json(res, 502, { error: "the request could not be read" }); }
			return true;
		}
		if (req.method === "GET" && (m = p.match(/^\/api\/conversations\/([a-z0-9][a-z0-9-]{0,40})\/stream$/))) {
			const conv = await d.conversationByName(m[1], false);
			if (!conv) { json(res, 404, { error: `no conversation called ${m[1]}` }); return true; }
			const afterRaw = url.searchParams.get("after") ?? "0";
			let last = /^[0-9]{1,15}$/.test(afterRaw) ? Number(afterRaw) : 0;
			// Register the close handler BEFORE any await, so a client that leaves during set-up does not leak a watch.
			let closed = false, watch: any, ping: any;
			req.on("close", () => { closed = true; clearInterval(ping); watch?.stop().catch(() => {}); });
			res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store", connection: "keep-alive", ...SECURITY_HEADERS });
			const event = (type: string, data: unknown) => res.write(`event: ${type}\ndata: ${scrubJson(JSON.stringify(data))}\n\n`);
			// Everything below runs AFTER the 200 event-stream headers are sent, so a throw must not leave this route:
			// main.ts's catch-all would call writeHead again, which throws ERR_HTTP_HEADERS_SENT inside its catch, and the
			// unhandled rejection ends the agent process (finding E071; a storage or library error in conv.entries() or
			// conv.watch() is enough). Instead the stream is ended here; the page's EventSource reconnects by itself.
			try {
				// Backlog: the NEWEST 200 entries after `after`, sent oldest first. If there were more, a "gap" event
				// tells the page that earlier entries were not loaded (long conversations open on the latest messages).
				const BACKLOG = 200;
				const page: any = await conv.entries({ order: "descending", ...(last ? { minEntryId: last + 1 } : {}) }, BACKLOG, undefined, context);
				const items = [...page.items].reverse();
				if (items.length === BACKLOG) event("gap", { before: items[0].id });
				if (items.length) { event("entries", items.map(d.simplify)); last = items.at(-1).id; }
				if (closed) return true;
				watch = await conv.watch(context);
				if (closed) { watch.stop().catch(() => {}); return true; }
				let lastLive = "";
				const onValue = (value: any) => {
					const fresh = (value?.entries ?? []).filter((e: any) => typeof e?.id === "number" && e.id > last);
					if (fresh.length) { event("entries", fresh.map(d.simplify)); last = fresh.at(-1).id; }
					const live = JSON.stringify(liveSummary(value?.docs?.["pi.live"]));
					if (live !== lastLive) { lastLive = live; res.write(`event: live\ndata: ${scrubJson(live)}\n\n`); }
				};
				onValue(watch.value);
				watch.start(async (call: any) => {
					if (call.kind !== "value") return;
					onValue(call.value);
				});
				ping = setInterval(() => res.write(": ping\n\n"), 20_000);
			} catch (e: any) {
				d.log(`ui: stream ${m[1]} failed after its headers were sent: ${String(e?.message ?? e).slice(0, 200)}`);
				closed = true; clearInterval(ping); watch?.stop().catch(() => {});
				// The page's EventSource reconnects by itself after a few seconds; ask it to wait 30 s, so a lasting storage
				// error costs one log line and one entries() call per tab every 30 s, not every ~3 s (review finding 5).
				res.end("retry: 30000\n\n");
			}
			return true;
		}
		return false;
	}

	return { handle, handleAuthed, hasSession, csrfOk };
}

/** Phase 11: plans with no agent tool waiting for them, which the agent starts once the owner approves them (since roadmap
 *  3.2 stage 2 always on the broker's page): the console's own (console-…), and those a harness made through `sbx` (sbx:…)
 *  or MCP (mcp:…). approval-watch.ts starts one within a few seconds of its approval; startApprovedHarnessPlans (every
 *  minute) is the fallback. Both go through startHarnessPlan. */
export function runsAfterApproval(key: unknown): boolean {
	return typeof key === "string" && /^(console-|sbx:|mcp:)/.test(key);
}

/** A once-only claim on starting a plan (approval-watch.ts createOnce): true for the first caller, false after; release()
 *  gives it back after a failed start. */
export type StartOnce = { claim: (id: string) => boolean; release: (id: string) => void };

/** The ONE start code for an approved plan with no waiting tool (Task 5, fast start path): used by the minute loop below and
 *  by approval-watch.ts the moment it sees such a plan approved. Skipped (no call): any other status, an agent's own plan
 *  (its tool runs it), a malformed id, a plan the broker holds for quiet hours (the broker starts it at 09:00 itself), or a
 *  plan whose start the other path has already claimed (`once`: exactly one start). The claim is taken BEFORE the execute and
 *  kept once it succeeds; a failed start (a held lock 423, a broker error) releases it, so a later round retries.
 *  @returns "started", "waiting" (the start failed: try again later) or "skipped". Never throws. */
export async function startHarnessPlan(broker: BrokerConfig, p: any, log: (m: string) => void, once?: StartOnce): Promise<"started" | "waiting" | "skipped"> {
	const id = String(p?.id ?? "");
	// The broker's plan id shape exactly (broker.ts PLAN: p- and 10 to 40 lower-case letters or digits; final review minor).
	if (p?.status !== "approved" || !runsAfterApproval(p.key) || !/^p-[a-z0-9]{10,40}$/.test(id)) return "skipped";
	// Quiet hours: a plan the broker holds until 09:00 is the broker's to start (it does so itself); executing it every
	// minute all night would only collect 423s.
	if (typeof p.held_until === "string") return "skipped";
	if (once && !once.claim(id)) return "skipped";
	try { await brokerPost(broker, `plans/${id}/execute`, {}); log(`approved plan ${id} started`); return "started"; }
	catch (e: any) {
		once?.release(id);
		if (e?.status !== 423) log(`approved plan ${id} not started: ${String(e?.message ?? e).slice(0, 160)}`);
		return "waiting";
	}
}

/** Phase 11: start every APPROVED plan that has no tool waiting for it (runsAfterApproval: console, sbx, MCP), e.g. one
 *  the owner approved while the operation lock was held, or while the agent was down. Called every minute by main.ts: the
 *  FALLBACK since Task 5 (approval-watch.ts starts such a plan within seconds when it saw it pending). A held lock (423)
 *  waits for the next round; any other refusal is logged. Never touches the agent's own plans (their tools run them).
 *  `once` is the claim it shares with the watcher, so a plan is started exactly once. */
export async function startApprovedHarnessPlans(broker: BrokerConfig, log: (m: string) => void, once?: StartOnce): Promise<{ started: number; waiting: number }> {
	const list: any = await brokerGet(broker, "plans?status=approved");
	let started = 0, waiting = 0;
	for (const p of Array.isArray(list) ? list : []) {
		const r = await startHarnessPlan(broker, p, log, once);
		if (r === "started") started++; else if (r === "waiting") waiting++;
	}
	return { started, waiting };
}
