// approve.js: the broker's approval page (roadmap 3.2, Task 3).
//
// /approve/            the plans waiting for the owner (GET /ceremony/plans), newest first, each linking to its own page.
// /approve/<plan id>   one plan from the broker's own record (GET /ceremony/plans/<id>): the action in words, the summary,
//                      every resolved argument as a labelled row, the FULL content digest with its first 8 hex set large (to
//                      compare with the console's card), expiry and the owner-day hints (quiet hours, latest start).
//   Approve: POST options (the broker issues a challenge for approve:<id>:<digest> as the plan stands NOW) -> stop if that
//   digest is not the one on screen -> navigator.credentials.get (Touch ID) -> POST approve -> the broker's answer shown.
//   Deny: POST deny (no passkey; pending plans only, final review I3). Every broker string is set with textContent.
import { $, api, assertWith, callout, el, fmtTime, initTheme, left, renderAudit, visible } from "/approve/common.js";

// Plain words for each verb (the console's labels, agent/web/approvals.js); destructive and emergency verbs in capitals.
const VERB_LABEL = { vm_contain: "EMERGENCY STOP", vm_release: "release vm", vm_start: "start vm", vm_clean_shutdown: "shut down vm", vm_clean_reboot: "reboot vm",
	snapshot_create: "snapshot", snapshot_delete: "DELETE SNAPSHOT", patch_vm: "patch vm", vm_build: "build vm", vm_build_iso: "build vm from iso",
	sandbox_create: "create sandbox", sandbox_reset: "reset sandbox", sandbox_destroy: "DESTROY sandbox", sandbox_exec: "RUN COMMAND in another owner's sandbox",
	vm_setup: "set up vm (users, packages)", vm_exec: "RUN COMMAND in vm", vm_delegate: "OPEN A WINDOW (changes without asking)",
	host_maintenance: "HOST MAINTENANCE (all guests go down)", host_guests_up: "start guests after maintenance",
	host_bios: "BIOS EXPERIMENT (host reboots, all guests go down)", host_firmware: "FIRMWARE UPDATE", restore_test: "restore test", restore_cleanup: "REMOVE RESTORE-TEST COPY" };
const verbWords = (v) => VERB_LABEL[v] ?? String(v ?? "unknown action");
const isDigest = (d) => /^[0-9a-f]{64}$/.test(String(d ?? ""));
const PLAN_ID = /^\/approve\/(p-[a-z0-9]{10,40})$/;

// `visible` (control and bidi characters shown as escapes) lives in common.js since roadmap 3.3 Task 3: the memory page uses it too.

/** Task 5 (deferred Task 3 minor): a broker string for the screen, made visible; nothing at all for a missing one (a plan with
 *  no summary showed "undefined"). */
const shown = (t) => (t === undefined || t === null ? "" : visible(t));

/** The full digest in groups of 8 hex, for reading aloud against another screen. */
const grouped = (d) => String(d).match(/.{1,8}/g).join(" ");

function digestBlock(digest) {
	if (!isDigest(digest)) return callout("error", "digest", "This plan has no content digest the broker can bind an approval to: it cannot be approved.");
	return el("section", "digest", undefined,
		el("div", "head", undefined, el("span", "label", "| content digest · compare with the console card"), el("span", "short", digest.slice(0, 8))),
		el("div", "full", grouped(digest)));
}

function rowsOf(p) {
	// Nested values (an object or a list) are shown as one line of JSON; plain values as they are. Every row is textContent, with
	// control and bidi characters shown as escapes (visible).
	const show = (v) => (v !== null && typeof v === "object" ? JSON.stringify(v) : String(v));
	const rows = [["action", verbWords(p.verb)], ["verb", p.verb], ...Object.entries(p.resolved ?? {}).map(([k, v]) => [k, show(v)]),
		["plan", p.id], ["requested", fmtTime(p.created)], ["expires", `${fmtTime(p.expires)} (${left(p.expires)})`],
		...(typeof p.starts === "string" ? [["starts", p.starts]] : []), ...(typeof p.held === "string" ? [["held", p.held]] : []),
		...(p.decision ? [["decision", `${p.decision.kind}${p.decision.via ? ` by ${p.decision.via}` : ""}${p.decision.by ? ` (${p.decision.by})` : ""} · ${fmtTime(p.decision.at)}${p.decision.reason ? ` · ${p.decision.reason}` : ""}`]] : [])];
	return el("dl", "rows", undefined, rows.map(([k, v]) => el("div", "meta-row", undefined, el("dt", "", visible(k)), el("dd", "", visible(v)))));
}

