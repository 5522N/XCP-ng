// mock-shim.js: DEV ONLY. Installs a fixture transport into core.js's api() seam so the real console modules run with
// no network access, inside the single-file mock-up that build-mockup.mjs writes. Never loaded by the served console.
//
// What it fakes: every GET the console makes (/api/conversations, /api/status, /api/view/<verb>, /api/watch,
// /api/approvals), the conversation stream (an EventSource look-alike that replays MOCK_TRANSCRIPT and answers new
// messages with a canned reply), POST /api/inventory/refresh (started, then 409 while "running", then 429 for 2 min, as
// the contract says), the emergency stop/release POSTs, and the Touch ID ceremony (a fake navigator.credentials, so
// "approve with touch id" can be clicked through; nothing is real).
//
// Scripted views for screenshots: a URL hash such as #theme=light&density=default&tab=network&vm=db-01&itab=patch&focus=1
// &w=900&issue=security&group=network&sel=web-01,web-02&report=<id> sets the console's stored preferences BEFORE the modules read
// them, then opens the VM and ticks rows once the page has started. Without a hash the mock-up opens like the console.

import { setTransport, hooks, $, media } from "./core.js";
import { MOCK_RESTORE_SHOT } from "./fixtures.js";
import { mockApi, onEvent, transcriptOf, setPending, removeVm, hwVariant, fwVariant, digestDrift, metricsVariant, metricsLog, availVariant, availLog, stopLog, delegationsDelay, addRunning, setJob, digestVariant, digestLog, capacityLog, restoresVariant, shotLog, biosVariant, auditVariant, auditLog } from "./mock-api.js";
const delay = (ms, v) => new Promise((r) => setTimeout(() => r(v), ms));

const hash = new URLSearchParams(location.hash.slice(1));
const put = (k, v) => { try { localStorage.setItem(k, v); } catch {} };
if (hash.size) {
	if (hash.get("theme")) put("vmh-theme", hash.get("theme"));
	put("vmh-density", hash.get("density") ?? "compact");
	if (hash.get("tab")) put("vmh-tab", hash.get("tab"));
	put("vmh-insp-tab", JSON.stringify(hash.get("itab") ?? "overview"));
	put("vmh-focus", JSON.stringify(hash.get("focus") === "1"));
	put("vmh-panel-w", hash.get("w") ? hash.get("w") : "null");
	put("vmh-fleet", JSON.stringify({ q: hash.get("q") ?? "", issue: hash.get("issue") ?? null, power: "all", os: "all", role: "all", policy: "all", group: hash.get("group") ?? "none", sort: hash.get("sort") ?? "name", dir: 1 }));
}

/** An EventSource look-alike: replays the transcript once, then relays emit() calls. */
function mockStream(url) {
	const conv = decodeURIComponent(url.match(/\/api\/conversations\/([^/]+)\/stream/)?.[1] ?? "ops");
	const handlers = {};
	const es = { readyState: 1, onopen: null, onerror: null, addEventListener: (t, f) => { (handlers[t] ??= []).push(f); }, close() { off(); es.readyState = 2; } };
	const fwd = (t, d, c = conv) => { if (c === conv) (handlers[t] ?? []).forEach((f) => f({ data: JSON.stringify(d) })); };
	const off = onEvent(fwd);
	setTimeout(() => { es.onopen?.(); fwd("entries", transcriptOf(conv)); fwd("live", { busy: false }); }, 50);
	return es;
}
setTransport({ api: mockApi, stream: mockStream });

// Touch ID stand-in: resolves with a dummy assertion so the approve flow can be clicked through in the mock-up.
try {
	const buf = new Uint8Array([1, 2, 3]).buffer;
	Object.defineProperty(navigator, "credentials", { configurable: true, value: { get: () => delay(700, { id: "mock", response: { clientDataJSON: buf, authenticatorData: buf, signature: buf } }) } });
	if (!window.PublicKeyCredential) window.PublicKeyCredential = function () {};
} catch {}

// "Sign out" would navigate to / (nothing there in a file): swallow it in the mock-up.
document.addEventListener("click", (ev) => { if (ev.target.closest?.("#logout")) { ev.stopImmediatePropagation(); ev.preventDefault(); } }, true);
// The few direct fetch() calls of the console (client-error trace, logout) must not reach the network either.
{ const realFetch = window.fetch.bind(window); window.fetch = (u, o) => (String(u).startsWith("/api/") ? Promise.resolve(new Response("{}", { status: 200, headers: { "content-type": "application/json" } })) : realFetch(u, o)); }
// Test hook for the dev interaction test (web-dev/ui-test.mjs): change one VM's fixture so the next refresh has a real
// difference to apply (in-place update of exactly that row).
// digestDrift(on) (W0.3): approve-options then answers a digest other than the card's.
// Ruling M: a file:// page has no agent to ask for a boot screenshot: the fixture's placeholder PNG, as a data: URL (img-src allows data:).
media.restoreShot = (uuid) => { shotLog.push(uuid); return MOCK_RESTORE_SHOT; };
window.__mock = { auditVariant, auditLog, biosVariant, restoresVariant, shotLog, digestVariant, digestLog, capacityLog, setPending, removeVm, hwVariant, fwVariant, metricsVariant, metricsLog, availVariant, availLog, availVariant, availLog, stopLog, delegationsDelay, addRunning, setJob, digestDrift: (on) => { digestDrift.on = !!on; return true; } };

// A visible marker in the top bar, and the scripted view once the console has started.
setTimeout(() => {
	$("#status-tags")?.parentNode.insertBefore(Object.assign(document.createElement("span"), { className: "tag muted", textContent: "mock-up", title: "Clickable mock-up of the phase 9 console. Placeholder VMs; nothing here talks to a host." }), $("#status-tags"));
}, 0);
setTimeout(async () => {
	if (hash.get("vm")) await hooks.openInspector(hash.get("vm"));
	// Incident reports (Task 6): &report=<id> opens that report's view in the Watch tab (screenshots, the style audit).
	if (hash.get("report")) await hooks.openReport(hash.get("report"));
	for (const n of (hash.get("sel") ?? "").split(",").filter(Boolean)) document.querySelector(`tr.vrow[data-vm="${CSS.escape(n)}"] input`)?.click();
	if (hash.get("ready")) document.body.dataset.mockReady = "1";
}, 900);
