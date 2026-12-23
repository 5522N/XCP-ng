// explain.js: "Explain this" (roadmap 3.6, spec docs/superpowers/specs/2026-12-14-explain-this-design.md §5 and §6) in the
// console: the [?] control (or the kept verdict tag) on a Watch-feed row, and the inline panel that shows an explanation
// under its row or under the Trends chart. The chart's bands and rise markers are drawn by metrics.js; panels.js wires them
// here with openPanel().
//
// Rules this file keeps:
//   * The console sends a KEY only (feed:<12 hex>, unusual:<series>:<up|down>:<start ms>, rise:<at ms>:<trend key>); the agent
//     rebuilds the item. A feed key is computed here exactly as the agent's src/explain.ts feedKey does (first 12 hex of
//     SHA-256 over at, duty, level and text joined by newlines); the browser checks prove the two agree.
//   * Every word of an answer is the model's and may echo guest text: it reaches the page through textContent only (the h()
//     "text" attribute, text nodes), never markdown, never innerHTML.
//   * After a request the key the agent returns in its Status is the one polled, rated and asked about: a hardware watch
//     trend line's answer is kept under its rise: key (Ruling L).
//   * One panel is open at a time. Its node, its follow-up draft and its waiting state live in module state, so a repaint of
//     the Watch tab or the host tab (both rebuild with replaceChildren on timers) puts the same panel back (restorePanel).
//   * Polling: every 3 s while the answer is queued, working or late, or a follow-up waits; it stops when the panel closes or
//     is no longer in the page (restorePanel resumes it). After 3 failed polls in a row it slows to every 15 s, and a 404 (the
//     answer is gone) stops it (Task 6 M2).
//   * No inline style anywhere (the production CSP): every look comes from app.css classes.

import { h, api, hooks, fmtDate, READ_TIMEOUT_MS } from "./core.js";

// ---- keys and rows --------------------------------------------------------------------------------------------------

const enc = new TextEncoder();
/** The agent's key for a Watch-feed item: "feed:" and the first 12 hex of SHA-256 over at, duty, level and text joined by
 *  newlines (UTF-8). crypto.subtle needs a secure context: the console on localhost and the file:// mock-up both are. */
