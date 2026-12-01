// app.js: the vmh000 agent console (PLAN.md phases 4-5). No framework, no dependencies.
//
// Data sources (all same-origin; the session cookie authenticates; writes carry X-Requested-With):
//   /api/conversations                         names → ids (the rail)
//   /api/conversations/<name>/stream?after=ID  Server-Sent Events: "entries" (new transcript entries)
//                                              and "live" (busy, partial answer, running tools)
//   POST /api/conversations/<name>/messages    send a message (wait_s 0: the stream shows the answer)
//   /api/view/<verb>                           broker read verbs for the panels (map, host, backups, log)
//   /api/approvals, POST …/<plan>/approve-options | approve | deny   (phase 5) plans waiting for the
//                                              owner; approving runs a WebAuthn ceremony (Touch ID) that the
//                                              broker verifies; the summary shown is the broker's own text
// Safety: every string from the server is inserted as text (textContent) or through esc(); the small
// markdown renderer escapes first and only then adds a fixed set of tags.

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const h = (tag, attrs = {}, ...kids) => {
	const el = document.createElement(tag);
	for (const [k, v] of Object.entries(attrs)) {
		if (v === undefined || v === null || v === false) continue;
		if (k === "class") el.className = v; else if (k === "text") el.textContent = v; else if (k === "html") el.innerHTML = v;
		else if (k.startsWith("on")) el.addEventListener(k.slice(2), v); else el.setAttribute(k, v === true ? "" : v);
	}
	for (const kid of kids.flat()) if (kid !== null && kid !== undefined) el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
	return el;
};
const fmtDate = (iso) => (iso ? String(iso).slice(0, 16).replace("T", " ").replace(/-/g, ".") : "—"); // Intersect dates: 2026.11.30 11:42
const gib = (n) => (typeof n === "number" ? `${n.toLocaleString("en-GB", { maximumFractionDigits: 1 })} GiB` : "—");

async function api(path, opts = {}) {
	const r = await fetch(path, { credentials: "same-origin", ...opts, headers: { "x-requested-with": "vmh000-ui", ...(opts.body ? { "content-type": "application/json" } : {}), ...(opts.headers ?? {}) } });
	if (r.status === 401) { location.href = "/"; throw new Error("signed out"); }
	const j = await r.json().catch(() => ({}));
	if (!r.ok) throw new Error(j.error ?? `HTTP ${r.status}`);
	return j;
}

