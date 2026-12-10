// push.ts: the Pushover sender for the hardware monitor (phase 12, task 6).
//
// What it does: turns one monitor message into one Pushover push (https://pushover.net/api), end-to-end encrypted when
// the owner has saved a key, and falls back to the Mac's notification centre when anything is missing or fails.
// Nothing here ever throws out of send(): the monitor's tick must complete whatever Pushover does (Review Focus 5).
//
// Rules (constraints of phase 12):
//  - Credentials come from the Keychain through the injected `secret(name)` (PUSHOVER_APP_TOKEN, PUSHOVER_USER_KEY,
//    PUSHOVER_E2E_KEY) and reach curl ONLY as a config file on stdin (`-K -`, `form-string = "name=value"` lines),
//    never on a command line, never in a log line. A value with a line break is refused (it would end the config line).
//  - Text: one line, no site value (addresses, MACs, VM names, host names: replaced by [host] / [vm]), no link, at most
//    200 characters. The scrub takes the site values as an argument and makes no network call.
//  - Priority 2 (emergency) adds retry=60 and expire=3600. Emergencies and sends marked `unlimited` (would-act notices) are
//    never rate-limited; the other pushes are limited to 6 per rolling hour (the excess goes to the Mac, result "limited").
//  - W0.4 (merge): a normal push over the hourly limit is no longer lost to the Mac alone: its text is QUEUED (in memory, at
//    most 50; only TITLES are kept; a broker restart drops it, the Mac notice was shown at once). flush() (called by the broker every minute and
//    before each send) turns the queue into ONE push "and N more: <first two titles>" (priority 0) as soon as a slot is free (the
//    oldest counted push is over an hour old) or 15 minutes after the first queued item, whichever is first. At most one
//    merged push per 15 minutes, and the 15-minute path may take the hour's count to 7 but never beyond (so the budget is
//    exceeded by one push at most). Emergencies (priority 2) and `unlimited` sends never queue and are never delayed.
//  - End-to-end encryption, exactly as Pushover documents it (https://pushover.net/api#e2ee): with `encrypted=1` the
//    fields message, title, url and url_title are each encrypted independently: gzip the plaintext, 16 random IV bytes,
//    AES-256-CBC (PKCS7) with the 256-bit key, HMAC-SHA256 over IV + ciphertext with the SAME key, then base64 of
//    IV + ciphertext + HMAC. The key is a 64-character hex string (32 raw bytes: the documented openssl example passes
//    the hex to `-K` and `hexkey:`). Only message and title are sent (no url). Priority, retry and expire stay plain.
//    Without a (valid) key the push goes unencrypted and the fact is logged once an hour. The documentation does not say
//    whether emergency priority works with encryption: if the API refuses an encrypted priority-2 push (HTTP 4xx), that
//    one push is repeated unencrypted and logged "sent unencrypted (emergency)".
//  - A failure (missing item, curl error, non-2xx) sends the Mac notification instead and writes ONE LOG.md line per
//    reason per hour, not one per tick.
import { createCipheriv, createHmac, randomBytes } from "node:crypto";
import { gzipSync } from "node:zlib";
import { curlCfgEscape, type RunFn } from "./ilo.ts";

export type PushResult = "sent" | "mac" | "limited";
const API = "https://api.pushover.net/1/messages.json";
const HOUR = 3_600_000;
const MAX_NORMAL_PER_HOUR = 6;
const MERGE_AFTER_MS = 15 * 60_000; // the longest a queued text waits for a free slot; also the gap between merged pushes
const MAX_QUEUED = 50;
const E2E_KEY_RE = /^[0-9a-fA-F]{64}$/;
const MAC_RE = /\b[0-9A-Fa-f]{2}(?:[:-][0-9A-Fa-f]{2}){5}\b/g;
const IPV4_RE = /\b\d{1,3}(?:\.\d{1,3}){3}\b/g;
const URL_RE = /\b(?:https?|ftp):\/\/\S*/gi;

/** The text of one push: control characters to spaces, links removed, every site value replaced ([host] for addresses,
 *  names with a dot and MACs; [vm] for other names), clipped to 200 characters. Longest values first, so a value that
 *  contains another is replaced whole. Alphanumeric values only match as whole words (a VM named "xo" must not eat
 *  "next"). No network call: the caller passes the values in. */
export function pushText(text: string, siteValues: string[], domains: string[] = []): string {
	let s = String(text ?? "").replace(/[\u0000-\u001f\u007f\u0085\u2028\u2029]+/g, " ").replace(URL_RE, "");
	// The site's domain, and any name under it (xo.<domain>), goes whole to [host] before the single-value pass.
	for (const d of domains.map((x) => String(x ?? "").trim().replace(/^\.+/, "")).filter(Boolean)) {
		s = s.replace(new RegExp(`(?<![A-Za-z0-9-])(?:[A-Za-z0-9-]+\\.)*${d.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![A-Za-z0-9-])`, "gi"), "[host]");
	}
	const values = [...new Set((siteValues ?? []).map((v) => String(v ?? "").trim()).filter((v) => v.length > 0))].sort((a, b) => b.length - a.length);
	for (const v of values) {
		const tag = /[.:]/.test(v) ? "[host]" : "[vm]"; // addresses, MACs and dotted host names vs plain VM names
		const esc = v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
		s = s.replace(new RegExp(`(?<![A-Za-z0-9])${esc}(?![A-Za-z0-9])`, "gi"), tag);
	}
	s = s.replace(MAC_RE, "[host]").replace(IPV4_RE, "[host]").replace(/\s{2,}/g, " ").trim();
	return s.slice(0, 200);
}