async function showList() {
	document.title = "vmh000 broker · approvals";
	const j = await api("/ceremony/plans");
	renderAudit(j.audit);
	const plans = [...(j.plans ?? [])].sort((a, b) => String(b.created).localeCompare(String(a.created)));
	const head = [el("p", "label muted", "| waiting for you"), el("h1", "display", plans.length ? `${plans.length} plan${plans.length === 1 ? "" : "s"} to decide.` : "Nothing to decide."),
		el("p", "lede", "Each plan is shown from the broker's own record. Open one to read it in full, compare its digest with the console card, and approve it with Touch ID here.")];
	// Roadmap 3.3 Task 3: the "Memory drafts" section: how many drafts wait (the count only; the drafts themselves, model-written
	// text, are shown on their own page). A broker without memory, or one that cannot read it, shows nothing here.
	let memory = null;
	try { const mj = await api("/ceremony/memory/drafts"); const n = (mj.drafts ?? []).length;
		memory = el("section", "memory-note", undefined, el("div", "section-label", "memory drafts"),
			el("p", "body-sm", n ? `${n} memory draft${n === 1 ? "" : "s"} wait${n === 1 ? "s" : ""} for you to confirm or dismiss.` : "No memory draft is waiting."),
			Object.assign(el("a", "label", "[M] memory drafts →"), { href: "/approve/memory" }));
	} catch { memory = null; }
	if (!plans.length) { $("#view").replaceChildren(...head, el("p", "empty label", "no plan is waiting for the owner"), ...(memory ? [memory] : [])); return; }
	const list = el("ul", "plans", undefined, plans.map((p) => el("li", "", undefined,
		// Task 5: every broker string here is made visible too: an unknown verb's own text (verbWords' fallback) and the
		// plan store's `starts` hint, like the summary.
		Object.assign(el("a", "", undefined, el("span", "what", visible(verbWords(p.verb))), el("span", "hex", isDigest(p.digest) ? p.digest.slice(0, 8) : "--------"),
			el("span", "summary", shown(p.summary)), el("span", "meta label nocase", `${visible(p.id)} · expires ${fmtTime(p.expires)} (${left(p.expires)})${p.starts ? ` · starts ${visible(p.starts)}` : ""}`)), { href: `/approve/${p.id}` }))));
	$("#view").replaceChildren(...head, list, ...(memory ? [memory] : []));
}