// ---- minimal, escaping markdown (the model answers in markdown: tables, lists, bold, code) -----------
function md(src) {
	const lines = esc(src).split("\n");
	const out = [];
	const inline = (t) => t.replace(/`([^`]+)`/g, "<code>$1</code>").replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>").replace(/(^|\W)\*([^*\s][^*]*)\*(?=\W|$)/g, "$1<em>$2</em>");
	for (let i = 0; i < lines.length; ) {
		const l = lines[i];
		if (/^```/.test(l)) { const buf = []; i++; while (i < lines.length && !/^```/.test(lines[i])) buf.push(lines[i++]); i++; out.push(`<pre class="code">${buf.join("\n")}</pre>`); continue; }
		if (/^\s*\|.*\|\s*$/.test(l) && i + 1 < lines.length && /^\s*\|?\s*:?-{2,}/.test(lines[i + 1])) {
			const cells = (row) => row.trim().replace(/^\||\|$/g, "").split("|").map((c) => inline(c.trim()));
			const head = cells(l); i += 2; const rows = [];
			while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) rows.push(cells(lines[i++]));
			out.push(`<table class="table"><thead><tr>${head.map((c) => `<th>${c}</th>`).join("")}</tr></thead><tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join("")}</tr>`).join("")}</tbody></table>`);
			continue;
		}
		if (/^\s*[-*] /.test(l)) { const items = []; while (i < lines.length && /^\s*[-*] /.test(lines[i])) items.push(inline(lines[i++].replace(/^\s*[-*] /, ""))); out.push(`<ul>${items.map((x) => `<li>${x}</li>`).join("")}</ul>`); continue; }
		if (/^\s*\d+[.)] /.test(l)) { const items = []; while (i < lines.length && /^\s*\d+[.)] /.test(lines[i])) items.push(inline(lines[i++].replace(/^\s*\d+[.)] /, ""))); out.push(`<ol>${items.map((x) => `<li>${x}</li>`).join("")}</ol>`); continue; }
		if (/^#{1,6} /.test(l)) { out.push(`<h4>${inline(l.replace(/^#+ /, ""))}</h4>`); i++; continue; }
		if (!l.trim()) { i++; continue; }
		const para = []; while (i < lines.length && lines[i].trim() && !/^(```|\s*[-*] |\s*\d+[.)] |#{1,6} |\s*\|)/.test(lines[i])) para.push(inline(lines[i++]));
		if (para.length) out.push(`<p>${para.join("<br>")}</p>`); else { out.push(`<p>${inline(l)}</p>`); i++; }
	}
	return out.join("");
}

// ---- conversations and the live stream -----------------------------------------------------------
// newConvPoll: the interval that waits for a new conversation to exist (see the #new-conv handler); at most one runs.
// retryMs: the delay before the stream is reopened after the server closed it (see connect()).
const state = { conv: localStorage.getItem("vmh-conv") ?? "ops", seen: new Set(), stream: null, lastId: 0, newConvPoll: 0, retryMs: 3000 };

async function loadConversations() {
	const map = await api("/api/conversations");
	const list = $("#conv-list");
	list.replaceChildren(...Object.entries(map).sort(([a], [b]) => (a === "ops" ? -1 : b === "ops" ? 1 : a.localeCompare(b))).map(([name, id]) =>
		h("button", { class: name === state.conv ? "active" : "", onclick: () => openConversation(name), "aria-current": name === state.conv ? "true" : null }, h("span", { text: name }), h("span", { class: "n", text: `#${id}` }))));
	// Object.hasOwn, not "in": "constructor" fits the name pattern and is inherited by every object (E079).
	if (!Object.hasOwn(map, state.conv)) state.conv = "ops";
}

function renderEntry(e) {
	if (state.seen.has(e.id)) return;
	state.seen.add(e.id);
	state.lastId = Math.max(state.lastId, e.id);
	const t = $("#transcript");
	if (e.role === "user") t.append(h("div", { class: "msg user" }, h("span", { class: "label", text: `you · #${e.id}` }), h("div", { class: "body", text: e.text ?? "" })));
	else if (e.role === "assistant") {
		const box = h("div", { class: "msg agent" }, h("span", { class: "label", text: `agent · #${e.id}` }));
		if (e.text) box.append(h("div", { class: "body", html: md(e.text) }));
		if (e.tool_calls?.length) box.append(h("div", { class: "calls" }, e.tool_calls.map((c) => h("div", {}, "→ ", h("span", { class: "name", text: c.name }), ` ${JSON.stringify(c.arguments ?? {})}`))));
		t.append(box);
	} else if (e.role === "toolResult") {
		let pretty = e.text ?? "";
		try { pretty = JSON.stringify(JSON.parse(pretty), null, 2); } catch {}
		t.append(h("details", { class: `result${e.is_error ? " err" : ""}` }, h("summary", { text: `${e.tool}${e.is_error ? " · error" : ""} · ${(pretty.length / 1024).toFixed(1)} KB` }), h("pre", { class: "code", text: pretty })));
	} else return; // bookkeeping entries (system sections, compaction markers) are not shown
	t.scrollTop = t.scrollHeight;
}

function renderLive(live) {
	const box = $("#live"), tag = $("#run-state");
	tag.className = live.busy ? "tag live" : live.failure ? "tag" : "tag muted";
	tag.textContent = live.busy ? "working" : live.failure ? `stopped: ${live.failure}` : "idle";
	if (!live.busy) { box.hidden = true; box.replaceChildren(); return; }
	box.hidden = false;
	const running = (live.tools ?? []).filter((x) => x.name);
	// (replaceChildren(null) would insert the text "null": build the list without empty slots)
	const kids = [];
	if (live.compacting) kids.push(h("div", { class: "tools", text: `↻ compacting the conversation (${live.compacting})` }));
	if (live.retry) kids.push(h("div", { class: "tools", text: `↻ model request failed, retrying: ${live.retry}` }));
	// A parked change tool ("sleeping") is either waiting for the owner (a pending plan is shown above) or polling its job.
	const what = (x) => x.status === "sleeping" ? (approvals.pending.length ? "waiting for your approval (above)" : "waiting (job running or approval settling)") : x.status;
	if (running.some((x) => x.status === "sleeping")) renderApprovals();
	if (running.length) kids.push(h("div", { class: "tools", text: running.map((x) => `↻ ${x.name}${x.status ? ` · ${what(x)}` : ""}`).join("   ") }));
	kids.push(h("div", { class: "partial" }, live.partial ?? "", h("span", { class: "cursor" })));
	box.replaceChildren(...kids);
}

function openConversation(name) {
	clearInterval(state.newConvPoll); // opening any conversation ends the wait for a new one (E021)
	state.conv = name; localStorage.setItem("vmh-conv", name);
	state.seen.clear(); state.lastId = 0; state.retryMs = 3000;
	$("#transcript").replaceChildren(); $("#conv-title").textContent = name;
	state.stream?.close();
	connect();
	loadConversations().catch(() => {});
}
function connect() {
	const name = state.conv;
	const es = new EventSource(`/api/conversations/${encodeURIComponent(name)}/stream?after=${state.lastId}`);
	state.stream = es;
	es.addEventListener("entries", (ev) => { if (state.conv === name) JSON.parse(ev.data).forEach(renderEntry); });
	es.addEventListener("live", (ev) => { if (state.conv === name) renderLive(JSON.parse(ev.data)); });
	es.addEventListener("gap", (ev) => { if (state.conv === name && !$("#transcript .gap")) $("#transcript").prepend(h("div", { class: "hint gap", text: `Earlier entries (before #${JSON.parse(ev.data).before}) are not shown: this conversation is long. Ask the agent, or use cli.ts entries, to read them.` })); });
	es.onopen = () => { state.retryMs = 3000; };
	// EventSource reconnects with its original URL; reopen it ourselves so "after" is current (no duplicates either way: entries are de-duplicated by id).
	// CLOSED means the server refused the stream (401 once the session ended or after a logout in another tab, 404
	// for an unknown conversation), so it is not reopened blindly every 3 s (E080): ask /api/status once, which sends
	// the page to the login page on a 401, and back off (3 s doubling to 60 s; reset when a stream opens). The timer
	// reconnects only if this stream is still the current one: a conversation opened in the meantime has its own.
	es.onerror = () => {
		if (es.readyState !== EventSource.CLOSED || state.stream !== es) return;
		api("/api/status").catch(() => {});
		const wait = state.retryMs; state.retryMs = Math.min(wait * 2, 60_000);
		setTimeout(() => { if (state.stream === es) connect(); }, wait);
	};
}

async function send(text) {
	const btn = $("#send"); btn.disabled = true;
	try { await api(`/api/conversations/${encodeURIComponent(state.conv)}/messages`, { method: "POST", body: JSON.stringify({ text, wait_s: 0, request_id: crypto.randomUUID() }) }); }
	catch (e) { $("#transcript").append(h("div", { class: "callout error" }, h("span", { class: "label", text: "error" }), h("div", { text: `Not sent: ${e.message}` }))); }
	finally { btn.disabled = false; }
}

// ---- panels ----------------------------------------------------------------------------------------
const view = (v, q = "") => api(`/api/view/${v}${q}`);
const panelCache = {};

async function renderStatusTags() {
	const tags = $("#status-tags");
	const out = [];
	try { const s = await api("/api/status"); out.push(h("span", { class: "tag", title: s.llm, text: `llm · ${String(s.model).split(":")[0]}` })); } catch { out.push(h("span", { class: "tag bad", text: "agent · unreachable" })); }
	try { const hl = await view("health"); const checks = hl.checks.filter((c) => c.result !== "INFO"); const pass = checks.filter((c) => c.result === "PASS").length;
		out.push(h("span", { class: pass === checks.length ? "tag" : "tag bad", title: `checked ${fmtDate(hl.checked_at)}`, text: `health · ${pass}/${checks.length}` })); panelCache.health = hl;
	} catch { out.push(h("span", { class: "tag bad", title: "the broker or Xen Orchestra did not answer", text: "broker · unreachable" })); }
	try { const l = await view("lock"); out.push(h("span", { class: l.held ? "tag live" : "tag muted", text: l.held ? `lock · ${l.patch_run ? "patch run" : l.info?.holder ?? "held"}` : "lock · free" })); } catch {}
	tags.replaceChildren(...out);
	renderApprovals();
	if (tab !== "watch") renderWatch().catch(() => {}); // keeps the "watch · N" tag current
}

function kv(k, v) { return h("div", { class: "kv" }, h("span", { text: k }), h("span", { class: "num", text: v })); }
function bar(pct, hot = 85) { const b = h("div", { class: `prog${pct >= hot ? " hot" : ""}` }, h("i")); b.firstChild.style.width = `${Math.min(100, Math.max(0, pct))}%`; return b; }

async function renderHostMini() {
	const [host, srs] = await Promise.all([view("host"), view("srs")]);
	panelCache.host = host; panelCache.srs = srs;
	const sr = srs.find((s) => s.name === "Local storage") ?? srs[0];
	const memPct = (host.memory_gib.used / host.memory_gib.total) * 100;
	const up = Math.floor((Date.now() - Date.parse(host.up_since)) / 86400_000);
	$("#host-mini").replaceChildren(
		kv("host", host.name), kv("product", host.product), kv("cpu", `${host.cpu.threads} threads`),
		kv("memory", `${host.memory_gib.used} / ${host.memory_gib.total} GiB`), bar(memPct),
		kv("disk", `${sr.physical_used_gib} / ${sr.size_gib} GiB`), bar(sr.physical_used_pct),
		kv("up", up === 0 ? "< 1 day" : `${up} day${up === 1 ? "" : "s"}`));
}

async function renderMap() {
	const [vms, nets, host] = await Promise.all([view("vms"), view("networks"), panelCache.host ? Promise.resolve(panelCache.host) : view("host")]);
	const body = $("#tab-map");
	const mgmt = nets.find((n) => n.pifs.some((p) => p.management));
	const groups = nets.filter((n) => n.bridge !== "xenapi").map((n) => ({ net: n, vms: vms.filter((v) => v.networks.some((x) => x.network_uuid === n.uuid)) }))
		.filter((g) => g.vms.length || g.net.private || g.net === mgmt);
	const unplugged = vms.filter((v) => !v.networks.length);
	const vmNode = (v) => h("button", { class: `dg-node vm-node${v.power_state === "Running" ? "" : " halted dashed"}`, onclick: () => openVm(v.name), "aria-label": `VM ${v.name}` },
		h("span", { class: "dg-kind" }, h("span", { class: `pstate ${String(v.power_state).toLowerCase()}`, text: v.power_state })),
		h("span", { class: "dg-name", text: v.name }),
		h("span", { class: "dg-sub", text: [v.ip ?? "no ip", v.distro ?? v.os ?? "?", `${v.vcpus ?? "?"} vcpu`, gib(v.memory_gib)].join(" · ") }),
		v.tags.length ? h("span", { class: "tags" }, v.tags.map((t) => h("span", { class: "tag muted", text: t }))) : null);
	body.replaceChildren(
		h("div", { class: "section-label", text: "fig. 1 · vmh000 and its vms" }),
		h("div", { class: "map" },
			h("div", { class: "dg-node accent host-node" }, h("span", { class: "dg-kind", text: "host · xcp-ng" }), h("span", { class: "dg-name", text: host.name }),
				h("span", { class: "dg-sub", text: `${host.product} · ${mgmt?.pifs.find((p) => p.management)?.ip ?? "?"} · ${host.cpu.threads} threads · ${gib(host.memory_gib.total)}` })),
			...groups.map((g) => h("div", { class: "dg-group" },
				h("span", { class: "dg-title", text: `${g.net.name}${g.net === mgmt ? " · management + lan" : g.net.private ? " · private" : ""}` }),
				h("div", { class: "net-meta", text: `bridge ${g.net.bridge} · ${g.net.pifs.map((p) => `${p.device}${p.ip ? ` ${p.ip}` : ""}`).join(", ") || "no physical interface"} · ${g.vms.length} vm${g.vms.length === 1 ? "" : "s"}` }),
				g.vms.length ? h("div", { class: "vm-grid" }, g.vms.map(vmNode)) : h("div", { class: "empty-net", text: "No VMs on this network." }))),
			nets.some((n) => n.private) ? null : h("div", { class: "dg-group" }, h("span", { class: "dg-title", text: "agents-<owner> · private · none yet" }),
				h("div", { class: "empty-net", text: "No sandbox network exists at the moment. An owner's private network (agents-<owner>, behind the agent-gw gateway with its egress allow-list) is created with that owner's first sandbox." })),
			unplugged.length ? h("div", { class: "dg-group" }, h("span", { class: "dg-title", text: "no network" }), h("div", { class: "vm-grid" }, unplugged.map(vmNode))) : null),
		h("div", { class: "updated", text: `updated ${new Date().toLocaleTimeString("en-GB")} · from xen orchestra via the broker` }));
}

async function openVm(name) {
	const v = await view("vm", `?name=${encodeURIComponent(name)}`);
	const meta = [["power", v.power_state], ["ip", v.ip ?? "—"], ["os", `${v.os ?? "—"}${v.os_source === "tag" ? " (from tag)" : ""}`], ["vcpus", v.vcpus], ["memory", gib(v.memory_gib)],
		["networks", v.networks.map((n) => n.network).join(", ") || "—"], ["tags", v.tags.join(", ") || "—"], ["uuid", v.uuid]];
	$("#vm-dialog-body").replaceChildren(
		h("div", { class: "label muted", text: "| vm" }), h("div", { class: "title-lg", id: "vm-dialog-title", text: v.name }),
		h("dl", {}, meta.map(([k, val]) => h("div", { class: "meta-row" }, h("dt", { text: k }), h("dd", { text: String(val) })))),
		h("div", { class: "section-label", text: `snapshots · ${v.snapshots.length}` }),
		v.snapshots.length ? h("table", { class: "table" }, h("thead", {}, h("tr", {}, h("th", { text: "name" }), h("th", { text: "taken" }))),
			h("tbody", {}, v.snapshots.map((s) => h("tr", {}, h("td", { text: s.name }), h("td", { class: "mono", text: fmtDate(s.taken) }))))) : h("div", { class: "hint", text: "none" }),
		h("div", { class: "hint", text: "To change this VM, ask the agent (start, shut down, reboot, snapshot, patch). Each change waits for your Touch ID approval here." }),
		stopPanel(v));
	$("#vm-dialog").hidden = false; $("#vm-dialog-close").focus();
}

// ---- emergency STOP / RELEASE (phase 8c) -----------------------------------------------------------------
// STOP pauses the VM (frozen, memory kept). A sandbox stops at once; any other VM waits for Touch ID in the approvals
// list. RELEASE always waits for Touch ID. The xo VM can be stopped only with Touch ID (the console itself depends on it).
function stopPanel(v) {
	const contained = v.tags.includes("contained");
	const reason = h("input", { type: "text", class: "input", placeholder: contained ? "why it is safe again" : "what is it doing? (required)", "aria-label": "reason" });
	const out = h("div", { class: "outcome" });
	const act = async (what) => {
		if (what === "contain" && reason.value.trim().length < 5) { out.className = "outcome error"; out.textContent = "Say what the VM is doing (5 characters or more)."; return; }
		out.className = "outcome"; out.textContent = "…";
		try {
			const r = await api(`/api/vms/${encodeURIComponent(v.name)}/${what}`, { method: "POST", body: JSON.stringify({ reason: reason.value.trim() }) });
			out.textContent = r.plan.status === "pending" ? "Waiting for your Touch ID: approve it under approvals." : `${what === "contain" ? "Stopping" : "Releasing"}: plan ${r.plan.id} ${r.plan.status}.`;
			setTimeout(renderApprovals, 800);
		} catch (e) { out.className = "outcome error"; out.textContent = `Not done: ${e.message}`; }
	};
	return h("div", { class: "stop-panel" },
		h("div", { class: "section-label", text: contained ? "contained (emergency stop)" : "emergency stop" }),
		reason,
		contained ? h("button", { class: "btn", text: "release (touch id)", onclick: () => act("release") })
			: v.power_state === "Running" ? h("button", { class: "btn danger", text: "stop now (pause)", onclick: () => act("contain") }) : h("div", { class: "hint", text: "not running" }),
		out);
}

// ---- approvals (phase 5) ---------------------------------------------------------------------------
// The broker issues the challenge (bound to this plan), verifies the signature and records the decision;
// this page only runs navigator.credentials and relays. Deny needs no passkey.
const approvals = { pending: [], busy: new Set() };
const b64uToBuf = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)), (c) => c.charCodeAt(0)).buffer;
const bufToB64u = (b) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const left = (iso) => {
	const s = Math.max(0, Math.round((Date.parse(iso) - Date.now()) / 1000));
	return s >= 3600 ? `${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} min` : s >= 60 ? `${Math.floor(s / 60)} min ${s % 60} s` : `${s} s`;
};
// Plain labels for the action row of a plan card; the sandbox verbs reach the owner when over quota or contained, and
// sandbox_destroy always (E081). Destructive and emergency verbs are written in capitals.
const VERB_LABEL = { vm_contain: "EMERGENCY STOP", vm_release: "release vm", vm_start: "start vm", vm_clean_shutdown: "shut down vm", vm_clean_reboot: "reboot vm", snapshot_create: "snapshot", patch_vm: "patch vm", vm_build: "build vm",
	sandbox_create: "create sandbox", sandbox_reset: "reset sandbox", sandbox_destroy: "DESTROY sandbox" };

