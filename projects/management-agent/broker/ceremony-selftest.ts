// ceremony-selftest.ts: checks for the broker's approval page and its tokenless /ceremony/ routes (roadmap 3.2, Task 3).
//
// Called from broker.ts --selftest through its check(). Everything here is scratch: a passkey store in a temporary folder
// (software P-256 keys, never the live passkeys.json), a plan store in the same folder with FAKE VMs and no scripts, a fake
// audit trail, and a tiny HTTP server on a random loopback port that answers ceremony paths with ceremony.ts and every other
// path with 401 (as broker.ts does without the token). Requests go through node:http with explicit Host, Origin and
// Sec-Fetch-Site headers (fetch would set its own), and path-traversal probes through a raw socket (clients normalise "..").
// Nothing reaches the host, the Keychain, a real authenticator or the live broker on :8471.
import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request, type IncomingMessage, type ServerResponse } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAudit } from "./audit.ts";
import { AUDIT_VERIFY_EVERY_MS, auditFooterSource, CEREMONY_HEADERS, CEREMONY_HOST, createCeremony, createLimiter, DENY_PUSH_TITLE, denyPushText, DISMISS_PUSH_TITLE, dismissPushText, FIRST_USE_REFUSED, firstUseAllowed, isCeremonyPath, OPTIONS_PER_MINUTE, STATIC_FILES, THROTTLE_LOG_EVERY_MS, THROTTLE_TEXT, WITHDRAW_ON_CONSOLE } from "./ceremony.ts";
import { batchHash, createMemory, MemoryError } from "./memory.ts";
import { createPlans, planDigest } from "./plans.ts";
import { createWebAuthn, ORIGIN_BROKER, RP_ID } from "./webauthn.ts";

/** The console's origin in stage 1, as a literal (webauthn.ts no longer exports it, roadmap 3.2 Task 5): every live ceremony
 *  here must refuse it. */
const CONSOLE = "http://localhost:8470";

type Check = (name: string, ok: boolean, detail?: string) => void;
/** The broker's VerbError shape (broker.ts cannot be imported: importing it starts the broker). ceremony.ts is given this class
 *  (CeremonyDeps.VerbError) and recognises the plan store's refusals with instanceof, so they keep their status. */
class VerbError extends Error {
	status: number;
	constructor(status: number, message: string) { super(message); this.status = status; }
}
const H = (x: Buffer | string) => createHash("sha256").update(x).digest();
type Soft = { privateKey: KeyObject; spki: Buffer; credId: Buffer };
const softKey = (): Soft => { const kp = generateKeyPairSync("ec", { namedCurve: "P-256" }); return { privateKey: kp.privateKey, spki: kp.publicKey.export({ type: "spki", format: "der" }) as Buffer, credId: randomBytes(16) }; };
const authData = (flags: number, credId?: Buffer) => Buffer.concat([H(RP_ID), Buffer.from([flags]), Buffer.alloc(4),
	...(credId ? [Buffer.alloc(16), Buffer.from([0, credId.length]), credId, Buffer.from([0xa0])] : [])]);
const cdj = (type: string, challenge: string, origin: string) => Buffer.from(JSON.stringify({ type, challenge, origin }));
/** What the page sends for navigator.credentials.get(), signed by a software key at `origin`. */
export const softAssertion = (k: Soft, challenge: string, origin: string) => {
	const ad = authData(0x05), c = cdj("webauthn.get", challenge, origin);
	return { id: k.credId.toString("base64url"), clientDataJSON: c.toString("base64url"), authenticatorData: ad.toString("base64url"),
		signature: sign("sha256", Buffer.concat([ad, H(c)]), k.privateKey).toString("base64url") };
};
/** What the page sends for navigator.credentials.create() (flattened, as passkeys.js does). */
export const softRegistration = (k: Soft, challenge: string, origin: string, existing?: unknown) => ({
	id: k.credId.toString("base64url"), publicKey: k.spki.toString("base64url"), publicKeyAlgorithm: -7, label: "selftest",
	clientDataJSON: cdj("webauthn.create", challenge, origin).toString("base64url"), authenticatorData: authData(0x45, k.credId).toString("base64url"),
	...(existing ? { existing_assertion: existing } : {}) });
export { softKey };

/** One HTTP exchange with explicit headers; `host` is sent as the Host header whatever the port connected to. */
export function rawHttp(port: number, method: string, path: string, headers: Record<string, string>, body?: unknown, addr = "127.0.0.1"): Promise<{ status: number; headers: Record<string, any>; text: string }> {
	return new Promise((resolve, reject) => {
		const data = body === undefined ? undefined : JSON.stringify(body);
		// `addr`: the loopback to connect to (final review I1: the broker's self-test also asks its IPv6 loopback listener).
		const r = request({ host: addr, family: addr.includes(":") ? 6 : 4, port, method, path, headers: { ...headers, ...(data !== undefined ? { "content-type": "application/json", "content-length": String(Buffer.byteLength(data)) } : {}) }, setHost: false }, (res) => {
			let t = ""; res.setEncoding("utf8"); res.on("data", (c) => { t += c; }); res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, text: t }));
		});
		r.on("error", reject);
		if (data !== undefined) r.write(data);
		r.end();
	});
}
/** A raw request line (no client normalisation), Host as given. Resolves with the whole answer text. */
export function rawSocket(port: number, line: string, host: string): Promise<string> {
	return new Promise((resolve) => {
		const s = connect({ host: "127.0.0.1", port });
		let buf = ""; s.on("data", (c) => { buf += c; }); s.on("close", () => resolve(buf)); s.on("error", () => resolve(buf));
		s.write(`${line}\r\nHost: ${host}\r\nConnection: close\r\n\r\n`);
	});
}
/** True when every security header of CEREMONY_HEADERS is on the answer with its exact value. */
export const headersOk = (h: Record<string, any>) => Object.entries(CEREMONY_HEADERS).every(([k, v]) => h[k] === v);
const json = (t: string) => { try { return JSON.parse(t); } catch { return undefined; } };

