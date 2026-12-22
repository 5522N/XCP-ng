// fw-14-lane.spec.mjs: Atlas phase 3 final fix wave, item 14 (Codex 010-06, final review M5, Task 10 M4): a pulled lane ENDS when its
// rendered tray is gone, not only when its network record is gone. PORT-ONLY checks (tools/port-only.json), written before the fix and
// seen failing first.
//   migrate   a lane is pulled (U on its label), then every guest on it moves its NIC to another network while the network STAYS in the
//             networks list: the tray is no longer drawn, so the pull ends by itself: no lane focus, no guest dimmed, every tray and
//             guest back down, no raised guest's link or stop left in the air
//   remove    a lane is pulled with traffic on it and a fault on one of its guests, then its network leaves the networks list: the
//             same recovery
import { test, mockChecks } from "../../lib/s3.mjs";
import { J, until, inv, keyOnLabel } from "./fw-helpers.mjs";
import { MOCK_VMS } from "../../../fixtures.js";

const NAMES = {
	migrate: "FW 14 (010-06, M5): a pulled lane whose guests all move to another network while the network stays in the list ends by itself: no lane focus, nothing dimmed, every tray and guest back down, no link or stop left raised",
	remove: "FW 14 (010-06): a pulled lane with traffic and a fault on it whose network leaves the list ends by itself: no lane focus, nothing dimmed, every tray and guest back down, no link or stop left raised",
};
// (R13-5, Codex 013 section 3 "Stale Pulled") the live region's LAST words announce the release, naming the network (its name as it was
// pulled: in the remove case the networks list no longer holds it), never the stale "Pulled the network … forward". Read as a trace of
// the region's text (a MutationObserver installed before the change): a fault announcement ("gw-01 unreachable") may land in the same
// redraw, so the release must be among the words said after the change, and the "Pulled" words never the last ones said about the lane.
const SAID = {
	migrate: "R13-5 (Codex 013): when a pulled lane's last guest moves to another network, the live region's last words announce the release and name the network",
	remove: "R13-5 (Codex 013): when a pulled lane's network leaves the list, the live region's last words announce the release and name the network (not the stale 'Pulled … forward')",
};
const NETS = { lan: "0000000a-0000-4000-8000-00000000000a", dmz: "0000000c-0000-4000-8000-00000000000c", backend: "0000000d-0000-4000-8000-00000000000d", storage: "0000000b-0000-4000-8000-00000000000b" };
/** The fixture's guests with a NIC on a network (by its uuid), from the FIXTURE (never from the code under test). */
const membersOf = (u) => MOCK_VMS.filter((v) => (v.networks ?? []).some((n) => n.network_uuid === u));
const STATE = `JSON.stringify((() => { const s = window.__mock.sceneStats?.() ?? {}; const p = s.pull ?? {};
	return { focus: s.focus ?? null, raised: p.raised ?? null, trays: p.trays ?? null, links: (p.links ?? []).length, stops: (p.stops ?? []).length }; })())`;
const recovered = (x) => x && x.focus && !(x.focus.modes ?? []).includes("lane") && x.focus.dimmed === 0 && x.raised && Object.keys(x.raised).length === 0
	&& x.trays && Object.values(x.trays).every((y) => y === 0) && x.links === 0 && x.stops === 0;