async function decide(p, kind, card) {
	const out = $(".outcome", card);
	approvals.busy.add(p.id);
	$$("button", card).forEach((b) => { b.disabled = true; });
	try {
		if (kind === "approve") {
			if (!window.PublicKeyCredential) throw new Error("this browser has no WebAuthn; use Chrome or Safari on this Mac at http://localhost:8470");
			const o = await api(`/api/approvals/${p.id}/approve-options`, { method: "POST", body: "{}" });
			out.className = "outcome"; out.textContent = "Touch ID…";
			const pk = o.publicKey;
			const cred = await navigator.credentials.get({ publicKey: { ...pk, challenge: b64uToBuf(pk.challenge), allowCredentials: pk.allowCredentials.map((c) => ({ ...c, id: b64uToBuf(c.id) })) } });
			const assertion = { id: cred.id, clientDataJSON: bufToB64u(cred.response.clientDataJSON), authenticatorData: bufToB64u(cred.response.authenticatorData), signature: bufToB64u(cred.response.signature) };
			const r = await api(`/api/approvals/${p.id}/approve`, { method: "POST", body: JSON.stringify({ assertion }) });
			const woke = String(r.wake ?? "").includes("delivered");
			out.textContent = woke ? `Approved (${r.plan.status}). The agent runs it now and reports in the conversation.`
				: `Approved (${r.plan.status}), but the agent did not wake (${r.wake}). It runs only if the agent picks it up within 45 min; otherwise the approval lapses. You can withdraw it under "recent decisions".`;
		} else {
			const r = await api(`/api/approvals/${p.id}/deny`, { method: "POST", body: JSON.stringify({ reason: "denied in the console" }) });
			out.textContent = `Denied (${r.plan.status}). Nothing was changed.`;
		}
		setTimeout(renderApprovals, 1500);
	} catch (e) {
		// Leave a trace in the agent's log (name and message only), so a failure can be diagnosed afterwards.
		fetch("/api/ui/client-error", { method: "POST", headers: { "x-requested-with": "vmh000-ui", "content-type": "application/json" }, body: JSON.stringify({ what: `${kind} ${p.id}`, name: e.name, message: e.message }) }).catch(() => {});
		out.className = "outcome error";
		out.textContent = location.hostname !== "localhost" ? `Passkeys only work at http://localhost:8470 (this page is ${location.host}). Open the console there and approve again.`
			: e.name === "NotAllowedError" ? `Touch ID was cancelled, timed out or not allowed (${e.message}): nothing was approved. Try again, or deny.` : `Not done: ${e.name}: ${e.message}`;
		$$("button", card).forEach((b) => { b.disabled = false; });
	} finally { approvals.busy.delete(p.id); }
}