async function showPlan(id) {
	let j;
	try { j = await api(`/ceremony/plans/${id}`); } catch (e) {
		$("#view").replaceChildren(el("p", "label muted", "| plan"), el("h1", "display", "Plan not found."), callout("error", e.status === 404 ? "404" : "error", e.message),
			Object.assign(el("a", "label", "← all waiting plans"), { href: "/approve/" }));
		return;
	}
	renderAudit(j.audit);
	const p = j.plan;
	document.title = `vmh000 broker · ${visible(verbWords(p.verb))}`;
	const pending = p.status === "pending";
	const out = el("div", "", undefined);
	out.setAttribute("role", "status");
	const approve = el("button", "btn accent", "approve with touch id");
	const deny = el("button", "btn danger", "deny");
	approve.type = "button"; deny.type = "button";
	// Final review I3: this page denies PENDING plans only (any local program can reach it without a token); an approved plan
	// that has not started is withdrawn on the console's approval card.
	const controls = pending ? el("div", "row", undefined, approve, deny, el("span", "label muted", `expires in ${left(p.expires)}`))
		: p.status === "approved" ? el("div", "row", undefined, el("span", "label muted", "approved, not started yet: to withdraw it, use the console's approval card"))
		: null;
	const statusTag = el("span", `tag ${pending ? "live" : p.status === "approved" || p.status === "done" ? "ok" : p.status === "denied" || p.status === "failed" || p.status === "expired" ? "bad" : ""}`, p.status);
	$("#view").replaceChildren(
		el("div", "row", undefined, el("span", "label muted", pending ? "| approval needed" : "| plan"), statusTag),
		el("h1", "display", visible(verbWords(p.verb))),
		el("p", "lede", shown(p.summary)),
		digestBlock(p.digest),
		rowsOf(p),
		...(controls ? [controls] : []),
		out,
		el("p", "body-sm", "The broker shows this plan from its own record and checks your Touch ID itself; the agent cannot change what you approve here."),
		Object.assign(el("a", "label", "← all waiting plans"), { href: "/approve/" }));

	const busy = (b) => { approve.disabled = b; deny.disabled = b; };
	approve.addEventListener("click", async () => {
		busy(true);
		try {
			if (!window.PublicKeyCredential) throw new Error("this browser has no WebAuthn: use Safari or Chrome on this Mac");
			const o = await api(`/ceremony/plans/${p.id}/options`, {});
			// The challenge is for the content the broker holds NOW: sign only if that is the content on this screen.
			if (!isDigest(o.digest) || o.digest !== p.digest) {
				out.replaceChildren(callout("warn", "changed", `The plan changed since this page was drawn (shown ${String(p.digest).slice(0, 8)}, now ${String(o.digest).slice(0, 8)}). Nothing was approved. Reload the page and read it again.`));
				return;
			}
			out.replaceChildren(callout("note", "touch id", `Confirm with Touch ID: content ${o.digest.slice(0, 8)}…`));
			const assertion = await assertWith(o);
			const r = await api(`/ceremony/plans/${p.id}/approve`, { assertion });
			const q = r.plan ?? {};
			out.replaceChildren(callout("ok", "approved", `The broker recorded your approval of content ${String(q.digest ?? "").slice(0, 8)} (status ${q.status}).${q.held ? ` ${q.held}.` : ""} It runs when its proposer carries it out; an approval not used within 45 minutes lapses.`));
			setTimeout(() => showPlan(p.id).catch(fail), 1500);
		} catch (e) {
			const why = e.name === "NotAllowedError" ? `Touch ID was cancelled, timed out or not allowed (${e.message}). Nothing was approved.`
				: e.name === "SecurityError" ? `The browser refused the passkey here (${e.message}). Open this page at http://localhost:8471/approve/.`
				: `Not approved: ${e.message}`;
			out.replaceChildren(callout("error", "refused", why));
		} finally { busy(false); }
	});
	deny.addEventListener("click", async () => {
		busy(true);
		try {
			const r = await api(`/ceremony/plans/${p.id}/deny`, {});
			out.replaceChildren(callout("ok", "denied", `Denied (status ${r.plan?.status}). Nothing was changed.`));
			setTimeout(() => showPlan(p.id).catch(fail), 1500);
		} catch (e) { out.replaceChildren(callout("error", "refused", `Not denied: ${e.message}`)); }
		finally { busy(false); }
	});
}

function fail(e) { $("#view").replaceChildren(el("p", "label muted", "| error"), callout("error", "error", e?.message ?? String(e))); }

initTheme();
document.addEventListener("keydown", (ev) => {
	if (ev.metaKey || ev.ctrlKey || ev.altKey || /^(INPUT|TEXTAREA)$/.test(document.activeElement?.tagName ?? "")) return;
	if (ev.key === "t") $("#theme")?.click();
	if (ev.key === "p") location.href = "/approve/passkeys";
	if (ev.key === "m") location.href = "/approve/memory";
});
const m = location.pathname.match(PLAN_ID);
(m ? showPlan(m[1]) : showList()).catch(fail);