for (const kind of ["migrate", "remove"]) {
	test(`FW 14: the pulled lane ends with its tray (${kind})`, mockChecks(NAMES[kind], SAID[kind]), async ({ s3, check }) => {
		test.setTimeout(90_000);
		const { ev, wait } = s3;
		await s3.go("#theme=dark&tab=environment&band=full", 0, { quality: "low" });
		await wait(1200);
		const net = kind === "migrate" ? "dmz" : "backend", u = NETS[net], members = membersOf(u);
		await keyOnLabel(s3, `net:${u}`, "u");
		let removed = null;
		const pulled = await until(wait, async () => { const x = JSON.parse(await ev(STATE)); return (x.focus?.modes ?? []).includes("lane") && Object.keys(x.raised ?? {}).length ? x : null; }, 5000);
		// (R13-5) trace every text the live region takes from here on
		await ev(`(() => { const el = document.getElementById("s3-live"); window.__r13live = []; new MutationObserver(() => window.__r13live.push(el.textContent)).observe(el, { childList: true, characterData: true, subtree: true }); return true; })()`);
		if (kind === "migrate") {
			// every guest on the lane moves its NIC there to lan (another NIC of its own kept); the network stays in the list
			for (const v of members) {
				const keep = (v.networks ?? []).filter((n) => n.network_uuid !== u);
				const nics = keep.length ? keep : [{ device: 0, network: "lan", network_uuid: NETS.lan }];
				await ev(`window.__mock.setNics(${J(v.uuid)}, ${J(nics)})`);
			}
		} else {
			// a fault on one of its guests first (traffic on it: the mock's default stats), then the network leaves the list
			if (members[0]) await ev(`(${inv(members[0].name)}.status = "unreachable", true)`);
			await ev(`(document.dispatchEvent(new Event("vmh:refresh")), true)`); await wait(1500);
			removed = await ev(`window.__mock.removeNetwork(${J(u)})`);
		}
		await ev(`(document.dispatchEvent(new Event("vmh:refresh")), true)`);
		const end = await until(wait, async () => { const x = JSON.parse(await ev(STATE)); return recovered(x) ? x : null; }, 8000, 250) ?? JSON.parse(await ev(STATE));
		// (migrate: the network is never taken out of the list; remove: the hook took it out)
		check(NAMES[kind], members.length > 0 && Boolean(pulled) && recovered(end) && (kind === "migrate" ? removed === null : removed === true),
			J({ net, members: members.map((v) => v.name), pulled: Boolean(pulled), removed, end }));
		// (R13-5) the words said since the change, read once the recovery has settled
		await wait(500);
		const said = JSON.parse(await ev(`JSON.stringify(window.__r13live ?? [])`));
		const rel = new RegExp(`^The network ${net}\\b.*back in its place\\.$`), lane = said.filter((t) => rel.test(t) || /^Pulled the network/.test(t));
		check(SAID[kind], lane.length > 0 && rel.test(lane.at(-1)), J({ said }));
	});
}

// (item 14 follow-up) U on a lane drawn EMPTY (a listed network no guest is on any more) pulls nothing and says so: never a pull that
// applyFocus would undo at once, with words that it had moved
const EMPTY = "FW 14 (010-06): U on a lane whose network no guest is on any more pulls nothing and says so: no lane focus, nothing dimmed, no tray raised, the live words 'has no guest on the map: nothing to pull forward'";
test("FW 14: U on an empty lane", mockChecks(EMPTY), async ({ s3, check }) => {
	test.setTimeout(60_000);
	const { ev, wait } = s3;
	await s3.go("#theme=dark&tab=environment&band=full", 0, { quality: "low" });
	await wait(1200);
	const u = NETS.dmz;
	for (const v of membersOf(u)) {
		const keep = (v.networks ?? []).filter((n) => n.network_uuid !== u);
		await ev(`window.__mock.setNics(${J(v.uuid)}, ${J(keep.length ? keep : [{ device: 0, network: "lan", network_uuid: NETS.lan }])})`);
	}
	await ev(`(document.dispatchEvent(new Event("vmh:refresh")), true)`);
	await until(wait, async () => (await ev(`(window.__mock.sceneStats()?.blocks ?? []).filter((b) => b.name === "mail-01" || b.name === "vpn-01").length`)) > 0 || null, 4000);
	await wait(2500);
	await keyOnLabel(s3, `net:${u}`, "u"); await wait(900);
	const x = JSON.parse(await ev(STATE)), live = await ev(`document.getElementById("s3-live")?.textContent ?? ""`);
	check(EMPTY, recovered(x) && /has no guest on the map: nothing to pull forward/.test(live), J({ live, end: x }));
});