function planCard(p) {
	// Nested values (sandbox_create's quota_after object, over_quota array) are shown as JSON: String() would print
	// "[object Object]" and hide the quota figures (E082). Plain values and null print as before.
	const rows = [["action", VERB_LABEL[p.verb] ?? p.verb], ...Object.entries(p.resolved ?? {}).map(([k, v]) => [k, v !== null && typeof v === "object" ? JSON.stringify(v) : String(v)]),
		["requested", fmtDate(p.created)], ["plan", p.id]];
	const card = h("article", { class: "plan", "data-plan": p.id },
		h("span", { class: "label", text: "| approval needed" }),
		h("div", { class: "summary", text: p.summary }),
		h("dl", {}, rows.map(([k, v]) => h("div", { class: "meta-row" }, h("dt", { text: k }), h("dd", { text: v })))),
		h("div", { class: "row" },
			h("button", { class: "btn primary", onclick: () => decide(p, "approve", card) }, "approve with touch id"),
			h("button", { class: "btn", onclick: () => decide(p, "deny", card) }, "deny"),
			h("span", { class: "hint" }, "expires in ", h("span", { class: "countdown", "data-expires": p.expires, text: left(p.expires) }), String(p.key).startsWith("console-") ? " · from the console: it runs when you approve" : " · the agent's conversation waits until you decide")),
		h("div", { class: "outcome", role: "status" }));
	return card;
}