/** Pushover's documented end-to-end field encryption (see the header). `iv` is injectable for tests only. */
export function e2eEncrypt(plain: string, keyHex: string, iv: Buffer = randomBytes(16)): string {
	if (!E2E_KEY_RE.test(keyHex)) throw new Error("the end-to-end key is not 64 hex characters");
	const key = Buffer.from(keyHex, "hex");
	const cipher = createCipheriv("aes-256-cbc", key, iv); // PKCS7 padding is Node's default
	const ct = Buffer.concat([cipher.update(gzipSync(Buffer.from(plain, "utf8"), { level: 9 })), cipher.final()]);
	const mac = createHmac("sha256", key).update(Buffer.concat([iv, ct])).digest();
	return Buffer.concat([iv, ct, mac]).toString("base64");
}

/** The VM names to scrub: the names of the last vms() read plus the seed (remediation.json keep_running keys, read at
 *  once so the names are covered before the first vms() read after a broker restart). Duplicates removed. */
export function vmNamesForScrub(last: string[], seed: string[]): string[] {
	return [...new Set([...(last ?? []), ...(seed ?? [])].filter((n) => typeof n === "string" && n))];
}

export function createPush(o: {
	secret: (name: string) => Promise<string | null | undefined>;
	run: RunFn;
	mac: (title: string, text: string) => Promise<unknown>;
	logmd: (text: string) => Promise<unknown>;
	siteValues: () => string[];
	/** the site's domain(s): the domain and every name under it is scrubbed to [host] */
	siteDomains?: () => string[];
	now?: () => number;
}) {
	const now = o.now ?? Date.now;
	const sentAt: number[] = []; // times of the non-emergency pushes that went out (rolling hour)
	const loggedAt = new Map<string, number>(); // reason -> when it was last written to LOG.md
	const queue: Array<{ label: string; at: number }> = []; // titles of pushes over the hourly limit, waiting to be merged
	let queueDropped = 0; // texts beyond MAX_QUEUED: counted in "and N more", never listed
	let lastMergedAt = -Infinity;
	let flushing = false;

	/** One LOG.md line per reason per hour. Never throws. */
	async function logOnce(reason: string, text: string) {
		const t = now();
		const last = loggedAt.get(reason);
		if (last !== undefined && t - last < HOUR) return;
		loggedAt.set(reason, t);
		try { await o.logmd(`Pushover** (broker): ${text}`); } catch { /* a failing log must not break the tick */ }
	}

	/** The Mac notification instead; the reason is logged once an hour. */
	async function fallback(reason: string, title: string, text: string, result: PushResult): Promise<PushResult> {
		await logOnce(reason, `push not sent (${reason}); showing it on the Mac instead`);
		try { await o.mac(title, text); } catch { /* nothing more to try */ }
		return result;
	}

	/** One curl call. `fields` go in a curl config on stdin. Returns the HTTP status (0 when curl itself failed). */
	async function post(fields: Array<[string, string]>): Promise<number> {
		let input = "";
		for (const [k, v] of fields) input += `form-string = "${curlCfgEscape(`${k}=${v}`)}"\n`;
		const r = await o.run("curl", ["-s", "--max-time", "20", "-K", "-", "-o", "/dev/null", "-w", "%{http_code}", API], { input, timeoutMs: 30_000, maxBuffer: 64 * 1024 });
		if (r.code !== 0 || r.incomplete) return 0;
		const status = Number(r.out.trim().slice(-3));
		return Number.isInteger(status) ? status : 0;
	}

	/** The part of a send after the limit check: secrets, optional encryption, one curl call. `count`: it enters the rolling
	 *  hour's tally. Never throws. */
	async function deliver(prio: -1 | 0 | 1 | 2, title: string, text: string, count: boolean): Promise<PushResult> {
		try {
			const emergency = prio === 2;
			const [token, user] = await Promise.all([o.secret("PUSHOVER_APP_TOKEN"), o.secret("PUSHOVER_USER_KEY")]);
			if (!token) return await fallback("Keychain item PUSHOVER_APP_TOKEN is missing", title, text, "mac");
			if (!user) return await fallback("Keychain item PUSHOVER_USER_KEY is missing", title, text, "mac");
			if (/[\r\n\0]/.test(token + user)) return await fallback("a Pushover Keychain item holds a control character", title, text, "mac");
			const keyRaw = ((await o.secret("PUSHOVER_E2E_KEY")) ?? "").trim();
			const e2e = E2E_KEY_RE.test(keyRaw) ? keyRaw : null;
			if (!e2e) await logOnce("e2e", keyRaw ? "PUSHOVER_E2E_KEY is not 64 hex characters; pushes go out unencrypted" : "end-to-end encryption is not configured (no PUSHOVER_E2E_KEY); pushes go out unencrypted");
			const common: Array<[string, string]> = [["token", token], ["user", user], ["priority", String(prio)]];
			if (emergency) common.push(["retry", "60"], ["expire", "3600"]);
			const plain: Array<[string, string]> = [...common, ["title", title], ["message", text]];
			let status: number;
			if (e2e) {
				status = await post([...common, ["encrypted", "1"], ["title", e2eEncrypt(title, e2e)], ["message", e2eEncrypt(text, e2e)]]);
				// Not documented whether emergency priority works with encryption: if refused (4xx), this one goes unencrypted.
				if (emergency && status >= 400 && status < 500) {
					status = await post(plain);
					if (status >= 200 && status < 300) await logOnce("e2e-emergency", "sent unencrypted (emergency); the API refused the encrypted priority-2 push");
				}
			} else status = await post(plain);
			if (status >= 200 && status < 300) { if (count) sentAt.push(now()); return "sent"; }
			return await fallback(status ? `Pushover answered HTTP ${status}` : "curl could not reach Pushover", title, text, "mac");
		} catch (e) {
			// Anything unexpected (a Keychain read throwing, ...): same fallback, with the error's message only.
			return await fallback(`error: ${String((e as Error)?.message ?? e).slice(0, 80)}`, "Host monitor", text, "mac");
		}
	}

	const prune = () => { const t = now(); while (sentAt.length && t - sentAt[0] >= HOUR) sentAt.shift(); };

	/** W0.4: sends the ONE merged push when one is due (see the header). Safe to call as often as wanted, never throws, and
	 *  never runs twice at once. Returns true when a merged push was attempted. */
	async function flush(): Promise<boolean> {
		if (flushing || queue.length === 0) return false;
		flushing = true;
		try {
			const t = now();
			if (t - lastMergedAt < MERGE_AFTER_MS) return false; // at most one merged push per 15 minutes
			prune();
			const slotFree = sentAt.length < MAX_NORMAL_PER_HOUR;
			// The 15-minute path may exceed the limit by one push, never by more.
			const overdue = t - queue[0].at >= MERGE_AFTER_MS && sentAt.length < MAX_NORMAL_PER_HOUR + 1;
			if (!slotFree && !overdue) return false;
			const n = queue.length + queueDropped;
			const first = queue.slice(0, 2).map((x) => x.label).join("; ");
			queue.length = 0; queueDropped = 0; lastMergedAt = t;
			// The slot is counted BEFORE the await: a send arriving while this delivery is in flight must see it (else the hour
			// could pass 7). A delivery that fails (Mac fallback) gives the slot back.
			sentAt.push(t);
			const r = await deliver(0, "Host monitor", `and ${n} more: ${first}`.slice(0, 200), false);
			if (r !== "sent") { const i = sentAt.lastIndexOf(t); if (i >= 0) sentAt.splice(i, 1); }
			return true;
		} catch { return false; } finally { flushing = false; }
	}

	/** `opts.unlimited`: the push bypasses the hourly limit and is not counted in it (the monitor's would-act notices: the owner
	 *  must see what the monitor WOULD have done; the guard's containment notices). Priority 2 is always unlimited and never
	 *  queued. A normal push over the limit goes to the Mac now and is queued for the merged push (see flush()). */
	async function send(prio: -1 | 0 | 1 | 2, rawTitle: string, rawText: string, opts: { unlimited?: boolean } = {}): Promise<PushResult> {
		try {
			const values = o.siteValues(), domains = o.siteDomains?.() ?? [];
			const text = pushText(rawText, values, domains);
			// "Host monitor" is neutral: the host's own name is a site value and must not leave the Mac.
			const title = pushText(rawTitle, values, domains).slice(0, 60) || "Host monitor";
			const unlimited = prio === 2 || opts.unlimited === true;
			if (!unlimited) {
				prune();
				await flush(); // a merged push that is due goes first (it takes the free slot, if any)
				prune();
				if (sentAt.length >= MAX_NORMAL_PER_HOUR) {
					if (queue.length < MAX_QUEUED) queue.push({ label: title, at: now() }); else queueDropped++;
					return await fallback("rate limit: 6 pushes in an hour", title, text, "limited");
				}
			}
			return await deliver(prio, title, text, !unlimited);
		} catch (e) {
			return await fallback(`error: ${String((e as Error)?.message ?? e).slice(0, 80)}`, "Host monitor", pushText(rawText, o.siteValues?.() ?? [], o.siteDomains?.() ?? []), "mac");
		}
	}
	return { send, flush };
}