export async function feedKey(item) {
	const buf = await crypto.subtle.digest("SHA-256", enc.encode(`${item.at}\n${item.duty}\n${item.level}\n${item.text}`));
	return `feed:${[...new Uint8Array(buf)].slice(0, 6).map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}
/** Does this feed row get a control (Ruling I)? Alert rows of any duty but triage, and the hardware watch info lines. */
export function explainableRow(i) {
	if (!i || typeof i.text !== "string") return false;
	if (i.level === "alert" && i.duty !== "triage") return true;
	return i.level === "info" && i.duty === "hardware" && i.text.startsWith("hardware watch ");
}
/** A fast-rise line and its marker are one item when the marker is up to 5 min before the line or 30 s after it (final fix
 *  wave I6; the agent's explain-wire.ts RISE_BEFORE_MS / RISE_AFTER_MS): the duty's line lags the broker's marker. */
const RISE_BEFORE_MS = 5 * 60_000, RISE_AFTER_MS = 30_000;
/** The trend key a "hardware watch trend:<k>:" line names, or null. */
const trendOfLine = (text) => /^hardware watch (trend:ctrl|trend:inlet):/.exec(String(text ?? ""))?.[1] ?? null;
/** The trend key of a rise marker's label (its first word: "controller …" or "inlet …"), or null (no [?] then). */
export function trendOfLabel(label) {
	const w = String(label ?? "").split(" ")[0];
	return w === "controller" ? "trend:ctrl" : w === "inlet" ? "trend:inlet" : null;
}

/** The kept explanations (one GET of the list, keys and verdicts only), or null when the list could not be read (the rows
 *  then show [?] everywhere: a click still finds a kept answer). */
export async function keptAnswers() {
	try { const r = await api("/api/explain", { timeoutMs: READ_TIMEOUT_MS }); return Array.isArray(r?.explanations) ? r.explanations : null; } catch { return null; }
}
/** The list row answering a feed row: its own key, or for a fast-rise line the rise: key of the same trend whose marker is
 *  nearest, from 5 min before the line to 30 s after it. */
function answerOf(rows, item, key) {
	if (!Array.isArray(rows)) return null;
	const own = rows.find((r) => r.key === key);
	if (own) return own;
	const trend = trendOfLine(item.text), at = Date.parse(item.at);
	if (!trend || !Number.isFinite(at)) return null;
	// The nearest marker in the window, as the agent takes it.
	let best = null, bestD = Infinity;
	for (const r of rows) {
		const m = /^rise:(\d+):(trend:ctrl|trend:inlet)$/.exec(String(r.key));
		if (!m || m[2] !== trend) continue;
		const t = Number(m[1]);
		if (t < at - RISE_BEFORE_MS || t > at + RISE_AFTER_MS) continue;
		if (Math.abs(t - at) < bestD) { best = r; bestD = Math.abs(t - at); }
	}
	return best;
}

// ---- verdict tags ---------------------------------------------------------------------------------------------------

const VERDICTS = { nothing: ["NOTHING", "muted ex-nothing"], watch: ["WATCH", "warn ex-watch"], act: ["ACT", "bad ex-act"] };
/** The tag for a verdict word (house status colours: NOTHING muted, WATCH warning, ACT error), or null for none/unparsed. */
const verdictOf = (v) => (typeof v === "string" && Object.hasOwn(VERDICTS, v) ? VERDICTS[v] : null);

/** The control at the end of a feed row: the kept verdict as a tag (a button that opens the panel), or [?]. `row` is the
 *  row's element (the panel opens under it); `key` its feed key. */
export function rowControl(row, item, key, rows) {
	const ans = answerOf(rows, item, key);
	const v = ans && ans.status === "kept" ? verdictOf(ans.verdict) : null;
	const open = () => openPanel(row, key, { scope: typeof item.scope === "string" ? item.scope : null });
	if (v) return h("button", { type: "button", class: `tag ex-tag ${v[1]}`, text: v[0], "data-key": key, "aria-label": `explained: ${v[0].toLowerCase()}; open the explanation`, onclick: open });
	return h("button", { type: "button", class: "ex-q", text: "[?]", "data-key": key, "aria-label": "explain this", title: "Explain this", onclick: open });
}

// ---- the panel ------------------------------------------------------------------------------------------------------

const POLL_MS = 3000, POLL_SLOW_MS = 15_000, POLL_SLOW_AFTER = 3;
const pad2 = (n) => String(n).padStart(2, "0");
const hm = (iso) => { const d = new Date(iso); return Number.isFinite(d.getTime()) ? `${pad2(d.getHours())}:${pad2(d.getMinutes())}` : "—"; };
const clip = (v, n) => { const t = String(v ?? ""); return t.length > n ? `${t.slice(0, n)}…` : t; };
/** The open panel: { anchorId, key, opts, panel, status, out, ask, note, token, timer }. */
let cur = null;
let token = 0;

/** What the chart can do for a panel (panels.js sets it per draw): { highlight(h|null), from, to, markers } or null. */
let chartCtx = null;
export function setChartContext(ctx) { chartCtx = ctx; if (cur?.opts.chart) applyHighlight(); }

/** Open the explanation of `key` under `anchor` (a feed row, or the Trends chart's card). Clicking the same anchor's control
 *  again closes it. opts: { scope (a VM name, for "propose next step"), chart (true: highlight the evidence on the Trends
 *  chart), anchorMs (the item's time, to place HH:MM refs), unavailable (a fixed line instead of a request) }. */
export async function openPanel(anchor, key, opts = {}) {
	const anchorId = anchor.dataset.exId ?? key;
	anchor.dataset.exId = anchorId;
	if (cur && cur.anchorId === anchorId && cur.reqKey === key && cur.panel.isConnected) { closePanel(); return; }
	closePanel();
	const me = ++token;
	const panel = h("div", { id: "ex-panel", class: "ex-panel", "data-key": key, role: "region", "aria-label": "explanation" });
	cur = { anchorId, reqKey: key, key, opts, panel, status: null, token: me, timer: null, out: "",
		ask: h("input", { id: "ex-ask-text", class: "ex-ask-input", type: "text", maxlength: "500", placeholder: "ask a follow-up question", "aria-label": "follow-up question",
			onkeydown: (ev) => { if (ev.key === "Enter") { ev.preventDefault(); sendAsk(); } } }),
		note: h("input", { class: "ex-note", type: "text", maxlength: "200", placeholder: "note (optional)", "aria-label": "note with the rating" }) };
	// Remember which of the panel's inputs has focus: detaching the panel (a repaint) drops focus, restorePanel gives it back.
	panel.addEventListener("focusin", (ev) => { if (cur?.panel === panel) cur.focused = ev.target === cur.ask || ev.target === cur.note ? ev.target : null; });
	panel.addEventListener("focusout", (ev) => { if (cur?.panel === panel && panel.isConnected && !panel.contains(ev.relatedTarget)) cur.focused = null; });
	anchor.after(panel);
	if (opts.unavailable) { cur.out = opts.unavailable; render(); return; }
	render();
	await ask(me);
}
/** The first request (and "try again" after a refusal such as 429 "busy, N waiting"). The answer is taken only by the panel
 *  that asked (closed or replaced meanwhile: dropped). A 404 on a stretch: the broker's per-day detector (final fix wave C1)
 *  no longer produces a run with this start (it is judged the same way in every view, so no other range would help). */
async function ask(me) {
	const key = cur.reqKey;
	cur.failed = false;
	try { const st = await api("/api/explain", { method: "POST", body: JSON.stringify({ key }) }); if (cur?.token === me) { cur.out = ""; take(st); } }
	catch (e) { if (cur?.token === me) { cur.failed = true; cur.out = e?.status === 404 && key.startsWith("unusual:") ? "this stretch is no longer flagged" : clip(e?.message ?? "no answer", 160); render(); } }
}
function retry() { if (cur) { cur.out = ""; render(); ask(cur.token); } }
/** Close the open panel (and stop its polling, clear the chart's highlights). */
export function closePanel() {
	if (!cur) return;
	clearTimeout(cur.timer);
	if (cur.opts.chart) chartCtx?.highlight?.(null);
	cur.panel.remove();
	cur = null;
}
/** After a repaint: put the open panel back under its anchor (found by data-ex-id under root), with its draft and focus, and
 *  resume its polling. A Watch panel whose row is gone (rolled out of the feed) closes when the Watch tab is repainted. */
export function restorePanel(root) {
	if (!cur || cur.panel.isConnected || !root) return;
	const anchor = [...root.querySelectorAll("[data-ex-id]")].find((e) => e.dataset.exId === cur.anchorId);
	if (!anchor) { if (!cur.opts.chart && root.id === "tab-watch") closePanel(); return; }
	const focused = cur.focused;
	anchor.after(cur.panel);
	if (focused) focused.focus();
	if (cur.opts.chart) applyHighlight();
	schedule();
}
/** After the Trends chart is drawn: a chart panel stays open only while the drawing still has its mark (`keys`: the keys of
 *  the drawn bands and rises); another range without it, or a VM's chart, closes it. */
export function keepChartPanel(keys) {
	if (cur?.opts.chart && !keys.has(cur.reqKey) && !keys.has(cur.key)) closePanel();
}

/** A Status from the agent: keep it (and the key it is stored under), draw, poll on. */
function take(st) {
	if (!cur || !st || typeof st !== "object") return;
	if (typeof st.key === "string" && st.key) { cur.key = st.key; cur.panel.dataset.key = st.key; }
	cur.status = st;
	render();
	schedule();
}
const waiting = (st) => !!st && (st.status === "queued" || st.status === "working" || st.status === "late");
function schedule() {
	if (!cur) return;
	clearTimeout(cur.timer);
	const asks = cur.status?.explanation?.asks ?? [];
	if (!waiting(cur.status) && !asks.some((a) => a?.pending)) return;
	const me = cur.token;
	cur.timer = setTimeout(async () => {
		if (!cur || cur.token !== me) return;
		if (!cur.panel.isConnected) return; // restorePanel resumes it
		try { const st = await api(`/api/explain/${encodeURIComponent(cur.key)}`); if (cur?.token === me) { cur.pollErrors = 0; take(st); } }
		catch (e) {
			if (cur?.token !== me) return;
			cur.pollErrors = (cur.pollErrors ?? 0) + 1;
			cur.out = clip(e?.message ?? "no answer", 160); render();
			// M2: a 404 means the answer is gone: stop. Any other error backs off to 15 s after 3 in a row.
			if (e?.status !== 404) schedule();
		}
	}, (cur.pollErrors ?? 0) >= POLL_SLOW_AFTER ? POLL_SLOW_MS : POLL_MS);
}
/** POST to one of the item's routes (rate, ask, lesson, or a new request with again); a refusal's own text is shown. */
async function post(path, body, after) {
	if (!cur) return;
	const me = cur.token;
	try { const r = await api(path, { method: "POST", body: JSON.stringify(body) }); if (cur?.token === me) after(r); }
	catch (e) { if (cur?.token === me) { cur.out = clip(e?.message ?? "no answer", 160); render(); } }
}
const itemPath = (what) => `/api/explain/${encodeURIComponent(cur.key)}/${what}`;
function sendAsk() {
	const text = cur?.ask.value.trim();
	if (!text) return;
	post(itemPath("ask"), { text }, (st) => { cur.ask.value = ""; cur.out = ""; take(st); });
}
/** Read the item's status again (after a lesson was filed, its record names the draft: the button gives way to that line). */
function refetch() {
	if (!cur) return;
	const me = cur.token;
	cur.out = "";
	api(`/api/explain/${encodeURIComponent(cur.key)}`).then((st) => { if (cur?.token === me) take(st); }, (e) => { if (cur?.token === me) { cur.out = clip(e?.message ?? "no answer", 160); render(); } });
}
function again() { cur.out = ""; post("/api/explain", { key: cur.key, again: true }, (st) => take(st)); }

// ---- evidence highlights on the chart --------------------------------------------------------------------------------

/** The local time on the chart's clock for an HH:MM ref: the candidate inside [from, to] nearest the item's time. */
function placeHm(hh, mm, ctx, near) {
	let best = null;
	const d = new Date(ctx.from); d.setHours(hh, mm, 0, 0);
	for (let t = d.getTime() - 86_400_000; t <= ctx.to + 86_400_000; t += 86_400_000) {
		const x = new Date(t); x.setHours(hh, mm, 0, 0); // a DST day is not 24 h long: set the clock time again
		const v = x.getTime();
		if (v >= ctx.from && v <= ctx.to && (best === null || Math.abs(v - near) < Math.abs(best - near))) best = v;
	}
	return best;
}
/** The chart highlight for a list of refs: series bold, markers (by their minute, or a plan id in their label) and a dot per
 *  series@HH:MM reading. Refs the chart cannot show (memory, report, a series not drawn) are left out. */
function toHighlight(refs, ctx, near) {
	const out = { series: [], markers: [], points: [] };
	for (const ref of refs) {
		let m = /^([a-z0-9.]+)@([0-2]\d):([0-5]\d)$/.exec(String(ref ?? ""));
		if (m) {
			const at = placeHm(Number(m[2]), Number(m[3]), ctx, near);
			if (m[1] === "marker") { if (at !== null) out.markers.push(at); continue; }
			out.series.push(m[1]);
			if (at !== null) out.points.push({ series: m[1], at });
			continue;
		}
		m = /^plan (p-[a-z0-9-]{4,40})$/.exec(String(ref ?? ""));
		if (m) for (const mk of ctx.markers ?? []) if (typeof mk?.label === "string" && mk.label.includes(m[1]) && Number.isFinite(mk.at)) out.markers.push(mk.at);
	}
	return out;
}
/** Highlight the whole answer's resolving evidence on the chart, or (hover) the refs given. */
function applyHighlight(refs) {
	if (!cur?.opts.chart || !chartCtx?.highlight) return;
	const e = cur.status?.explanation;
	const all = (e?.evidence ?? []).filter((x) => x && x.ok && x.ref).map((x) => x.ref);
	const near = Number.isFinite(cur.opts.anchorMs) ? cur.opts.anchorMs : chartCtx.to;
	chartCtx.highlight(e ? toHighlight(refs ?? all, chartCtx, near) : null);
}

// ---- drawing --------------------------------------------------------------------------------------------------------

const section = (label, ...kids) => h("div", { class: "ex-sec" }, h("div", { class: "label ex-label", text: label }), ...kids);
function stateLine(st) {
	if (!st) return "asking…";
	if (st.status === "queued") return `queued (${Number.isInteger(st.position) ? st.position : "?"} ahead)`;
	const mins = st.started ? Math.max(0, Math.floor((Date.now() - Date.parse(st.started)) / 60_000)) : 0;
	if (st.status === "working") return `working (${mins} min)`;
	if (st.status === "late") return `late: still working after ${mins} min`;
	if (st.status === "failed") return `failed: ${clip(st.reason ?? "explain again", 160)}`;
	return null;
}
function render() {
	if (!cur) return;
	const st = cur.status, e = st?.explanation ?? null;
	const kids = [];
	const v = e ? verdictOf(e.verdict) : null;
	kids.push(h("div", { class: "ex-head" },
		h("span", { class: "label", text: "| explain" }),
		e ? (v ? h("span", { class: `tag ex-verdict ${v[1]}`, text: v[0] }) : h("span", { class: "tag muted ex-verdict", text: "UNPARSED" })) : null,
		h("span", { class: "ex-key mono", text: clip(cur.key, 60) }),
		h("button", { type: "button", id: "ex-close", class: "btn ghost ex-close", text: "close", onclick: closePanel })));
	// No state line once the request itself was refused (cur.failed): the refusal's text and "try again" stand instead.
	const line = cur.opts.unavailable || cur.failed ? null : stateLine(st);
	if (line) kids.push(h("div", { class: `ex-state${st?.status === "failed" ? " err" : ""}`, role: "status", text: line }));
	if (cur.failed && !st) kids.push(h("div", { class: "row tight" }, h("button", { type: "button", id: "ex-retry", class: "btn", text: "try again", onclick: retry })));
	if (st?.status === "failed") kids.push(h("div", { class: "row tight" }, h("button", { type: "button", id: "ex-again", class: "btn", text: "explain again", onclick: again })));
	if (e) {
		if (e.pre && e.pre_at) kids.push(h("div", { class: "hint ex-pre", text: `explained before you asked, ${hm(e.pre_at)}` }));
		if (typeof e.stale === "string" && e.stale) {
			// "the stretch has grown since: explain again" is said as the agent words it; other reasons under "may be out of date".
			const t = e.stale.startsWith("the stretch has grown since") ? e.stale : `may be out of date: ${e.stale}`;
			kids.push(h("div", { class: "ex-stale" }, h("span", { class: "ex-stale-text", text: clip(t, 240) }), " ",
				st.status === "kept" ? h("button", { type: "button", id: "ex-again", class: "btn", text: "explain again", onclick: again }) : null));
		}
		if (e.verdict === null || e.verdict === undefined) kids.push(section("raw answer (no verdict found)", h("div", { class: "ex-raw", text: String(e.raw ?? "") })));
		kids.push(section("cause", h("div", { class: "ex-cause-text", text: String(e.cause ?? "") })));
		// Evidence: one line per claim with its ref; a ref the context never gave (ok false) is struck through.
		const evs = Array.isArray(e.evidence) ? e.evidence : [];
		const list = h("ul", { class: "ex-evidence" }, evs.map((x) => {
			const ref = x?.ref ? h("span", { class: "ex-ref mono", text: String(x.ref) }) : null;
			const li = h("li", { class: `ex-ev${x?.ok === false ? " ex-struck" : ""}` }, h("span", { class: "ex-claim", text: String(x?.text ?? "") }), ref ? " " : null, ref);
			if (ref && x.ok) {
				li.addEventListener("mouseenter", () => { ref.classList.add("is-hl"); li.classList.add("is-hl"); applyHighlight([x.ref]); });
				li.addEventListener("mouseleave", () => { ref.classList.remove("is-hl"); li.classList.remove("is-hl"); applyHighlight(); });
			}
			return li;
		}));
		const struck = Number(/^memory_struck:(\d+)$/.exec((e.flags ?? []).find((f) => /^memory_struck:/.test(f)) ?? "")?.[1] ?? 0);
		kids.push(section("evidence", evs.length ? list : h("div", { class: "hint", text: "no evidence given" }),
			struck ? h("div", { class: "hint ex-struck-count", text: `${struck} memory citation${struck === 1 ? "" : "s"} struck: the model was not given ${struck === 1 ? "it" : "them"}` }) : null,
			(e.flags ?? []).includes("cause_unproven") ? h("div", { class: "hint ex-unproven", text: "no cited reading proves the cause: \"probably\" was added" }) : null));
		const mem = (Array.isArray(e.memory_cited) ? e.memory_cited : []).filter((id) => /^m\d{1,9}$/.test(id));
		kids.push(section("memory", h("div", { class: "ex-memory" }, mem.length ? mem.map((id) => h("button", { type: "button", class: "btn ghost mem-cite", text: id, title: "Open this memory entry", onclick: () => hooks.openMemory(id) })) : h("span", { class: "hint", text: "none cited" }))));
		if (e.verdict === "act" && e.next) kids.push(section("next step", h("div", { class: "ex-next", text: String(e.next) }),
			h("div", { class: "row tight" }, h("button", { type: "button", id: "ex-propose", class: "btn", text: "propose next step", onclick: () => propose(e) }))));
		// Last time: the earlier answers of the same kind the agent listed (Status.last).
		const last = Array.isArray(st.last) ? st.last : [];
		kids.push(section("last time", last.length ? h("ul", { class: "ex-last" }, last.map((x) => h("li", { text: `${fmtDate(x.at)} · ${verdictOf(x.verdict)?.[0] ?? "UNPARSED"} · ${clip(x.cause, 200)}${x.rating ? ` · rated ${x.rating}${x.rating_note ? `: ${clip(x.rating_note, 200)}` : ""}` : ""}` }))) : h("div", { class: "hint", text: "nothing earlier of this kind" })));
		// Follow-ups and the box for the next one.
		const asks = Array.isArray(e.asks) ? e.asks : [];
		kids.push(section("follow-up",
			asks.length ? h("ul", { class: "ex-asks" }, asks.map((a) => h("li", {}, h("div", { class: "ex-q-text", text: `Q ${hm(a.at)} · ${String(a.text ?? "")}` }),
				h("div", { class: a.pending ? "hint" : "ex-a-text", text: a.pending ? (a.late ? "late: no answer after 15 min yet" : "waiting for an answer…") : String(a.answer ?? "") })))) : null,
			h("div", { class: "row tight ex-ask-row" }, cur.ask, h("button", { type: "button", id: "ex-ask", class: "btn", text: "ask", onclick: sendAsk }))));
		// Rating (+ optional note), the lesson (alerts only) and the conversation's name.
		const rate = (rating) => post(itemPath("rate"), { rating, ...(cur.note.value.trim() ? { note: cur.note.value.trim() } : {}) }, (s) => { cur.out = ""; take(s); });
		kids.push(section("was it right?", h("div", { class: "row tight ex-rate" },
			["right", "wrong"].map((r) => h("button", { type: "button", class: "btn", "data-rating": r, "aria-pressed": e.rating === r ? "true" : "false", text: r, onclick: () => rate(r) })), cur.note)));
		if (e.kind === "feed" && e.verdict && e.snapshot?.level === "alert") {
			kids.push(e.lesson?.draft ? h("div", { class: "hint ex-lesson-done", text: `lesson drafted: ${clip(e.lesson.draft, 20)}; it waits for your Touch ID on the memory page` })
				: h("div", { class: "row tight" }, h("button", { type: "button", id: "ex-lesson", class: "btn", text: "make it a lesson", onclick: () => post(itemPath("lesson"), {}, () => refetch()) })));
		}
		// The item's own conversation (read-only tools, no change tool: owner "explain"), opened in the chat column.
		if (typeof e.conv === "string" && /^explain-[0-9a-f]{10}$/.test(e.conv)) kids.push(h("div", { class: "row tight" }, h("button", { type: "button", id: "ex-conv", class: "btn ghost ex-conv", text: `open conversation ${e.conv}`, onclick: () => hooks.openConversation(e.conv) })));
	}
	if (cur.out) kids.push(h("div", { class: "hint err ex-out", role: "status", text: cur.out }));
	const focused = document.activeElement;
	cur.panel.replaceChildren(...kids);
	if (focused && (focused === cur.ask || focused === cur.note) && cur.panel.isConnected) focused.focus();
	if (cur.opts.chart) applyHighlight();
}
/** "Propose next step" (act only): pre-fill the composer through hooks.askAbout, as incident reports do; nothing is sent,
 *  and a plan the agent proposes still waits for the owner's Touch ID. */
function propose(e) {
	const scope = cur.opts.scope || (typeof e.snapshot?.scope === "string" ? e.snapshot.scope : "");
	// Only code-made words go into the composer (the key and the conversation's name), never the model's NEXT line: it may
	// echo guest text, and once sent it would carry the owner's trust. The owner reads NEXT in the panel above.
	hooks.askAbout([scope || "the host"], `Propose the next step that the explanation ${cur.key}${typeof e.conv === "string" && /^explain-[0-9a-f]{10}$/.test(e.conv) ? ` (conversation ${e.conv})` : ""} suggests. Prepare the plan for my Touch ID; run nothing else. `);
}

// ---- the X key ------------------------------------------------------------------------------------------------------
// panels.js sets the selected band or rise (a function that opens it, or null); X opens it while the host tab shows it.
let xTarget = null;
export function setXTarget(fn) { xTarget = fn; }
document.addEventListener("keydown", (ev) => {
	if (ev.metaKey || ev.ctrlKey || ev.altKey || (ev.key !== "x" && ev.key !== "X")) return;
	if (ev.target.closest?.("input, textarea, select")) return;
	if (hooks.currentTab() !== "host" || !xTarget) return;
	if (xTarget()) ev.preventDefault();
});