async function renderApprovals() {
	let a;
	try { a = await api("/api/approvals"); } catch { return; }
	approvals.pending = a.pending;
	const box = $("#approvals");
	// Keep cards that are mid-ceremony; rebuild the rest from the broker's list.
	const keep = new Map($$(".plan", box).filter((c) => approvals.busy.has(c.dataset.plan)).map((c) => [c.dataset.plan, c]));
	const cards = a.pending.map((p) => keep.get(p.id) ?? planCard(p));
	const statusTag = (s) => h("span", { class: `tag ${s === "done" ? "" : s === "failed" || s === "interrupted" ? "bad" : "muted"}`, text: s });
	const recent = a.recent.length ? h("details", { class: "recent-plans" }, h("summary", { text: `recent decisions · ${a.recent.length}` }),
		h("table", { class: "table" }, h("tbody", {}, a.recent.map((p) => h("tr", {}, h("td", {}, statusTag(p.status)), h("td", { text: p.summary }), h("td", { class: "mono", text: fmtDate(p.decision?.at ?? p.created) }),
			// An approved plan that has not started yet (waiting for the agent or the lock) can still be withdrawn.
			h("td", {}, p.status === "approved" ? h("button", { class: "btn ghost", onclick: async (ev) => { ev.target.disabled = true; await api(`/api/approvals/${p.id}/deny`, { method: "POST", body: JSON.stringify({ reason: "withdrawn in the console" }) }).catch(() => {}); renderApprovals(); } }, "withdraw") : null)))))) : null;
	const open = $(".recent-plans", box)?.open;
	box.replaceChildren(...cards, ...(recent ? [recent] : []));
	if (open && recent) recent.open = true;
	box.hidden = !cards.length && !recent;
	const tag = $("#approval-tag");
	if (a.pending.length) {
		const t = tag ?? h("button", { id: "approval-tag", class: "tag warn", onclick: () => $("#approvals").scrollIntoView() });
		t.textContent = `approvals · ${a.pending.length}`;
		if (!tag) $("#status-tags").prepend(t);
	} else tag?.remove();
}
setInterval(() => $$("#approvals .countdown").forEach((el) => { el.textContent = left(el.dataset.expires); }), 1000);

