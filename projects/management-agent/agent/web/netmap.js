// netmap.js: the NETWORK tab (phase 9), which replaced the old map of 170 px VM cards.
//
// One compact row per network: name, kind (management + lan, external on a physical interface, private, sandbox),
// bridge and physical interfaces, VM count, and a chip per VM that opens the inspector. A VM on several networks has a
// chip on each of them, marked (⇄) with the others in its tooltip; the fleet table still lists it once. The host itself
// is not drawn here: the rail's host summary and the host tab already show it.

import { $, h, plural, hooks } from "./core.js";
import { fleet, loadFleet, inventoryUnread, unreadStatement } from "./model.js";
import { lackWords } from "./scene3d-look.js";

function kindOf(n) {
	if (n.pifs?.some((p) => p.management)) return "management · lan";
	if (/^agents-/.test(n.name)) return "sandbox · private";
	if (n.private) return "private";
	return n.pifs?.length ? "external" : "internal";
}

export async function renderNetwork() {
	if (!fleet.loadedAt || Date.now() - fleet.loadedAt > 30_000) await loadFleet();
	const nets = (fleet.networks ?? []).filter((n) => n.bridge !== "xenapi");
	// (R14-5 fix round 1) "needs attention" comes from the inventory alone: unread, no chip is marked, and the view and each title say why
	const un = inventoryUnread(), attn = (r) => !un && r.issues.includes("attention");
	const chip = (r, n) => {
		const others = r.networks.filter((x) => x.network_uuid !== n.uuid).map((x) => x.network);
		return h("button", { type: "button", class: `vm-chip${r.running ? "" : " off"}${attn(r) ? " attn" : ""}`, onclick: () => hooks.openInspector({ uuid: typeof r.uuid === "string" ? r.uuid : null, name: r.name }), // (Task 16: by uuid, never by name)
			title: `${r.name} · ${r.power}${r.ip ? ` · ${r.ip}` : ""}${others.length ? ` · also on ${others.join(", ")}` : ""}${un ? ` · faults ${un.words}` : `${attn(r) ? " · needs attention" : ""}${lackWords(r) ? ` · ${lackWords(r)}` : ""}`}` }, // (fw2 M5: a guest, or a part of it, that was not read says so)
		h("span", { class: `pstate ${String(r.power).toLowerCase()}`, "aria-hidden": "true" }), r.name, others.length ? h("span", { class: "mh", "aria-label": `also on ${others.length} other networks`, text: "⇄" }) : null);
	};
	const rows = nets.map((n) => {
		const members = fleet.rows.filter((r) => r.networks.some((x) => x.network_uuid === n.uuid)).sort((a, b) => a.name.localeCompare(b.name));
		const multi = members.filter((r) => r.networks.length > 1).length;
		return h("tr", {},
			h("td", { class: "net-cell" }, h("div", { class: "net-name", text: n.name }), h("div", { class: "label muted", text: kindOf(n) })),
			h("td", { class: "mono net-if" }, h("div", { text: n.bridge }), h("div", { class: "muted", text: n.pifs?.map((p) => `${p.device}${p.ip ? ` ${p.ip}` : ""}`).join(", ") || "no physical interface" })),
			h("td", { class: "n num", title: multi ? `${multi} of them are also on other networks` : null, text: `${members.length}${multi ? ` (${multi}⇄)` : ""}` }),
			h("td", { class: "chips" }, members.length ? members.map((r) => chip(r, n)) : h("span", { class: "hint", text: "no VMs" })));
	});
	const unplugged = fleet.rows.filter((r) => !r.networks.length);
	if (unplugged.length) rows.push(h("tr", {}, h("td", { class: "net-cell" }, h("div", { class: "net-name", text: "no network" })), h("td", {}), h("td", { class: "n num", text: String(unplugged.length) }), h("td", { class: "chips" }, unplugged.map((r) => chip(r, { uuid: null })))));
	const body = $("#tab-network"), top = body.scrollTop;
	// (filter(Boolean): replaceChildren would print a null as the text "null")
	body.replaceChildren(...[
		h("div", { class: "section-label", text: `networks · ${nets.length}` }),
		// (R16: the last known urgent guests as text; hooks, because the mock-up bundles this module before scene3d.js)
		un ? h("div", { class: "row tight" }, h("span", { class: "s3-unread", id: "net-unread", title: un.why }, h("span", { class: "g", "aria-hidden": "true", text: "△" }), h("span", { class: "w", text: unreadStatement(un) })), h("span", { class: "hint", id: "net-last", text: (hooks.lastKnown?.()?.words ?? "").replace("urgent, not current", "urgent · not current") })) : null,
		h("table", { class: "table net-table" }, h("thead", {}, h("tr", {}, h("th", { text: "network" }), h("th", { text: "bridge · interface" }), h("th", { class: "n", text: "vms" }), h("th", { text: "vms (click to inspect) · ⇄ on several networks" }))), h("tbody", {}, rows)),
		nets.some((n) => /^agents-/.test(n.name)) ? null : h("div", { class: "hint", text: "No sandbox network exists at the moment. An owner's private network (agents-<owner>, behind the sandbox gateway with its egress allow-list) is created with that owner's first sandbox." }),
		h("div", { class: "updated", text: `${plural(fleet.rows.length, "vm")} on ${plural(nets.length, "network")} · from xen orchestra via the broker · ${new Date(fleet.loadedAt).toLocaleTimeString("en-GB")}` })].filter(Boolean));
	body.scrollTop = top;
}
