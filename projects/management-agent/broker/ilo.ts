// ilo.ts: the broker's HPE iLO 4 Redfish client for the hardware monitor (phase 12).
//
// What it does: read-only GETs as the iLO's monitor account (role "monitor"), the two log tails the monitor watches,
// and the three reset actions as the Administrator account (role "admin"; only ever called by the hardware actions,
// which the owner has switched to act mode).
//
// Safety rules (constraints of phase 12, finding F11):
//  - TLS: every request carries --pinnedpubkey with the site's pin (SITE_ILO_PIN). The iLO's certificate is
//    self-signed, so -k stays (the chain cannot be verified; the pin is what proves it is the iLO), exactly as in
//    scripts/ilo-redfish.sh. A missing or malformed pin is refused BEFORE curl runs, and before the credentials are
//    fetched, so a password can never go to an unpinned peer. The pin regex is the one in scripts/ilo-pin.sh and
//    broker/site.ts.
//  - Credentials: the injected `cred(role)` supplies them (the caller reads the Keychain; this file never does) and
//    they reach curl as a config file on stdin (-K -), never on a command line, never in a message. A null from
//    `cred` (item missing) is refused with no request.
//  - Failures are typed (IloError.kind) so the monitor can mark readings stale and say why: "pin" (curl exit 90, the
//    server's key is not the pinned one), "timeout" (exit 28 or killed at the limit), "auth" (HTTP 401/403, or no
//    credentials), "http" (any other transport or HTTP failure), "parse" (a 2xx whose body is not JSON).
//    Error messages never contain the credentials or the response body.
import { parseLogPage, type LogEntry } from "./hw-rules.ts";

/** The shape of broker.ts's run() (not exported there): the injected command runner, so tests can fake curl. */
export type RunFn = (cmd: string, args: string[], opts?: { timeoutMs?: number; input?: string; maxBuffer?: number }) => Promise<{ code: number; out: string; err: string; incomplete?: "time limit" | "output limit" }>;

/** Escape a value for a double-quoted curl config string (-K): backslash and double quote get a backslash. The caller
 *  refuses line breaks first (they would end the config line). Shared with push.ts. */