async function renderHost() {
	const [host, srs, health, patch] = await Promise.all([view("host"), view("srs"), panelCache.health ? Promise.resolve(panelCache.health) : view("health"), view("patch-status")]);
	const sr = srs.find((s) => s.name === "Local storage") ?? srs[0];
	const stat = (label, value, delta, accent) => h("div", { class: `stat${accent ? " accent-rule" : ""}` }, h("div", { class: "label muted", text: label }), h("div", { class: "value num", text: value }), h("div", { class: "delta", text: delta }));
	const checks = health.checks;
	$("#tab-host").replaceChildren(
		h("div", { class: "section-label", text: "host" }),
		h("div", { class: "stats4" },
			stat("memory used", `${host.memory_gib.used} GiB`, `of ${host.memory_gib.total} GiB`),
			stat("disk physically used", `${sr.physical_used_pct} %`, `${sr.physical_used_gib} of ${sr.size_gib} GiB · ${sr.allocated_gib} GiB allocated`),
			stat("health checks", `${checks.filter((c) => c.result === "PASS").length}/${checks.filter((c) => c.result !== "INFO").length}`, `checked ${fmtDate(health.checked_at)}`, true),
			stat("next patch day", fmtDate(patch.next_run_day).slice(0, 10), patch.overdue ? "overdue" : `last done ${patch.last_month_done ?? "never"}`)),
		h("div", { class: "section-label", text: "health checks" }),
		h("table", { class: "table" }, h("thead", {}, h("tr", {}, h("th", { text: "result" }), h("th", { text: "check" }), h("th", { text: "detail" }))),
			h("tbody", {}, checks.map((c) => h("tr", {}, h("td", {}, h("span", { class: `status ${c.result === "PASS" ? "ok" : c.result === "FAIL" ? "fail" : "info"}`, text: c.result })), h("td", { text: c.check }), h("td", { class: "mono", text: c.detail.trim() }))))),
		h("div", { class: "section-label", text: "patching" }),
		h("dl", {}, [["schedule", patch.schedule], ["launch agent", patch.launch_agent_loaded ? "loaded" : "NOT loaded"], ["in progress", patch.patch_run_in_progress ? "yes" : "no"], ["latest log", patch.latest_log ?? "—"]]
			.map(([k, v]) => h("div", { class: "meta-row" }, h("dt", { text: k }), h("dd", { text: v })))),
		h("pre", { class: "code", text: patch.latest_log_summary.join("\n") || "no runs yet" }));
}