export async function ceremonySelftest(check: Check) {
	const dir = mkdtempSync(join(tmpdir(), "vmh000-ceremony-selftest-"));
	let t = Date.now();
	const now = () => t;
	const wa = createWebAuthn(join(dir, "passkeys.json"), { now });
	const fakeVms = [
		{ name: "lab-1", uuid: "u-lab1", power_state: "Running", ip: "192.0.2.20", tags: [], distro: "rocky" },
		{ name: "lab-2", uuid: "u-lab2", power_state: "Running", ip: "192.0.2.21", tags: [], distro: "rocky" },
	];
	const logs: string[] = [];
	const pp = createPlans({
		stateDir: dir, scripts: join(dir, "scripts"), env: { PATH: "/usr/bin:/bin" },
		vms: async () => fakeVms, vmByName: async (n: string) => { const v = fakeVms.find((x) => x.name === n); if (!v) throw new VerbError(404, `no VM called ${n}`); return v; },
		xoPost: async () => "ok", invalidate: () => {},
		lockAcquire: () => ({ ok: true }), lockRelease: () => true, lockSetPid: () => true, lockHeld: () => null,
		// The broker's own wiring (broker.ts planDeps): the broker's origin unless the caller names one (stage 2: the only one).
		verifyApproval: (a: any, purpose: string, origin: string = ORIGIN_BROKER) => ({ ...wa.verifyAssertion(a, purpose, origin), origin }),
		approvalOptions: (purpose: string, origin: string = ORIGIN_BROKER) => wa.assertionOptions(purpose, origin),
		approvalCredentials: () => ({ live: wa.credentials(), retired: wa.retiredCredentials() }), // F8: as broker.ts planDeps
		logmd: async (x: string) => { logs.push(x); }, note: () => {}, scrub: (x: string) => x, VerbError, pollMs: 0, quietOff: true,
		sandboxes: async () => [], site: { lanPrefix: "192.0.2", reserved: ["192.0.2.1"] },
	} as any);
	let verifies = 0, listThrows = false;
	let verifyResult: any = null; // final review I2b: a verify result the footer check plants (null: OK)
	const pushes: { title: string; text: string }[] = [];
	const auditHead = { seq: 7, hash: "ab".repeat(32) };
	// The broker's environment as the ceremony reads it at each call (Task 5: PASSKEY_FIRST_USE); the checks change it.
	let cerEnv: Record<string, string | undefined> = {};
	// F5, F6: the ceremony's one-shot timers, fired by hand (with the injected clock) instead of by setTimeout.
	const timers: { fn: () => void; ms: number }[] = [];
	const fireTimers = async () => { const due = timers.splice(0); for (const x of due) x.fn(); await new Promise((r) => setImmediate(r)); return due; };
	const cer = createCeremony({
		setTimer: (fn: () => void, ms: number) => { const x = { fn, ms }; timers.push(x); return x; },
		// Approval follow-up 2 (P2): shutdown() cancels the armed timers through this.
		clearTimer: (h: unknown) => { const i = timers.indexOf(h as any); if (i >= 0) timers.splice(i, 1); },
		plans: () => (listThrows ? { ...pp, list: () => { throw new Error("planted fault"); } } : pp) as any,
		wa: () => wa as any,
		audit: () => ({ status: () => ({ head: auditHead, count: 8, off: null }), verify: () => { verifies++; return verifyResult ?? { ok: true, head: auditHead, counts: {}, anchors: 0 }; } }),
		respond: (res: ServerResponse, status: number, body: unknown) => { res.writeHead(status, { "content-type": "application/json; charset=utf-8" }); res.end(JSON.stringify(body)); },
		readBody: (req: IncomingMessage) => new Promise((resolve, reject) => { let s = ""; req.on("data", (c) => { s += c; }); req.on("end", () => { try { resolve(s ? JSON.parse(s) : {}); } catch { reject(new VerbError(400, "body is not JSON")); } }); }),
		logmd: async (x: string) => { logs.push(x); }, now, VerbError,
		push: async (title: string, text: string) => { pushes.push({ title, text }); },
		env: () => cerEnv,
	});
	const server = createServer((req, res) => {
		const url = new URL(req.url ?? "/", "http://broker");
		if (isCeremonyPath(url.pathname)) { void cer.handle(req, res, url); return; }
		res.writeHead(401, { "content-type": "application/json" }); res.end('{"error":"missing or wrong bearer token"}');
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
	const port = (server.address() as any).port;
	const page = { host: CEREMONY_HOST };
	const writer = { host: CEREMONY_HOST, origin: ORIGIN_BROKER, "sec-fetch-site": "same-origin" };
	const GET = (p: string, h: Record<string, string> = page) => rawHttp(port, "GET", p, h);
	const POST = (p: string, body: unknown = {}, h: Record<string, string> = writer) => rawHttp(port, "POST", p, h, body);
	try {
		check("ceremony T3: the tokenless surface answers at Host localhost:8471 and its WebAuthn origin is http://localhost:8471",
			CEREMONY_HOST === "localhost:8471" && ORIGIN_BROKER === "http://localhost:8471");
		check("ceremony T3: isCeremonyPath covers /approve, /approve/…, /ceremony/… and nothing like them",
			["/approve", "/approve/", "/approve/p-abcdefghij", "/ceremony/plans", "/approve/memory", "/ceremony/memory/drafts"].every(isCeremonyPath) && !["/approvex", "/v1/plans", "/", "/approve-x", "/ceremonyx"].some(isCeremonyPath));

		// ---- Host: exactly localhost:8471 --------------------------------------------------------------------------------
		const hosts = await Promise.all([`127.0.0.1:${port}`, "localhost", "localhost:8470", "localhost:8471.evil.example", "LOCALHOST:8471", "evil.example"].map((h) => GET("/approve/", { host: h })));
		check("ceremony T3: any Host other than exactly localhost:8471 is refused (403), with the security headers",
			hosts.every((r) => r.status === 403 && headersOk(r.headers) && !r.text.includes("<html")), hosts.map((r) => r.status).join(","));

		// ---- static files: the fixed list, exact -------------------------------------------------------------------------
		const statics = await Promise.all(Object.keys(STATIC_FILES).map(async (p) => ({ p, r: await GET(p) })));
		check("ceremony T3: every file of the fixed static list is served (200, its own type, the security headers)",
			statics.every(({ p, r }) => r.status === 200 && r.headers["content-type"] === STATIC_FILES[p].type && headersOk(r.headers)), statics.filter(({ r }) => r.status !== 200).map(({ p, r }) => `${p} ${r.status}`).join(", "));
		check("ceremony T3: the static list is exactly the pages (approvals, passkeys, memory drafts since roadmap 3.3), their scripts, styles, icon and the two fonts (13 paths)",
			Object.keys(STATIC_FILES).sort().join() === ["/approve", "/approve/", "/approve/passkeys", "/approve/memory", "/approve/memory.js", "/approve/approve.js", "/approve/passkeys.js", "/approve/common.js", "/approve/approve.css", "/approve/tokens.css", "/approve/favicon.svg", "/approve/fonts/InstrumentSans-var.ttf", "/approve/fonts/JetBrainsMono-var.ttf"].sort().join());
		check("ceremony fix 1: every listed static file exists on disk (the two fonts are served from the console's folder)",
			Object.values(STATIC_FILES).every((f) => existsSync(f.file)), Object.values(STATIC_FILES).filter((f) => !existsSync(f.file)).map((f) => f.file).join(", "));
		const planPage = await GET("/approve/p-abcdefghij"), idx = await GET("/approve/");
		check("ceremony T3: /approve/<plan id> serves the page itself (index.html)", planPage.status === 200 && planPage.text === idx.text && /<html/i.test(idx.text));
		const misses = await Promise.all(["/approve/index.html", "/approve/fonts/", "/approve/fonts", "/approve/approve-web/approve.js", "/approve/approve.js/", "/approve/..%2fceremony.ts", "/approve/%2e%2e/ceremony.ts",
			"/approve/p-ABCDEFGHIJ", "/approve/p-abc", "/approve/passkeys/", "/approve/OFL-InstrumentSans.txt", "/approve/tokens.css%00", "/approve/tokens.css;.ts", "/approve//etc/hosts"].map(async (p) => ({ p, r: await GET(p) })));
		check("ceremony T3: anything not on the list is 404 with the headers: no directory listing, no other file, no encoded traversal",
			misses.every(({ p, r }) => (r.status === 404 || (p.includes("%2e") && r.status === 401)) && (r.status === 401 || headersOk(r.headers)) && !r.text.includes("import ")),
			misses.map(({ p, r }) => `${p} ${r.status}`).join(", "));
		const trav = await Promise.all(["GET /approve/../ceremony.ts HTTP/1.1", "GET /approve/../../broker/ceremony.ts HTTP/1.1", "GET /approve/fonts/../../ceremony.ts HTTP/1.1", "GET /ceremony/../approve/../ceremony.ts HTTP/1.1"].map((l) => rawSocket(port, l, CEREMONY_HOST)));
		check("ceremony T3: a raw '..' target never reaches a file (normalised out of the ceremony paths: 401 or 404, no source text)",
			trav.every((x) => /^HTTP\/1\.1 (401|404) /.test(x) && !x.includes("createCeremony") && !x.includes("import ")), trav.map((x) => x.split("\r\n")[0]).join(" | "));
		const html = [readFileSync(STATIC_FILES["/approve/"].file, "utf8"), readFileSync(STATIC_FILES["/approve/passkeys"].file, "utf8"), readFileSync(STATIC_FILES["/approve/memory"].file, "utf8")];
		check("ceremony T3: the pages hold no inline script, no inline style, no event-handler attributes (the CSP would refuse them)",
			html.every((h) => !/<script(?![^>]*\bsrc=)[^>]*>/i.test(h) && !/\sstyle\s*=/i.test(h) && !/\son[a-z]+\s*=/i.test(h) && !/<style/i.test(h)));
		const allText = Object.values(STATIC_FILES).filter((f) => !f.file.endsWith(".ttf")).map((f) => readFileSync(f.file, "utf8")).join("\n");
		check("ceremony T3: the static files load nothing from elsewhere (no http(s):// URL but the broker's own origin, no CDN) and hold no IPv4 address",
			!/https?:\/\/(?!localhost:8471\b|www\.w3\.org\/2000\/svg)/.test(allText) && !/\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/.test(allText));
		check("ceremony T3: the page scripts render broker text with textContent only (no innerHTML, outerHTML, insertAdjacentHTML or document.write)",
			!/innerHTML|outerHTML|insertAdjacentHTML|document\.write/.test(allText));

		// ---- methods, unknown routes, headers on every kind of answer -----------------------------------------------------
		const put = await rawHttp(port, "PUT", "/ceremony/plans", page), del = await rawHttp(port, "DELETE", "/approve/", page);
		const nope = await GET("/ceremony/nope"), getPost = await GET("/ceremony/passkeys/test-options"), postGet = await POST("/ceremony/plans");
		const memNone = await Promise.all([GET("/ceremony/memory/drafts"), POST("/ceremony/memory/options", { drafts: [{ id: "d1" }] }), POST("/ceremony/memory/confirm", {}), POST("/ceremony/memory/drafts/d1/dismiss")]);
		check("memory T3: with no incident memory wired the memory routes answer 503 with the headers (never a crash or a 500)",
			memNone.every((r) => r.status === 503 && headersOk(r.headers) && /incident memory is not available/.test(r.text)), memNone.map((r) => r.status).join(","));
		check("ceremony T3: other methods are 405; an unknown ceremony, a GET on a POST route and a POST on a GET route are 404; all with the headers",
			put.status === 405 && del.status === 405 && nope.status === 404 && getPost.status === 404 && postGet.status === 404 && [put, del, nope, getPost, postGet].every((r) => headersOk(r.headers)),
			[put, del, nope, getPost, postGet].map((r) => r.status).join(","));

		// ---- passkeys: trust on first use, then an extra one only with an existing assertion --------------------------------
		const k1 = softKey(), k2 = softKey(), k3 = softKey();
		const pk0 = json((await GET("/ceremony/passkeys")).text);
		check("ceremony T3: GET /ceremony/passkeys with none registered lists none (and the broker's origin and RP ID)", pk0?.credentials?.length === 0 && pk0.origin === ORIGIN_BROKER && pk0.rp_id === "localhost");
		// Fix round 1 (I2), stage 2 (Task 5, controller note 2): the FIRST passkey is refused on these tokenless routes (409,
		// options and register alike, no challenge issued) unless the broker's environment holds PASSKEY_FIRST_USE=1 (exactly
		// "1"); the refusal names that switch. With the console's routes gone this page is the only place to register it.
		const live0r = wa.liveChallenges();
		const firstTries: number[] = [];
		for (const v of [undefined, "true", "01", " 1", "1 ", "yes", "0", ""]) { cerEnv = v === undefined ? {} : { PASSKEY_FIRST_USE: v }; firstTries.push((await POST("/ceremony/passkeys/register-options")).status); }
		cerEnv = {};
		const ro1 = await POST("/ceremony/passkeys/register-options");
		const anyCh = wa.registrationOptions(ORIGIN_BROKER); // a challenge to sign, as a forger would hold one
		const reg1t = await POST("/ceremony/passkeys/register", softRegistration(k1, anyCh.publicKey.challenge, ORIGIN_BROKER));
		check("ceremony stage 2: the first passkey is refused on the broker page without PASSKEY_FIRST_USE=1 (409 naming the switch), options and register, nothing stored",
			ro1.status === 409 && reg1t.status === 409 && json(ro1.text)?.error === FIRST_USE_REFUSED && json(reg1t.text)?.error === FIRST_USE_REFUSED && /PASSKEY_FIRST_USE=1/.test(FIRST_USE_REFUSED)
			&& !/console/.test(FIRST_USE_REFUSED) && wa.count() === 0 && wa.liveChallenges() === live0r + 1 && headersOk(ro1.headers) && pushes.length === 0, `${ro1.status} ${reg1t.status} ${ro1.text.slice(0, 160)}`);
		check("ceremony stage 2: only exactly \"1\" opens first use (unset, true, 01, ' 1', '1 ', yes, 0 and empty are all 409)", firstTries.every((x) => x === 409), firstTries.join(","));
		check("ceremony stage 2: the first-use decision is one function with no override: PASSKEY_FIRST_USE exactly \"1\" in the environment it is given",
			firstUseAllowed({}) === false && firstUseAllowed({ PASSKEY_FIRST_USE: "1" }) === true && firstUseAllowed({ PASSKEY_FIRST_USE: "true" }) === false && firstUseAllowed.length <= 1);
		// With the switch on, the owner registers the first passkey on the page: a LOG.md line and ONE push of fixed text.
		cerEnv = { PASSKEY_FIRST_USE: "1" };
		const rf = json((await POST("/ceremony/passkeys/register-options")).text);
		const regFirst = await POST("/ceremony/passkeys/register", softRegistration(k1, rf?.publicKey?.challenge, ORIGIN_BROKER));
		await new Promise((r) => setImmediate(r));
		check("ceremony stage 2: with PASSKEY_FIRST_USE=1 the first passkey registers on the page, with a LOG.md line and one push (fixed text, no label)",
			regFirst.status === 200 && wa.count() === 1 && rf?.existing_assertion_required === false && logs.some((l) => /^Passkey registered\*\* \(broker approval page/.test(l)) && pushes.length === 1
			&& pushes[0].title === "Passkey registered" && !JSON.stringify(pushes).includes("selftest"), `${regFirst.text.slice(0, 160)} ${JSON.stringify(pushes)}`);
		// The switch opens FIRST use only: with a passkey registered, another still needs an assertion from it, switch or not.
		const ro2 = json((await POST("/ceremony/passkeys/register-options")).text);
		const reg2bare = await POST("/ceremony/passkeys/register", softRegistration(k2, ro2.publicKey.challenge, ORIGIN_BROKER));
		check("ceremony T3: an extra passkey WITHOUT an assertion from a registered one is refused (400), nothing stored, even with PASSKEY_FIRST_USE=1 still set",
			reg2bare.status === 400 && wa.count() === 1, reg2bare.text.slice(0, 160));
		cerEnv = {};
		const ro3 = json((await POST("/ceremony/passkeys/register-options")).text);
		const reg2wrong = await POST("/ceremony/passkeys/register", softRegistration(k2, ro3.publicKey.challenge, ORIGIN_BROKER, softAssertion(k3, ro3.existing.publicKey.challenge, ORIGIN_BROKER)));
		check("ceremony T3: an extra passkey 'vouched for' by an unregistered key is refused", reg2wrong.status === 400 && wa.count() === 1, reg2wrong.text.slice(0, 160));
		const ro4 = json((await POST("/ceremony/passkeys/register-options")).text);
		const reg2 = await POST("/ceremony/passkeys/register", softRegistration(k2, ro4.publicKey.challenge, ORIGIN_BROKER, softAssertion(k1, ro4.existing.publicKey.challenge, ORIGIN_BROKER)));
		check("ceremony T3: an extra passkey with an assertion from the registered one is accepted, with a LOG.md line and ONE push of fixed text (no label)",
			reg2.status === 200 && wa.count() === 2 && logs.filter((l) => /^Passkey registered\*\* \(broker approval page/.test(l)).length === 2 && pushes.length === 2
			&& pushes[1].title === "Passkey registered" && !JSON.stringify(pushes).includes("selftest"), `${reg2.text.slice(0, 120)} ${JSON.stringify(pushes)}`);
		const to = json((await POST("/ceremony/passkeys/test-options")).text);
		const tst = await POST("/ceremony/passkeys/test", softAssertion(k2, to.publicKey.challenge, ORIGIN_BROKER));
		const to2 = json((await POST("/ceremony/passkeys/test-options")).text);
		const tstC = await POST("/ceremony/passkeys/test", softAssertion(k2, to2.publicKey.challenge, CONSOLE));
		check("ceremony T3: the Touch ID test verifies at the broker origin; the same signed at the console origin is refused", tst.status === 200 && json(tst.text)?.ok === true && tstC.status === 400, `${tst.status} ${tstC.status}`);

		// ---- writes refused without Origin / Sec-Fetch-Site (and they change nothing) ---------------------------------------
		const a = await pp.create({ verb: "snapshot_create", args: { vm: "lab-1", name: "before ceremony test" }, key: "t3-a" });
		const b = await pp.create({ verb: "snapshot_create", args: { vm: "lab-2", name: "other plan" }, key: "t3-b" });
		const live0 = wa.liveChallenges();
		const bad = await Promise.all([
			POST(`/ceremony/plans/${a.id}/options`, {}, { host: CEREMONY_HOST, "sec-fetch-site": "same-origin" }),
			POST(`/ceremony/plans/${a.id}/options`, {}, { host: CEREMONY_HOST, origin: CONSOLE, "sec-fetch-site": "same-origin" }),
			POST(`/ceremony/plans/${a.id}/options`, {}, { host: CEREMONY_HOST, origin: "null", "sec-fetch-site": "same-origin" }),
			POST(`/ceremony/plans/${a.id}/options`, {}, { host: CEREMONY_HOST, origin: ORIGIN_BROKER }),
			POST(`/ceremony/plans/${a.id}/options`, {}, { host: CEREMONY_HOST, origin: ORIGIN_BROKER, "sec-fetch-site": "same-site" }),
			POST(`/ceremony/plans/${a.id}/deny`, {}, { host: CEREMONY_HOST, origin: ORIGIN_BROKER, "sec-fetch-site": "cross-site" }),
			POST(`/ceremony/plans/${a.id}/deny`, {}, { host: `127.0.0.1:${port}`, origin: ORIGIN_BROKER, "sec-fetch-site": "same-origin" }),
			POST("/ceremony/passkeys/register-options", {}, { host: CEREMONY_HOST, origin: CONSOLE, "sec-fetch-site": "same-origin" }),
		]);
		check("ceremony T3: a POST without Origin http://localhost:8471, without Sec-Fetch-Site same-origin or at another Host is refused (403, headers)",
			bad.every((r) => r.status === 403 && headersOk(r.headers)), bad.map((r) => r.status).join(","));
		check("ceremony T3: the refused writes changed nothing (plan still pending, no challenge issued)", pp.get(a.id).status === "pending" && wa.liveChallenges() === live0, `${pp.get(a.id).status}, ${wa.liveChallenges()} vs ${live0}`);

		// ---- reading: the list and one plan, from the broker's own record with the FULL digest ------------------------------
		const lst = json((await GET("/ceremony/plans")).text);
		const one = json((await GET(`/ceremony/plans/${a.id}`)).text);
		const digA = planDigest(pp.get(a.id) as any);
		check("ceremony T3: GET /ceremony/plans lists the waiting plans with the full digest, no token needed",
			lst?.plans?.length === 2 && lst.plans.some((p: any) => p.id === a.id && p.digest === digA) && /^[0-9a-f]{64}$/.test(digA));
		check("ceremony T3: GET /ceremony/plans/<id> is the canonical view: verb, summary, every resolved argument, full digest, expiry, status",
			one?.plan?.id === a.id && one.plan.verb === "snapshot_create" && one.plan.summary === a.summary && JSON.stringify(one.plan.resolved) === JSON.stringify(a.resolved)
			&& one.plan.digest === digA && one.plan.expires === a.expires && one.plan.status === "pending" && one.plan.decision === null, JSON.stringify(one).slice(0, 300));
		check("ceremony T3: an unknown plan is 404 (headers on), a malformed id is 404", (await GET("/ceremony/plans/p-zzzzzzzzzzzz")).status === 404 && (await GET("/ceremony/plans/p-x")).status === 404);

		// ---- approve at :8471 with a software assertion ----------------------------------------------------------------------
		const oa = json((await POST(`/ceremony/plans/${a.id}/options`)).text);
		check("ceremony T3: options carry the plan's current digest and a challenge for approve:<id>:<digest> (and no plan record)",
			oa?.digest === digA && typeof oa?.publicKey?.challenge === "string" && oa.plan === undefined);
		const assertA = softAssertion(k1, oa.publicKey.challenge, ORIGIN_BROKER);
		const apA = await POST(`/ceremony/plans/${a.id}/approve`, { assertion: assertA });
		const apJ = json(apA.text);
		const fileA = JSON.parse(readFileSync(join(dir, "plans", `${a.id}.json`), "utf8"));
		const kept = fileA.decision?.assertion;
		check("ceremony T3: a software assertion at :8471 approves the plan; the answer is the broker's view of it (approved, by passkey)",
			apA.status === 200 && apJ?.plan?.status === "approved" && apJ.plan.decision?.via === "passkey" && pp.get(a.id).status === "approved", apA.text.slice(0, 200));
		check("ceremony T3: the plan record keeps the raw assertion, its purpose, nonce and the BROKER origin (the audit chain's evidence)",
			kept?.origin === ORIGIN_BROKER && kept.purpose === `approve:${a.id}:${digA}` && kept.authenticatorData === assertA.authenticatorData && kept.clientDataJSON === assertA.clientDataJSON
			&& kept.signature === assertA.signature && kept.credential === k1.credId.toString("base64url") && /^[A-Za-z0-9_-]{43}$/.test(kept.nonce), JSON.stringify(kept ?? null).slice(0, 200));
		check("ceremony T3: no reply carries the kept assertion", !apA.text.includes(assertA.signature) && !(await GET(`/ceremony/plans/${a.id}`)).text.includes(assertA.signature) && !(await GET("/ceremony/plans")).text.includes(assertA.signature));
		const again = await POST(`/ceremony/plans/${a.id}/approve`, { assertion: assertA });
		check("ceremony T3: approving the approved plan again is 409", again.status === 409, String(again.status));
		const ob = json((await POST(`/ceremony/plans/${b.id}/options`)).text);
		const onB = await POST(`/ceremony/plans/${b.id}/approve`, { assertion: assertA });
		check("ceremony T3: the same assertion on another plan is refused (400), that plan stays pending", onB.status === 400 && pp.get(b.id).status === "pending", onB.text.slice(0, 160));
		const crossSigned = await POST(`/ceremony/plans/${b.id}/approve`, { assertion: softAssertion(k1, oa.publicKey.challenge, ORIGIN_BROKER) });
		check("ceremony T3: an assertion over another plan's challenge is refused", crossSigned.status === 400 && pp.get(b.id).status === "pending");
		// Content change between options and Touch ID: the challenge was for the old digest.
		const fileB = join(dir, "plans", `${b.id}.json`);
		const jb = JSON.parse(readFileSync(fileB, "utf8")); jb.summary = `${jb.summary} (changed)`; writeFileSync(fileB, JSON.stringify(jb));
		const changed = await POST(`/ceremony/plans/${b.id}/approve`, { assertion: softAssertion(k1, ob.publicKey.challenge, ORIGIN_BROKER) });
		check("ceremony T3: after a content change the assertion for the old content is refused, the plan stays pending",
			changed.status === 400 && pp.get(b.id).status === "pending" && json((await GET(`/ceremony/plans/${b.id}`)).text)?.plan?.digest !== ob.digest, changed.text.slice(0, 160));
		// Origins: an assertion made at the console origin on the broker route, and console options used on the broker route.
		const ob2 = json((await POST(`/ceremony/plans/${b.id}/options`)).text);
		const atConsole = await POST(`/ceremony/plans/${b.id}/approve`, { assertion: softAssertion(k1, ob2.publicKey.challenge, CONSOLE) });
		let consoleOpts = "issued";
		try { pp.approveOptions(b.id, CONSOLE); } catch (e: any) { consoleOpts = `refused: ${e?.message}`; }
		check("ceremony T3/stage 2: an assertion signed at the console origin is refused on the broker page, and no options are issued for the console origin at all",
			atConsole.status === 400 && consoleOpts.startsWith("refused") && pp.get(b.id).status === "pending", `${atConsole.status} ${consoleOpts}`);
		const noAssert = await POST(`/ceremony/plans/${b.id}/approve`, {});
		check("ceremony T3: approve without an assertion is refused, nothing changes", noAssert.status === 400 && pp.get(b.id).status === "pending", String(noAssert.status));

		// ---- stage 2 (Task 5): the console path is gone. The plan store's approve, asked for the console origin (as the
		// console's token route used to), or with the default origin and an assertion signed at the console, refuses: the
		// plan stays pending and nothing is kept on its file.
		const oc2 = pp.approveOptions(b.id) as any;
		const viaConsole = await (async () => { try { return `approved: ${(await pp.approve(b.id, softAssertion(k2, oc2.publicKey.challenge, CONSOLE), CONSOLE)).status}`; } catch (e: any) { return `refused: ${e?.message}`; } })();
		const oc3 = pp.approveOptions(b.id) as any;
		const viaDefault = await (async () => { try { return `approved: ${(await pp.approve(b.id, softAssertion(k2, oc3.publicKey.challenge, CONSOLE))).status}`; } catch (e: any) { return `refused: ${e?.message}`; } })();
		const fb = JSON.parse(readFileSync(fileB, "utf8"));
		check("ceremony stage 2: the console origin approves nothing through the plan store (named origin or a console-signed assertion), plan pending, no assertion kept",
			viaConsole.startsWith("refused") && viaDefault.startsWith("refused") && pp.get(b.id).status === "pending" && fb.decision?.assertion === undefined, `${viaConsole} | ${viaDefault}`);

		// ---- deny -----------------------------------------------------------------------------------------------------------
		t += 61_000; // a fresh minute for the deny push limit
		const pushD = pushes.length;
		const c = await pp.create({ verb: "snapshot_create", args: { vm: "lab-1", name: "to deny" }, key: "t3-c" });
		const dn = await POST(`/ceremony/plans/${c.id}/deny`);
		await new Promise((r) => setImmediate(r));
		check("ceremony T3: deny on the page needs no passkey and sticks (denied, LOG.md line); options for it are then 409",
			dn.status === 200 && json(dn.text)?.plan?.status === "denied" && pp.get(c.id).status === "denied" && logs.some((l) => l.includes(c.id) && /Plan denied/.test(l))
			&& (await POST(`/ceremony/plans/${c.id}/options`)).status === 409, dn.text.slice(0, 160));
		check("ceremony I3: a tokenless denial pushes one fixed-text notice (no plan id, verb or VM name)",
			pushes.length === pushD + 1 && pushes[pushD].title === DENY_PUSH_TITLE && pushes[pushD].text === denyPushText(1) && !/p-|lab-|snapshot/.test(pushes[pushD].text), JSON.stringify(pushes.slice(pushD)));
		// Final review I3: an approved plan is NOT withdrawn here: 409 with the fixed text, the approval stands, no push, no LOG.md line.
		const logsW = logs.length;
		const wd = await POST(`/ceremony/plans/${a.id}/deny`);
		check("ceremony I3: deny on an approved plan is refused on the page (409, fixed text naming the console, headers on); the approval stands, nothing pushed or logged",
			wd.status === 409 && json(wd.text)?.error === WITHDRAW_ON_CONSOLE && headersOk(wd.headers) && pp.get(a.id).status === "approved" && pushes.length === pushD + 1 && logs.length === logsW, `${wd.status} ${wd.text.slice(0, 160)}`);
		const wdTok = await pp.deny(a.id, "owner withdrew in the console");
		check("ceremony I3: the console's token deny (the plan store's deny without pendingOnly) still withdraws it", wdTok.status === "denied" && /withdrawn/.test(String(pp.get(a.id).decision?.reason)));
		// Three more tokenless denials inside the same minute: none pushed at once. F5: the first of them arms ONE timer for the
		// minute's end, which pushes their count even though no further denial comes.
		const denyBurst = await Promise.all([1, 2, 3].map((i) => pp.create({ verb: "snapshot_create", args: { vm: "lab-1", name: `burst ${i}` }, key: `t3-burst-${i}` })));
		for (const b of denyBurst) await POST(`/ceremony/plans/${b.id}/deny`);
		await new Promise((r) => setImmediate(r));
		const inMinute = pushes.length - pushD, armed = timers.length, armedMs = timers[0]?.ms ?? -1;
		const fired = await fireTimers();
		check("F5: denials inside a minute push nothing at once; ONE timer (at most a minute, unref'd by default) then pushes their count (3 plans)",
			inMinute === 1 && armed === 1 && armedMs > 0 && armedMs <= 60_000 && fired.length === 1 && pushes.length === pushD + 2 && pushes[pushD + 1].text === denyPushText(3)
			&& /^3 plans denied from the approval page\./.test(denyPushText(3)) && /^1 plan denied from the approval page\./.test(denyPushText(1)), JSON.stringify({ inMinute, armed, armedMs, p: pushes.slice(pushD) }));
		t += 61_000;
		const last = await pp.create({ verb: "snapshot_create", args: { vm: "lab-1", name: "after" }, key: "t3-after" });
		await POST(`/ceremony/plans/${last.id}/deny`);
		await new Promise((r) => setImmediate(r));
		check("F5: a denial a minute after the timer's push is pushed at once with its own count (1 plan); no timer left armed",
			pushes.length === pushD + 3 && pushes[pushD + 2].text === denyPushText(1) && timers.length === 0, JSON.stringify(pushes.slice(pushD)));
		const denyAgain = await POST(`/ceremony/plans/${last.id}/deny`);
		await new Promise((r) => setImmediate(r));
		t += 61_000;
		const after2 = await pp.create({ verb: "snapshot_create", args: { vm: "lab-1", name: "after 2" }, key: "t3-after-2" });
		await POST(`/ceremony/plans/${after2.id}/deny`);
		await new Promise((r) => setImmediate(r));
		check("ceremony I3: denying an already denied plan changes nothing and is not counted (the next push says one plan)",
			denyAgain.status === 200 && pushes[pushes.length - 1].text === denyPushText(1), JSON.stringify(pushes.slice(pushD)));

		// ---- rate limit on the options routes (per route, not per plan), and the 429 headers --------------------------------
		const d = await pp.create({ verb: "snapshot_create", args: { vm: "lab-2", name: "rate" }, key: "t3-d" });
		t += 61_000; // a fresh minute for every route
		// Fix round 1 (I3a): refusals cost nothing: many options requests for a denied plan (409) and an unknown one (404) first.
		const freeRefusals: number[] = [];
		for (let i = 0; i < OPTIONS_PER_MINUTE + 5; i++) freeRefusals.push((await POST(`/ceremony/plans/${i % 2 ? c.id : "p-zzzznosuch00"}/options`)).status);
		check("ceremony fix 1: options requests the plan store refuses (409, 404) are not charged to the rate limit",
			freeRefusals.every((x) => x === 409 || x === 404) && (await POST(`/ceremony/plans/${d.id}/options`)).status === 200, freeRefusals.join(","));
		t += 61_000;
		const logs0 = logs.length, pushes0 = pushes.length;
		const burst: number[] = [];
		for (let i = 0; i < OPTIONS_PER_MINUTE + 1; i++) burst.push((await POST(`/ceremony/plans/${d.id}/options`)).status);
		const r429 = await POST(`/ceremony/plans/${d.id}/options`);
		const other = await POST("/ceremony/passkeys/test-options");
		check(`ceremony T3: plan options are limited to ${OPTIONS_PER_MINUTE} a minute (the next is 429 with the headers); another options route is counted apart`,
			burst.slice(0, OPTIONS_PER_MINUTE).every((s) => s === 200) && burst[OPTIONS_PER_MINUTE] === 429 && r429.status === 429 && headersOk(r429.headers) && other.status === 200, burst.join(","));
		// Fix round 1 (I3c): throttling is visible: the 429 names the likely cause; one LOG.md line a minute, one push an hour.
		await new Promise((r) => setImmediate(r));
		const thrLogs = logs.slice(logs0).filter((l) => l.includes(THROTTLE_TEXT)), thrPush = pushes.slice(pushes0).filter((p) => p.text.includes(THROTTLE_TEXT));
		check("ceremony fix 1: a throttled request says another local program is the likely cause; two refusals in the same minute give ONE LOG.md line and ONE push",
			/another local program/.test(json(r429.text)?.error ?? "") && thrLogs.length === 1 && thrPush.length === 1, `${thrLogs.length} lines, ${thrPush.length} pushes`);
		t += 61_000;
		check("ceremony T3: a minute later options are issued again", (await POST(`/ceremony/plans/${d.id}/options`)).status === 200);
		for (let i = 0; i < OPTIONS_PER_MINUTE; i++) await POST(`/ceremony/plans/${d.id}/options`);
		await POST(`/ceremony/plans/${d.id}/options`); await new Promise((r) => setImmediate(r));
		const thrLines = () => logs.slice(logs0).filter((l) => l.includes(THROTTLE_TEXT));
		check("F6: throttled again a minute later: NO second LOG.md line yet (at most one per 10 minutes), and no second push within the hour",
			thrLines().length === 1 && pushes.slice(pushes0).filter((p) => p.text.includes(THROTTLE_TEXT)).length === 1 && timers.length === 1 && timers[0].ms === THROTTLE_LOG_EVERY_MS, `${thrLines().length} ${timers.length}`);
		t += THROTTLE_LOG_EVERY_MS; await fireTimers();
		check("F6: the 10-minute line states the count of refusals since the first line (1 more that minute, then 2: 3) and re-arms",
			thrLines().length === 2 && /still going: 3 more requests refused with 429 in the last 10 minutes\.$/.test(thrLines()[1]) && timers.length === 1, thrLines()[1]);
		t += THROTTLE_LOG_EVERY_MS; await fireTimers();
		check("F6: a 10-minute timer with no refusal since writes nothing and ends the flood (no timer left)", thrLines().length === 2 && timers.length === 0, String(thrLines().length));
		t += 61_000;
		for (let i = 0; i < OPTIONS_PER_MINUTE + 1; i++) await POST(`/ceremony/plans/${d.id}/options`);
		await new Promise((r) => setImmediate(r));
		check("F6: a refusal after the flood ended writes a first line again at once", thrLines().length === 3 && /until it stops\.$/.test(thrLines()[2]) && timers.length === 1, thrLines()[2] ?? "");
		await fireTimers(); // nothing since: ends this flood too
		t += 61_000;
		const lim = (() => { let x = 0; const l = createLimiter(2, 1000, () => x); const r: boolean[] = [];
			const ask = (k: string) => { const ok = l.can(k); if (ok) l.charge(k); r.push(ok); };
			ask("k"); r.push(l.can("k")); ask("k"); ask("k"); ask("j"); x = 1001; ask("k"); return r.join(); })();
		check("ceremony T3: the limiter is a sliding window per key; asking costs nothing, only a charge counts", lim === "true,true,true,false,true,true", lim);
		let regBurst = 0;
		for (let i = 0; i < OPTIONS_PER_MINUTE + 1; i++) if ((await POST("/ceremony/passkeys/register-options")).status === 429) regBurst++;
		check("ceremony T3: registration options are rate-limited too", regBurst === 1, String(regBurst));

		// ---- the audit footer: head seq + 16 hex, verify cached for 10 minutes ----------------------------------------------
		t += AUDIT_VERIFY_EVERY_MS + 1;
		const v0 = verifies;
		const f1 = json((await GET("/ceremony/plans")).text)?.audit;
		await GET("/ceremony/passkeys"); await GET(`/ceremony/plans/${d.id}`);
		check("ceremony T3: the footer shows the chain head (seq and first 16 hex), the count and the last verify result",
			f1?.available === true && f1.head?.seq === 7 && f1.head?.hash16 === "ab".repeat(8) && f1.count === 8 && f1.verify?.ok === true && typeof f1.verify?.at === "string", JSON.stringify(f1));
		check("ceremony T3: the full verify runs at most once per 10 minutes, not on every page load", verifies === v0 + 1, `${verifies - v0} verifies for 3 loads`);
		t += AUDIT_VERIFY_EVERY_MS + 1; await GET("/ceremony/plans");
		check("ceremony T3: after 10 minutes the verify runs again", verifies === v0 + 2, String(verifies - v0));
		// Final review I2b: the footer passes the failure's kind and the count of approvals that cannot be proven.
		verifyResult = { ok: false, kind: "approval", seq: 3, why: "the approving passkey is not registered", approval_failures: { count: 2, first: [{ seq: 3, why: "x" }, { seq: 5, why: "y" }] } };
		t += AUDIT_VERIFY_EVERY_MS + 1;
		const fk = json((await GET("/ceremony/plans")).text)?.audit;
		// F1/F3: the new kinds, per-kind counts, the retired count and a retired-file error pass through the footer.
		verifyResult = { ok: false, kind: "proof-failed", seq: 5, why: "moved", counts: { retired: 1 }, retired_error: "the retired passkey file is damaged", approval_failures: { count: 3, key_missing: 2, proof_failed: 1, first: [] } };
		t += AUDIT_VERIFY_EVERY_MS + 1;
		const fp = json((await GET("/ceremony/plans")).text)?.audit;
		check("F1/F3: the footer passes proof-failed with both counts, the retired count and the retired-file error",
			fp?.verify?.kind === "proof-failed" && fp.verify.failed === 3 && fp.verify.proof_failed === 1 && fp.verify.key_missing === 2 && fp.verify.retired === 1 && fp.verify.retired_error === "the retired passkey file is damaged", JSON.stringify(fp?.verify));
		verifyResult = null;
		check("ceremony I2b: the footer says the failure's kind and how many approvals cannot be proven",
			fk?.verify?.ok === false && fk.verify.kind === "approval" && fk.verify.failed === 2 && fk.verify.seq === 3 && /not registered/.test(fk.verify.why), JSON.stringify(fk?.verify));

		// ---- the footer of a broker with NO audit key (deploy 1 runs before audit-key.sh create): a REAL audit.ts trail on an
		// empty scratch folder, through the same footer source broker.ts uses. Neutral ("nothing recorded yet") with the trail's
		// note, never "chain broken at seq -1" (a verify would only report the missing key.pub).
		{
			const keyless = createAudit({ file: join(dir, "audit-none", "chain.jsonl"), pubFile: join(dir, "audit-none", "key.pub"), key: null, keyNote: "no audit key (selftest)",
				planDir: join(dir, "plans"), scrub: (x: string) => x, logmd: async () => true, logText: () => "", warn: () => {} } as any);
			keyless.start();
			const nk = createCeremony({ plans: () => pp as any, wa: () => wa as any, audit: () => auditFooterSource(keyless, () => wa.credentials()),
				respond: () => {}, readBody: async () => ({}), logmd: async () => {}, now, VerbError }).footer() as any;
			check("ceremony T3: with no audit key the footer is neutral (nothing recorded yet, the trail's note), not a broken chain",
				nk.available === true && nk.head === null && nk.count === 0 && nk.verify?.ok === null && /no audit key/.test(nk.note ?? ""), JSON.stringify(nk));
		}

		// ---- fix round 1: the owner-day hints through card(): a host_maintenance plan at 23:00 local (quiet hours, enforced) shows
		// `starts`, an approved one held to 09:00 shows `held`. Hand-written plan files in a second scratch store whose clock is
		// 23:00 local and whose quiet hours are on.
		{
			const qd = join(dir, "quiet"); mkdirSync(join(qd, "plans"), { recursive: true });
			const late = new Date(); late.setHours(23, 0, 0, 0);
			const qnow = late.getTime(), iso = (ms: number) => new Date(ms).toISOString();
			const qp = createPlans({ stateDir: qd, scripts: join(qd, "scripts"), env: {}, vms: async () => [], vmByName: async () => { throw new VerbError(404, "none"); }, xoPost: async () => "ok", invalidate: () => {},
				lockAcquire: () => ({ ok: true }), lockRelease: () => true, lockSetPid: () => true, lockHeld: () => null, verifyApproval: () => { throw new Error("not here"); }, approvalOptions: () => ({}),
				logmd: async () => {}, note: () => {}, scrub: (x: string) => x, VerbError, pollMs: 0, quietOff: false, now: () => qnow, sandboxes: async () => [], site: { lanPrefix: "192.0.2", reserved: [] } } as any);
			const base = { verb: "host_maintenance", args: { action: "reboot" }, resolved: { action: "reboot" }, summary: "Reboot the host (all guests go down)", created: iso(qnow - 60_000), expires: iso(qnow + 3_600_000) };
			writeFileSync(join(qd, "plans", "p-quietpending01.json"), JSON.stringify({ ...base, id: "p-quietpending01", key: "q1", status: "pending" }));
			writeFileSync(join(qd, "plans", "p-quietheld00001.json"), JSON.stringify({ ...base, id: "p-quietheld00001", key: "q2", status: "approved",
				decision: { kind: "approved", at: iso(qnow - 60_000), by: "selftest", via: "passkey" }, held_at: iso(qnow - 60_000), held_until: iso(qnow + 10 * 3_600_000), hold_reason: "quiet hours" }));
			const qc = createCeremony({ plans: () => qp as any, wa: () => wa as any, audit: () => null,
				respond: (res: ServerResponse, status: number, body: unknown) => { res.writeHead(status, { "content-type": "application/json; charset=utf-8" }); res.end(JSON.stringify(body)); }, readBody: async () => ({}), logmd: async () => {}, now, VerbError });
			const qs = createServer((req, res) => { void qc.handle(req, res, new URL(req.url ?? "/", "http://broker")); });
			await new Promise<void>((r) => qs.listen(0, "127.0.0.1", () => r()));
			try {
				const qport = (qs.address() as any).port;
				const pend = json((await rawHttp(qport, "GET", "/ceremony/plans/p-quietpending01", page)).text)?.plan;
				const held = json((await rawHttp(qport, "GET", "/ceremony/plans/p-quietheld00001", page)).text)?.plan;
				check("ceremony fix 1: card() carries the owner-day hints: a host plan proposed in quiet hours 'starts at 09:00 …', an approved one held shows 'held until 09:00 …'",
					/^at 09:00 if approved now/.test(pend?.starts ?? "") && /^held until 09:00/.test(held?.held ?? "") && pend?.held === undefined && held?.starts === undefined, `${pend?.starts} | ${held?.held}`);
			} finally { await new Promise<void>((r) => qs.close(() => r())); }
		}

		// ---- roadmap 3.3 Task 3 fix round 1: memory drafts on a SCRATCH store (store-only write; broker.ts's memoryWrite and its
		// audit record are proven by the broker self-test). A second ceremony with its own timers and clock `t`, so the plan
		// checks' timers and counts above and below are untouched. Covers: real expiry by the clock (M4), two overlapping
		// confirms of one draft (M5), a status line that fails after the write (I2: stuck, dismiss refused, reconciled on the next
		// read with one note), an expiry written between the check and the status line (expired -> confirmed), the dismissal
		// burst and its shutdown line (M5).
		{
			const memDir = join(dir, "memory-t3"); mkdirSync(memDir, { recursive: true });
			const notes: string[] = [];
			const st = createMemory(memDir, { now: () => new Date(t), scrub: (x: string) => x, planExists: () => false, note: (x: string) => { notes.push(x); } });
			let failConfirmOnce = false, duringWrite: (() => void) | null = null;
			const mtimers: { fn: () => void; ms: number }[] = [];
			const mlogs: string[] = [], mpushes: { title: string; text: string }[] = [];
			const mc = createCeremony({
				plans: () => pp as any, wa: () => wa as any, audit: () => null, now, VerbError,
				respond: (res: ServerResponse, status: number, body: unknown) => { res.writeHead(status, { "content-type": "application/json; charset=utf-8" }); res.end(JSON.stringify(body)); },
				readBody: (req: IncomingMessage) => new Promise((resolve, reject) => { let x = ""; req.on("data", (c) => { x += c; }); req.on("end", () => { try { resolve(x ? JSON.parse(x) : {}); } catch { reject(new VerbError(400, "body is not JSON")); } }); }),
				logmd: async (x: string) => { mlogs.push(x); }, push: async (title: string, text: string) => { mpushes.push({ title, text }); },
				setTimer: (fn: () => void, ms: number) => { const x = { fn, ms }; mtimers.push(x); return x; },
				clearTimer: (h: unknown) => { const i = mtimers.indexOf(h as any); if (i >= 0) mtimers.splice(i, 1); },
				memory: () => ({ openDrafts: () => st.openDrafts(), getDraft: (id: string) => st.getDraft(id), validate: (c: unknown) => st.validate(c), ownedDrafts: () => st.ownedDraftIds(), current: () => st.current(),
					setDraft: (id: string, status: any) => { if (status === "confirmed" && failConfirmOnce) { failConfirmOnce = false; throw new Error("planted: the status line failed"); } return st.setDraft(id, status); },
					write: async (items: any[], rec: any) => {
						const lines = st.prepare(items as any);
						if (batchHash(lines) !== rec.content_hash) throw new VerbError(409, "content hash mismatch");
						await new Promise((r) => setTimeout(r, 30)); // an await, as memoryWrite has one: the overlap check needs it
						if (duringWrite) { const f = duringWrite; duringWrite = null; f(); } // e.g. the nudge's read inside memoryWrite's await
						st.appendPrepared(lines);
						return lines;
					} }),
			});
			const ms = createServer((req, res) => { void mc.handle(req, res, new URL(req.url ?? "/", "http://broker")); });
			await new Promise<void>((r) => ms.listen(0, "127.0.0.1", () => r()));
			const mport = (ms.address() as any).port;
			const MP = (p: string, body: unknown = {}) => rawHttp(mport, "POST", p, writer, body);
			const draft = (n: number) => st.addDraft({ match: { duty: "health", pattern: `fix one draft ${n}` }, title: `Fix one draft ${n}`, cause: `Cause ${n}.`, fix: "", plans: [], refs: [] } as any, { conversation: "triage", by: "triage" });
			const body = (id: string) => ({ id, content: (() => { const x = st.getDraft(id)!; return { match: x.match, title: x.title, cause: x.cause, fix: x.fix, plans: x.plans }; })() });
			const optsFor = async (id: string) => json((await MP("/ceremony/memory/options", { drafts: [body(id)] })).text);
			const confirmWith = (id: string, o: any) => MP("/ceremony/memory/confirm", { drafts: [body(id)], assertion: softAssertion(k1, o?.publicKey?.challenge, ORIGIN_BROKER) });
			try {
				// M4: real expiry by the clock (no hand setDraft): options at t, then t past the draft's 14 days.
				const dA = draft(1);
				const oA = await optsFor(dA.id);
				t = Date.parse(dA.expires) + 1;
				const cA = await confirmWith(dA.id, oA);
				const listA = json((await rawHttp(mport, "GET", "/ceremony/memory/drafts", page)).text);
				check("memory T3 fix 1 (M4): a draft that passes its expiry by the clock after options is refused at confirm (409) and leaves the list; nothing written",
					typeof oA?.purpose_hash === "string" && cA.status === 409 && /expired/.test(cA.text) && !(listA?.drafts ?? []).some((x: any) => x.id === dA.id) && st.verifyFile().count === 0, `${cA.status} ${cA.text.slice(0, 120)}`);
				// M5: two overlapping confirms of the same draft with the same assertion: exactly one is written.
				const dB = draft(2);
				const oB = await optsFor(dB.id);
				const bb = { drafts: [body(dB.id)], assertion: softAssertion(k1, oB?.publicKey?.challenge, ORIGIN_BROKER) };
				const both = await Promise.all([MP("/ceremony/memory/confirm", bb), MP("/ceremony/memory/confirm", bb)]);
				check("memory T3 fix 1 (M5): two overlapping confirms of one draft: exactly one 200, the other refused, ONE entry written",
					both.filter((r) => r.status === 200).length === 1 && both.some((r) => r.status === 409 || r.status === 400) && st.verifyFile().count === 1 && st.getDraft(dB.id)?.status === "confirmed",
					both.map((r) => `${r.status} ${r.text.slice(0, 60)}`).join(" | "));
				// I2: the status line fails after the entry was written: the answer reports it stuck; dismiss is refused; the next
				// read marks it confirmed with one note; a second read writes nothing more.
				const dC = draft(3);
				const oC = await optsFor(dC.id);
				failConfirmOnce = true;
				const cC = await confirmWith(dC.id, oC);
				check("memory T3 fix 1 (I2): a status line that fails after the write: 200 with stuck [the draft], the entry written",
					cC.status === 200 && JSON.stringify(json(cC.text)?.stuck) === JSON.stringify([dC.id]) && st.verifyFile().count === 2, cC.text.slice(0, 200));
				const dC2 = draft(33); // a second stuck case, checked BEFORE any read reconciles it
				const oC2 = await optsFor(dC2.id);
				failConfirmOnce = true;
				await confirmWith(dC2.id, oC2);
				const notes0 = notes.length;
				const dis = await MP(`/ceremony/memory/drafts/${dC2.id}/dismiss`);
				check("memory T3 fix 1 (I2): dismissing a draft an owner entry already came from is refused (409 'already confirmed into an entry'), with no LOG.md dismissal line",
					dis.status === 409 && /already confirmed into an entry/.test(dis.text) && !mlogs.some((l) => l.includes(`${dC2.id} (no passkey`)), `${dis.status} ${dis.text.slice(0, 120)}`);
				const listC = json((await rawHttp(mport, "GET", "/ceremony/memory/drafts", page)).text);
				const notes1 = notes.length;
				st.openDrafts();
				check("memory T3 fix 1 (I2): the next read marks the stuck drafts confirmed (one note, once), so the list, the nudge's count and the caps no longer see them",
					!(listC?.drafts ?? []).some((x: any) => x.id === dC.id || x.id === dC2.id) && st.getDraft(dC.id)?.status === "confirmed" && st.getDraft(dC2.id)?.status === "confirmed"
						&& notes1 === notes0 + 1 && /reconciled/.test(notes[notes0] ?? "") && notes.length === notes1 && st.openDrafts().every((x) => x.id !== dC.id && x.id !== dC2.id), JSON.stringify(notes.slice(notes0)));
				// An expiry written between the confirm's check and its status line (the nudge's read in memoryWrite's await): the
				// draft still ends confirmed (expired -> confirmed is allowed when an owner entry carries its id), not stuck.
				const dD = draft(4);
				const oD = await optsFor(dD.id);
				duringWrite = () => { t = Date.parse(st.getDraft(dD.id)!.expires) + 1; void st.openDrafts(); }; // writes dD's expiry line before its entry
				const cD = await confirmWith(dD.id, oD);
				const expiredLine = readFileSync(join(memDir, "drafts.jsonl"), "utf8").includes(`"set":"${dD.id}","status":"expired"`);
				check("memory T3 fix 1 (I2): a draft that expired between the confirm's check and its status line ends confirmed (not stuck)",
					expiredLine && cD.status === 200 && JSON.stringify(json(cD.text)?.stuck) === "[]" && st.getDraft(dD.id)?.status === "confirmed", `${cD.status} ${cD.text.slice(0, 160)} ${st.getDraft(dD.id)?.status}`);
				// Fix round 3 (re-review N7): no expiry by the clock while held; on release the lifetime left at the hold's start comes
				// back, at least 24 h. dF's hold begins an hour before its expiry and lasts past it.
				const dF = draft(9);
				const expF = Date.parse(dF.expires);
				t = expF - 3_600_000; st.withhold(true);
				t = expF + 5 * 3_600_000;
				const heldRead = st.openDrafts().some((x) => x.id === dF.id), heldStatus = st.getDraft(dF.id)?.status;
				const notesN7 = notes.length;
				st.withhold(false);
				const afterF = st.getDraft(dF.id);
				const oF = await optsFor(dF.id);
				const cF = await confirmWith(dF.id, oF);
				check("memory T3 fix 3 (N7): a draft whose expiry passes while memory is held back stays open; on release it gets at least 24 h (one note naming how many) and is confirmable",
					heldRead && heldStatus === "open" && afterF?.status === "open" && st.getDraft(dF.id)?.status === "confirmed" && notes.length === notesN7 + 1 && /1 draft whose expiry passed while memory was held back/.test(notes[notesN7] ?? "")
						&& readFileSync(join(memDir, "drafts.jsonl"), "utf8").includes(`"extend":"${dF.id}","expires":"${new Date(t + 24 * 3_600_000).toISOString()}"`) && cF.status === 200 && !existsSync(join(memDir, "held-since.json")),
					`${heldRead} ${heldStatus} ${afterF?.status} ${JSON.stringify(notes.slice(notesN7))} ${cF.status} ${cF.text.slice(0, 100)}`);
				// M5: the dismissal burst: three inside a minute give one push at once and one timer push with the count (2); one more
				// counted at shutdown goes to LOG.md, not a push.
				t += 61_000;
				const ds = [draft(5), draft(6), draft(7)];
				for (const x of ds) await MP(`/ceremony/memory/drafts/${x.id}/dismiss`);
				await new Promise((r) => setImmediate(r));
				const atOnce = mpushes.length, armed = mtimers.length;
				for (const x of mtimers.splice(0)) x.fn();
				await new Promise((r) => setImmediate(r));
				check("memory T3 fix 1 (M5): three dismissals inside a minute: one push at once, one timer, then one push with the count (2); fixed text, no draft id",
					atOnce === 1 && armed === 1 && mpushes.length === 2 && mpushes.every((p) => p.title === DISMISS_PUSH_TITLE) && mpushes[1].text === dismissPushText(2) && !/d\d/.test(JSON.stringify(mpushes)),
					JSON.stringify(mpushes));
				const dE = draft(8);
				await MP(`/ceremony/memory/drafts/${dE.id}/dismiss`);
				const logs0 = mlogs.length;
				await mc.shutdown();
				check("memory T3 fix 1 (M5): at shutdown a counted dismissal goes to LOG.md (its own line), not a push; no timer left",
					mlogs.slice(logs0).some((l) => /^Ceremony memory dismissals\*\*/.test(l) && l.includes(dismissPushText(1))) && mpushes.length === 2 && mtimers.length === 0, JSON.stringify(mlogs.slice(logs0)));
			} finally { await new Promise<void>((r) => ms.close(() => r())); }
		}

		// ---- RSI R1 Task 2: a SUSPENDED head on the confirm page (scratch store, store-only write; the real memoryWrite with its
		// broker-rule and owner audit records is proven by the broker self-test). Review Focus 3: one suspended head named by a
		// retract, a reinstate and a supersede draft. Each draft alone is confirmable (its target is a head); the three in ONE
		// batch prepare in order and the later ones no longer name a head, so the batch is refused with nothing written; the
		// reinstate + supersede pair (in draft order) prepares and is written; the retract left over is refused (target gone) and
		// stays open.
		{
			const sdir = join(dir, "memory-r1"); mkdirSync(sdir, { recursive: true });
			const ss = createMemory(sdir, { now: () => new Date(t), scrub: (x: string) => x, planExists: () => false });
			// RSI R1 Task 5: each card's TRIAL line comes from trialOf (here a fixed fake that the checks switch); never hashed.
			let trialWord: string | null = "hurts";
			let prepareBroken = false; // fix round 1, item 5: the dry run meets a broken file (a 500 from the store)
			const sc = createCeremony({
				plans: () => pp as any, wa: () => wa as any, audit: () => null, now, VerbError,
				respond: (res: ServerResponse, status: number, body: unknown) => { res.writeHead(status, { "content-type": "application/json; charset=utf-8" }); res.end(JSON.stringify(body)); },
				readBody: (req: IncomingMessage) => new Promise((resolve, reject) => { let x = ""; req.on("data", (c) => { x += c; }); req.on("end", () => { try { resolve(x ? JSON.parse(x) : {}); } catch { reject(new VerbError(400, "body is not JSON")); } }); }),
				logmd: async () => {}, push: async () => {}, setTimer: () => ({}), clearTimer: () => {},
				memory: () => ({ openDrafts: () => ss.openDrafts(), getDraft: (id: string) => ss.getDraft(id), validate: (c: unknown) => ss.validate(c), ownedDrafts: () => ss.ownedDraftIds(), current: () => ss.current(),
					suspended: () => (ss as any).suspended(), setDraft: (id: string, status: any) => ss.setDraft(id, status),
					prepare: (items: any[]) => { if (prepareBroken) throw new MemoryError(500, "memory file is broken: line 3 at /Users/someone/secret-path"); return ss.prepare(items as any); },
					trialOf: (d: any) => (trialWord === null ? null : { state: "tested", verdict: trialWord, night: "2026-12-16", text: `${trialWord} · 3 cases · 2026.12.16`, warn: trialWord === "hurts", origin_unknown: false, earlier: [], draft: d.id }),
					write: async (items: any[], rec: any) => {
						const lines = ss.prepare(items as any);
						if (batchHash(lines) !== rec.content_hash) throw new VerbError(409, "content hash mismatch");
						ss.appendPrepared(lines);
						return lines;
					} }),
			} as any);
			const srv = createServer((req, res) => { void sc.handle(req, res, new URL(req.url ?? "/", "http://broker")); });
			await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
			const sport = (srv.address() as any).port;
			const SP = (p: string, body: unknown = {}) => rawHttp(sport, "POST", p, writer, body);
			try {
				const fp = "6666666666666666";
				ss.append("entry", { match: { duty: "health", pattern: "suspended lesson one", fingerprints: [fp] }, title: "Suspended lesson", cause: "Cause.", fix: "Fix.", plans: [], refs: [] } as any, { author: "claude-code" }); // m1
				ss.append("suspend" as any, null, { author: "broker-rule", target: "m1", reason: "trial-floor: floor on 2026.12.16" } as any); // m2
				const src = { conversation: "trials", by: "trial" } as any;
				const dRet = ss.addDraft(null, src, { kind: "retract", target: "m1", reason: "Suspended by the trial rule." });
				const dRei = ss.addDraft(null, src, { kind: "reinstate" as any, target: "m1" });
				const dSup = ss.addDraft({ match: { duty: "health", pattern: "suspended lesson one, rewritten" }, title: "Rewritten lesson", cause: "Better cause.", fix: "", plans: [], refs: [] } as any, src, { kind: "supersede", target: "m1", reason: "clearer" });
				const list = json((await rawHttp(sport, "GET", "/ceremony/memory/drafts", page)).text);
				const card = (id: string) => (list?.drafts ?? []).find((x: any) => x.id === id);
				check("memory R1: the page shows each draft naming a SUSPENDED head with the entry it replaces (never 'gone'); the reinstate card is kind reinstate, from trial",
					[dRet.id, dRei.id, dSup.id].every((id) => card(id)?.replaces?.id === "m1" && card(id)?.replaces?.title === "Suspended lesson")
					&& card(dRei.id)?.kind === "reinstate" && card(dRei.id)?.source?.by === "trial", JSON.stringify(list?.drafts ?? list).slice(0, 300));
				const supBody = { id: dSup.id, content: { match: dSup.match, title: dSup.title, cause: dSup.cause, fix: dSup.fix, plans: dSup.plans } };
				const edit = await SP("/ceremony/memory/options", { drafts: [{ id: dRei.id, content: { match: dSup.match, title: "x", cause: "x", fix: "", plans: [] } }] });
				check("memory R1: a reinstate draft's content cannot be edited (400, as a retract's)", edit.status === 400 && /reinstate/.test(edit.text), `${edit.status} ${edit.text.slice(0, 120)}`);
				const size0 = ss.entriesSize();
				// RSI R1 Task 5: each card carries its TRIAL line (from trialOf), as evidence beside the draft.
				check("memory R1 T5: every card on the page carries its trial line (trialOf); the TRIAL text is the store's, as given", [dRet.id, dRei.id, dSup.id].every((id) => card(id)?.trial?.text === "hurts · 3 cases · 2026.12.16" && card(id)?.trial?.draft === id), JSON.stringify(card(dRet.id)?.trial));
				const three = { drafts: [{ id: dRet.id }, { id: dRei.id }, supBody] };
				const o3r = await SP("/ceremony/memory/options", three);
				const c3 = await SP("/ceremony/memory/confirm", { ...three, assertion: softAssertion(k1, "no-challenge-was-issued", ORIGIN_BROKER) });
				// RSI R1 Task 5, ruling T2d (this check said "options 200" in Task 2): drafts that rule each other out are refused at
				// the REVIEW step (options: no challenge, no Touch ID asked for), naming the drafts and the head; confirm refuses too.
				check("memory R1 (Review Focus 3, T2d): retract + reinstate + supersede of one suspended head in ONE batch: options 409 naming the drafts and m1 ('rule each other out'), no challenge; confirm 409; nothing written, all three open",
					o3r.status === 409 && /rule each other out/.test(o3r.text) && o3r.text.includes(`${dRet.id} (retract)`) && o3r.text.includes(`${dRei.id} (reinstate)`) && o3r.text.includes("m1") && !/challenge/.test(o3r.text)
					&& c3.status === 409 && ss.entriesSize() === size0 && [dRet.id, dRei.id, dSup.id].every((id) => ss.getDraft(id)?.status === "open"), `${o3r.status} ${o3r.text.slice(0, 200)} | ${c3.status}`);
				const pairRR = await SP("/ceremony/memory/options", { drafts: [{ id: dRet.id }, { id: dRei.id }] });
				check("memory R1 T5 (T2d): the retract + reinstate pair the trial rule files for one suspension is refused at review (409, tick only one)",
					pairRR.status === 409 && /Tick only one of them/.test(pairRR.text), `${pairRR.status} ${pairRR.text.slice(0, 160)}`);
				// The trial line is not part of the batch hash: the same batch reviewed with another (or no) trial line hashes the same.
				const hA = json((await SP("/ceremony/memory/options", { drafts: [{ id: dRei.id }] })).text)?.purpose_hash;
				trialWord = "helps";
				const hB = json((await SP("/ceremony/memory/options", { drafts: [{ id: dRei.id }] })).text)?.purpose_hash;
				trialWord = null;
				const hC = json((await SP("/ceremony/memory/options", { drafts: [{ id: dRei.id }] })).text)?.purpose_hash;
				const noTrial = json((await rawHttp(sport, "GET", "/ceremony/memory/drafts", page)).text);
				trialWord = "hurts";
				prepareBroken = true;
				const b500 = await SP("/ceremony/memory/options", { drafts: [{ id: dRei.id }] });
				prepareBroken = false;
				check("memory R1 T5 (fix 5): a broken file met by the review's dry run answers 500 'internal error' only (never a 409 carrying the store's message)",
					b500.status === 500 && json(b500.text)?.error === "internal error" && !b500.text.includes("secret-path"), `${b500.status} ${b500.text.slice(0, 120)}`);
				check("memory R1 T5: the trial line is NOT in the batch hash (hurts, helps and no trial line give one purpose hash); without a trial line a card has no trial field",
					typeof hA === "string" && hA === hB && hB === hC && (noTrial?.drafts ?? []).every((x: any) => !("trial" in x)), `${hA} ${hB} ${hC}`);
				const two = { drafts: [{ id: dRei.id }, supBody] };
				const o2 = json((await SP("/ceremony/memory/options", two)).text);
				const c2 = await SP("/ceremony/memory/confirm", { ...two, assertion: softAssertion(k1, o2?.publicKey?.challenge, ORIGIN_BROKER) });
				const cj = json(c2.text);
				check("memory R1 (Review Focus 3): reinstate + supersede of the suspended head in one batch prepare in draft order: m3 reinstate of m1, m4 supersede of m1; m4 current, nothing suspended",
					c2.status === 200 && cj?.entries?.[0]?.id === "m3" && cj.entries[0].kind === "reinstate" && cj.entries[0].target === "m1" && cj.entries[1]?.id === "m4" && cj.entries[1].kind === "supersede"
					&& JSON.stringify(ss.current().map((e) => e.id)) === '["m4"]' && (ss as any).suspended().length === 0 && ss.getDraft(dRei.id)?.status === "confirmed", `${c2.status} ${c2.text.slice(0, 200)}`);
				const left = await SP("/ceremony/memory/options", { drafts: [{ id: dRet.id }] });
				check("memory R1: the retract draft left over no longer names a head: options 409 (target gone), and it stays open until dismissed or expired",
					left.status === 409 && /no longer current/.test(left.text) && ss.getDraft(dRet.id)?.status === "open", `${left.status} ${left.text.slice(0, 120)}`);
				const list2 = json((await rawHttp(sport, "GET", "/ceremony/memory/drafts", page)).text);
				check("memory R1: its card says the entry is gone (replaces null)", (list2?.drafts ?? []).find((x: any) => x.id === dRet.id)?.replaces === null);
				// A reinstate draft of a head that is current again (after the owner's reinstate) is refused at options (409).
				ss.append("suspend" as any, null, { author: "broker-rule", target: "m4", reason: "trial-harm" } as any); // m5
				const dRei2 = ss.addDraft(null, src, { kind: "reinstate" as any, target: "m4" });
				ss.append("reinstate" as any, null, { author: "owner", draft: "d99", target: "m4", assertion: { credential: "x", purpose: "x", nonce: "x", authenticatorData: "x", clientDataJSON: "x", signature: "x" } }); // m6
				const stale = await SP("/ceremony/memory/options", { drafts: [{ id: dRei2.id }] });
				check("memory R1: a reinstate draft whose head is no longer suspended is refused at options (409, 'no longer suspended'), nothing written", stale.status === 409 && /no longer suspended/.test(stale.text) && ss.verifyFile().count === 6, `${stale.status} ${stale.text.slice(0, 120)}`);
			} finally { await new Promise<void>((r) => srv.close(() => r())); }
		}

		// ---- a fault is a 500 with the headers, not a crash ------------------------------------------------------------------
		listThrows = true;
		const boom = await GET("/ceremony/plans");
		listThrows = false;
		check("ceremony T3: a fault inside a route is a 500 'internal error' with the headers (no stack in the answer)",
			boom.status === 500 && headersOk(boom.headers) && json(boom.text)?.error === "internal error" && !boom.text.includes("planted"), boom.text.slice(0, 120));

		// ---- Approval follow-up 2 (P2): at shutdown the F5/F6 timers are cancelled and what they held goes to LOG.md, not a push.
		// LAST in this self-test: shutdown() stops the ceremony's timers for good.
		t += 61_000;
		const sd = await Promise.all([1, 2, 3].map((i) => pp.create({ verb: "snapshot_create", args: { vm: "lab-1", name: `shutdown ${i}` }, key: `pm-sd-${i}` })));
		for (const b of sd) await POST(`/ceremony/plans/${b.id}/deny`); // the first pushed at once, two counted (timer armed)
		t += 61_000;
		let refused429 = 0; const logsThr = logs.length;
		for (let i = 0; i < OPTIONS_PER_MINUTE + 3; i++) if ((await POST(`/ceremony/plans/${d.id}/options`)).status === 429) refused429++; // a first line, then the rest counted
		await new Promise((r) => setImmediate(r));
		const armedNow = timers.slice(), pushesSd = pushes.length, logsSd = logs.length;
		await cer.shutdown();
		const sdLines = logs.slice(logsSd);
		// A flood still running from the checks above counts every refusal; a new flood writes its first line and counts the rest.
		const counted = refused429 - (logs.slice(logsThr, logsSd).some((l) => /until it stops\.$/.test(l)) ? 1 : 0), cw = `${counted} more request${counted === 1 ? "" : "s"} refused with 429 before the broker stopped`;
		check("follow-up 2 (P2): shutdown cancels both armed timers and writes the counted denials (2) and the throttled requests counted since the first line to LOG.md, with no push",
			armedNow.length === 2 && timers.length === 0 && pushes.length === pushesSd && sdLines.length === 2
			&& sdLines.some((l) => l.includes(denyPushText(2)) && /not yet pushed when the broker stopped/.test(l)) && counted >= 1 && sdLines.some((l) => l.includes(THROTTLE_TEXT) && l.includes(cw)),
			JSON.stringify({ armed: armedNow.length, left: timers.length, sdLines, pushed: pushes.length - pushesSd }));
		for (const x of armedNow) x.fn(); // a timer that fires anyway after shutdown
		await cer.shutdown();
		await new Promise((r) => setImmediate(r));
		check("follow-up 2 (P2): after shutdown a late timer and a second shutdown write and push nothing", logs.length === logsSd + 2 && pushes.length === pushesSd, `${logs.length - logsSd} ${pushes.length - pushesSd}`);
	} finally {
		await new Promise<void>((r) => server.close(() => r()));
		rmSync(dir, { recursive: true, force: true });
	}
}