export const curlCfgEscape = (v: string): string => v.replace(/\\/g, "\\\\").replace(/"/g, '\\"');

export type IloErrorKind = "timeout" | "pin" | "auth" | "http" | "parse";
export class IloError extends Error {
	kind: IloErrorKind;
	constructor(kind: IloErrorKind, message: string) { super(message); this.name = "IloError"; this.kind = kind; }
}

// Same rule as scripts/ilo-pin.sh: one or more sha256//<43 base64 chars>= joined by ";", nothing else (no file path).
const PIN_HASH = "sha256//[A-Za-z0-9+/]{43}=";
const PIN_RE = new RegExp(`^${PIN_HASH}(;${PIN_HASH})*$`);

export type IloReset = "Nmi" | "ForceRestart" | "PushPowerButton";
const RESETS: readonly string[] = ["Nmi", "ForceRestart", "PushPowerButton"];

/** iLO 4 pages its log listings at 30 entries. */
const PAGE = 30;
/** Fewer entries than this on the last page and the page before it is read too, so a fresh page break loses nothing. */
const MIN_TAIL = 10;
// Where each log lives and which end holds the newest entries. Live check 2026-12-08: IML (82 entries) and IEL (305)
// both list OLDEST first, newest on the last page. (A first reading of the IEL suggested page 1 was newest; the real
// capture shows page 1 = ids 1-30 from 18:49 and page 11 = ids 301-305 from 21:10.) Kept as a table so that one
// firmware that orders a log the other way is a one-word change.
const LOGS: Record<"IML" | "IEL", { path: string; newestLast: boolean }> = {
	IML: { path: "Systems/1/LogServices/IML/Entries/", newestLast: true },
	IEL: { path: "Managers/1/LogServices/IEL/Entries/", newestLast: true },
};

export function createIlo(o: {
	host: string;
	pin: string;
	cred: (role: "monitor" | "admin") => Promise<{ user: string; pass: string } | null>;
	run: RunFn;
}) {
	/** One curl call. `extra` are the method and body arguments (no secrets in them). Returns the parsed JSON body. */
	async function call(role: "monitor" | "admin", rel: string, extra: string[] = []): Promise<{ status: number; body: any }> {
		// Pin first: nothing (not even the Keychain read behind cred) happens for a bad pin.
		if (!PIN_RE.test(o.pin ?? "")) throw new IloError("pin", "the iLO pin (SITE_ILO_PIN) is missing or malformed; no request was sent");
		const c = await o.cred(role);
		if (!c || !c.user || !c.pass) throw new IloError("auth", `no ${role} credentials for the iLO; no request was sent`);
		// A line break would end the curl config line early and could add options: refuse instead of escaping.
		if (/[\r\n\0]/.test(c.user + c.pass)) throw new IloError("auth", `the ${role} credentials hold a control character; no request was sent`);
		const esc = curlCfgEscape;
		const input = `user = "${esc(c.user)}:${esc(c.pass)}"\n`;
		const url = `https://${o.host}/redfish/v1/${rel}`;
		// -w appends the HTTP status after the body on its own line; -k as in ilo-redfish.sh (the pin does the proving).
		const args = ["-sk", "--max-time", "20", "--pinnedpubkey", o.pin, "-K", "-", "-w", "\n%{http_code}", ...extra, url];
		const r = await o.run("curl", args, { input, timeoutMs: 30_000, maxBuffer: 8 * 1024 * 1024 });
		if (r.incomplete === "time limit" || r.code === 28) throw new IloError("timeout", "the iLO did not answer within 20 s");
		if (r.code === 90) throw new IloError("pin", "the iLO's public key does not match the pin (curl exit 90); nothing was sent");
		if (r.code !== 0) throw new IloError("http", `curl failed (exit ${r.code}) reaching the iLO`);
		const nl = r.out.lastIndexOf("\n");
		const status = Number(r.out.slice(nl + 1).trim());
		const text = r.out.slice(0, Math.max(0, nl));
		if (!Number.isInteger(status) || status < 100) throw new IloError("http", "no HTTP status in the iLO's answer");
		if (status === 401 || status === 403) throw new IloError("auth", `the iLO refused the ${role} account (HTTP ${status})`);
		let body: any = null;
		try { body = text.trim() === "" ? null : JSON.parse(text); } catch { body = undefined; }
		return { status, body: body === undefined ? Symbol.for("unparsed") : body };
	}

	const unparsed = (b: any) => b === Symbol.for("unparsed");

	async function get(rel: string): Promise<any> {
		const { status, body } = await call("monitor", rel);
		if (status < 200 || status >= 300) throw new IloError("http", `the iLO answered HTTP ${status} for ${rel}`);
		if (unparsed(body) || body === null) throw new IloError("parse", `the iLO's answer for ${rel} is not JSON`);
		return body;
	}

	/**
	 * The newest log entries of one log, oldest first: the last page, plus the page before it when the last holds
	 * fewer than MIN_TAIL (a page break just happened). The first request (page 1, no query) also gives the entry
	 * count; it is reused when it already is a page we need. Entries come from parseLogPage, the one place that
	 * maps Redfish fields.
	 */
	async function getLogTail(kind: "IML" | "IEL"): Promise<LogEntry[]> {
		const log = LOGS[kind];
		const first = await get(log.path);
		// An answer with no count at all is not an empty log: the monitor would read it as "no new entries" for ever.
		const rawCount = first?.["Members@odata.count"] ?? first?.Total;
		if (rawCount === undefined || rawCount === null) throw new IloError("parse", `the iLO's ${kind} answer carries no entry count`);
		const count = Number(rawCount);
		if (!Number.isFinite(count)) throw new IloError("parse", `the iLO's ${kind} entry count is not a number`);
		if (count <= 0) return [];
		const lastPage = Math.max(1, Math.ceil(count / PAGE));
		const page = async (n: number): Promise<LogEntry[]> => (n === 1 ? parseLogPage(first) : parseLogPage(await get(`${log.path}?page=${n}`)));
		// The page that holds the newest entries, and its neighbour towards the older ones.
		const newestPage = log.newestLast ? lastPage : 1;
		const olderPage = log.newestLast ? lastPage - 1 : 2;
		const head = await page(newestPage);
		if (head.length >= MIN_TAIL || olderPage < 1 || olderPage > lastPage) return head;
		const more = await page(olderPage);
		// Time order, oldest first, whichever end of the log the newest entries sit at.
		return log.newestLast ? [...more, ...head] : [...head, ...more].reverse();
	}

	/** An iLO reset action as the admin account. Never throws: the caller logs `detail` either way. */
	async function reset(type: IloReset): Promise<{ ok: boolean; detail: string }> {
		if (!RESETS.includes(type)) throw new IloError("http", `unknown reset type ${String(type)}`);
		try {
			const { status } = await call("admin", "Systems/1/Actions/ComputerSystem.Reset/",
				["-X", "POST", "-H", "Content-Type: application/json", "-d", JSON.stringify({ ResetType: type })]);
			// iLO 4 answers 200 with a "Success" ExtendedInfo message; any 2xx is the action accepted.
			return status >= 200 && status < 300 ? { ok: true, detail: `${type} accepted (HTTP ${status})` } : { ok: false, detail: `${type} refused (HTTP ${status})` };
		} catch (e) {
			return { ok: false, detail: `${type} not sent: ${e instanceof IloError ? `${e.kind}: ${e.message}` : String(e)}` };
		}
	}

	return { get, getLogTail, reset };
}