async function renderBackups() {
	const b = await view("backups");
	$("#tab-backups").replaceChildren(
		h("div", { class: "section-label", text: "jobs" }),
		h("dl", {}, b.jobs.map((j) => h("div", { class: "meta-row" }, h("dt", { text: j.kind }), h("dd", { text: `${j.name}${j.mode ? ` · ${j.mode}` : ""}` })))),
		h("div", { class: "section-label", text: "recent runs" }),
		h("table", { class: "table" }, h("thead", {}, h("tr", {}, h("th", { text: "result" }), h("th", { text: "job" }), h("th", { text: "started" }), h("th", { class: "n", text: "min" }))),
			h("tbody", {}, b.recent_runs.map((r) => h("tr", {}, h("td", {}, h("span", { class: `status ${r.status === "success" ? "ok" : "fail"}`, text: r.status })), h("td", { text: r.job }), h("td", { class: "mono", text: fmtDate(r.started) }), h("td", { class: "n", text: r.minutes ?? "—" }))))));
}

async function renderLog() {
	const l = await view("log", "?entries=15");
	$("#tab-log").replaceChildren(h("div", { class: "section-label", text: `operations log · ${l.file}` }),
		...l.entries.slice().reverse().map((e) => h("div", { class: "log-entry" }, h("span", { class: "label", text: e.day ? e.day.replace(/-/g, ".") : "" }), h("div", { html: md(e.text) }))));
}

// Standing duties (phase 4b): each duty's latest status, then the feed of alerts and recoveries, newest first.
async function renderWatch() {
	const w = await api("/api/watch?items=60");
	const names = Object.keys(w.status).sort();
	$("#tab-watch").replaceChildren(
		h("div", { class: "section-label", text: "standing duties" }),
		names.length ? h("table", { class: "table" }, h("thead", {}, h("tr", {}, h("th", { text: "duty" }), h("th", { text: "state" }), h("th", { text: "last" }), h("th", { text: "next" }))),
			h("tbody", {}, names.map((n) => { const s = w.status[n]; return h("tr", { title: s.summary }, h("td", { text: n }),
				h("td", {}, h("span", { class: `status ${s.ok ? "ok" : "fail"}`, text: s.ok ? "ok" : "attention" }), " ", h("span", { class: "hint", text: s.summary })),
				h("td", { class: "mono", text: fmtDate(s.last).slice(11) }), h("td", { class: "mono", text: fmtDate(s.next) })); }))) : h("div", { class: "hint", text: "no duty has run yet" }),
		h("div", { class: "section-label", text: `reports · ${w.items.length}` }),
		w.items.length ? h("div", { class: "stack" }, w.items.map((i) => h("div", { class: "log-entry" },
			h("span", { class: "label", text: `${fmtDate(i.at)} · ${i.duty}` }), h("div", {}, h("span", { class: `tag ${i.level === "alert" ? "bad" : "muted"}`, text: i.level }), " ", h("span", { text: i.text }))))) :
			h("div", { class: "hint", text: "Nothing to report yet. Alerts and recoveries appear here and as macOS notifications." }));
	const bad = names.filter((n) => !w.status[n].ok).length;
	const tag = $("#watch-tag");
	if (bad) { const t = tag ?? h("button", { id: "watch-tag", class: "tag bad", onclick: () => showTab("watch") }); t.textContent = `watch · ${bad}`; if (!tag) $("#status-tags").prepend(t); }
	else tag?.remove();
}

const RENDER = { map: renderMap, host: renderHost, backups: renderBackups, log: renderLog, watch: renderWatch };
// A stored name that is not a tab (an old version's tab, or an inherited name such as "constructor") would leave
// $("#tab-…") null and break the panel on every load until the storage entry is removed: fall back to the map (E083).
const storedTab = localStorage.getItem("vmh-tab");
let tab = storedTab !== null && Object.hasOwn(RENDER, storedTab) ? storedTab : "map";
function showTab(name) {
	tab = name; localStorage.setItem("vmh-tab", name);
	$$(".tabs .nav-item").forEach((b) => b.classList.toggle("active", b.dataset.tab === name));
	$$(".tab-body").forEach((s) => { s.hidden = s.id !== `tab-${name}`; });
	refreshTab();
}
async function refreshTab() {
	const body = $(`#tab-${tab}`);
	if (!body.childElementCount) body.replaceChildren(h("span", { class: "hint", text: "loading…" }));
	try { await RENDER[tab](); } catch (e) { body.replaceChildren(h("div", { class: "callout error" }, h("span", { class: "label", text: "error" }), h("div", { text: e.message }))); }
}

// ---- wiring ------------------------------------------------------------------------------------------
$("#composer").addEventListener("submit", (ev) => { ev.preventDefault(); const t = $("#prompt").value.trim(); if (t) { $("#prompt").value = ""; send(t); } });
$("#prompt").addEventListener("keydown", (ev) => { if (ev.key === "Enter" && !ev.shiftKey) { ev.preventDefault(); $("#composer").requestSubmit(); } });
$("#new-conv").addEventListener("submit", async (ev) => {
	ev.preventDefault();
	const name = $("#new-conv-name").value.trim().toLowerCase();
	if (!/^[a-z0-9][a-z0-9-]{0,40}$/.test(name)) { $("#new-conv-name").setCustomValidity("lower-case letters, digits and dashes"); $("#new-conv-name").reportValidity(); return; }
	$("#new-conv-name").value = "";
	// A conversation is created by its first message; open it empty and let the first send create it.
	state.conv = name; localStorage.setItem("vmh-conv", name); state.seen.clear(); state.lastId = 0; state.stream?.close();
	// Forget the closed stream and its back-off: a reconnect timer still pending for it checks state.stream, and must
	// not open a stream for this name before the first message has created it (review finding 1, E080).
	state.stream = null; state.retryMs = 3000;
	$("#transcript").replaceChildren(h("div", { class: "hint", text: `New conversation "${name}": it is created when you send the first message.` }));
	$("#conv-title").textContent = name; $("#prompt").focus();
	// Poll until the first message has created the conversation, then attach its stream. Only one poller runs, and it
	// stops as soon as the owner is no longer on this new conversation (another new name, or any conversation
	// opened), so abandoned names are not polled for the life of the tab (E021). No try limit: the owner may take
	// a while to write the first message, and this poller is what attaches the stream when they send it.
	clearInterval(state.newConvPoll);
	const unsub = setInterval(async () => {
		if (state.conv !== name) { clearInterval(unsub); return; }
		const map = await api("/api/conversations").catch(() => ({}));
		if (Object.hasOwn(map, name)) { clearInterval(unsub); if (state.conv === name) openConversation(name); }
	}, 1500);
	state.newConvPoll = unsub;
});
$("#new-conv-name").addEventListener("input", (ev) => ev.target.setCustomValidity(""));
$$(".tabs .nav-item").forEach((b) => b.addEventListener("click", () => showTab(b.dataset.tab)));
$$(".seg-opt").forEach((b) => b.addEventListener("click", () => { document.documentElement.dataset.density = b.dataset.density; $$(".seg-opt").forEach((o) => o.classList.toggle("active", o === b)); }));
$("#theme").addEventListener("click", () => { const r = document.documentElement; r.dataset.theme = r.dataset.theme === "dark" ? "light" : "dark"; localStorage.setItem("vmh-theme", r.dataset.theme); });
$("#logout").addEventListener("click", async () => { await fetch("/api/ui/logout", { method: "POST", headers: { "x-requested-with": "vmh000-ui" } }); location.href = "/"; });
$("#vm-dialog-close").addEventListener("click", () => { $("#vm-dialog").hidden = true; });
document.addEventListener("keydown", (ev) => {
	if (ev.key === "Escape") { $("#vm-dialog").hidden = true; return; }
	if (ev.target.closest("input, textarea") || ev.metaKey || ev.ctrlKey || ev.altKey) return;
	const k = { m: "map", h: "host", b: "backups", l: "log", w: "watch" }[ev.key.toLowerCase()];
	if (k) showTab(k);
});

document.documentElement.dataset.theme = localStorage.getItem("vmh-theme") ?? "dark";
await loadConversations().catch(() => {});
openConversation(state.conv);
showTab(tab);
renderStatusTags(); renderHostMini().catch(() => {});
// Polling pauses while the tab is hidden; health is cached for 5 minutes by the agent anyway.
setInterval(() => { if (!document.hidden) renderStatusTags(); }, 120_000);
setInterval(() => { if (!document.hidden) renderApprovals(); }, 5_000); // a local file read at the broker: cheap
setInterval(() => { if (!document.hidden) renderHostMini().catch(() => {}); }, 60_000);
setInterval(() => { if (!document.hidden && tab !== "log") refreshTab(); }, 60_000);
document.addEventListener("visibilitychange", () => { if (!document.hidden) { renderStatusTags(); refreshTab(); } });
