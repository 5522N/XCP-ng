// r13-03-nic-fresh.spec.mjs: Atlas phase 3 fix round after Codex 013, item R13-3 (Codex 013-03; 010-02's residual: the map and the
// Inspector named a guest's NICs differently for 45-56 s after a change). PORT-ONLY checks (tools/port-only.json), written before the fix
// and seen failing first.
//
// Both views read the ONE fleet model (model.js, /api/view/vms); the scene re-reads it on its own schedule (and on vmh:refresh) and
// repaints, while the Inspector repainted only from app.js refreshFleet, the scheduler's 60 s job. So the Inspector must repaint its
// fleet-drawn parts whenever a fleet read lands ("vmh:fleet"), with no read of its own.
//   agree     1440 x 900 (dock open), the backend lane pulled (U on its label: db-01's NIC note shows), the Inspector open on db-01's
//             overview (its title focused). db-01's NICs change (setNics: storage moves from nic 1 to nic 3; backend kept, so the pull
//             holds). The scene's next fleet read lands (vmh:refresh): at the FIRST reading where the lane note shows the new NICs, the
//             Inspector's networks line names the same NIC per network; the Inspector's title keeps the focus
//   no read   between the change and a settled second after it, the views read the fleet model ONCE (one /api/view/vms, inventory and
//             networks: the scene's) and the Inspector asks for none of its per-guest reads (vm, vm-activity, outages)
import { test, mockChecks } from "../../lib/s3.mjs";
import { J, until, uuidOf, keyOnLabel } from "./fw-helpers.mjs";

const N = {
	agree: "R13-3 (Codex 013-03): with the Inspector open on a guest whose NICs change, its networks line names the same NIC per network as the map's lane note at the first reading after the scene's fleet read lands (not a minute later), and its title keeps the focus",
	reads: "R13-3 (Codex 013-03): the Inspector's repaint after a fleet read asks for nothing: one fleet read (vms, inventory, networks: the scene's) and none of the Inspector's per-guest reads (vm, vm-activity, outages)",
};
const BACKEND = "0000000d-0000-4000-8000-00000000000d", STORAGE = "0000000b-0000-4000-8000-00000000000b";
/** "nic N · net / …" (the lane note) and "net (nic N), …" (the Inspector) as one sorted list of "net=nic N". */
const fromNote = (t) => (t ?? "").split(" / ").map((p) => p.match(/^(nic \S+) · (.+)$/)).filter(Boolean).map((m) => `${m[2]}=${m[1]}`).sort();
const fromInsp = (t) => (t ?? "").split(", ").map((p) => p.match(/^(.+) \((nic \S+)\)$/)).filter(Boolean).map((m) => `${m[1]}=${m[2]}`).sort();

test("R13-3: the Inspector's NICs follow the scene's fleet read", mockChecks(N.agree, N.reads), async ({ s3, check }) => {
	test.setTimeout(90_000);
	const { ev, wait } = s3;
	const db = uuidOf("db-01");
	await s3.go("#theme=dark&tab=environment", 0, { quality: "low" });
	await wait(1200);
	await keyOnLabel(s3, `net:${BACKEND}`, "u"); await wait(800);
	await ev(`window.__mock.openInspector(${J({ uuid: db, name: "db-01" })})`);
	await until(wait, async () => (await ev(`document.getElementById("inspector")?.dataset.uuid ?? ""`)) === db || null, 6000);
	await ev(`(document.getElementById("itab-overview")?.click(), document.getElementById("insp-title")?.focus(), true)`); await wait(600);
	const READ = `JSON.stringify((() => { const l = document.querySelector('.s3-lbl[data-key="vm:${db}"] .nic');
		const row = [...document.querySelectorAll("#insp-body .meta-row")].find((r) => r.querySelector("dt")?.textContent === "networks");
		return { note: l?.textContent ?? null, insp: row?.querySelector("dd")?.textContent ?? null, active: document.activeElement?.id ?? "" }; })())`;
	const r0 = JSON.parse(await ev(READ));
	// the change: storage moves to nic 3; backend stays on nic 0, so the backend pull (and the note) holds
	await ev(`window.__mock.setNics(${J(db)}, ${J([{ device: 0, network: "backend", network_uuid: BACKEND }, { device: 3, network: "storage", network_uuid: STORAGE }])})`);
	await ev(`(window.__mock.calls.length = 0, true)`);
	await ev(`(document.dispatchEvent(new Event("vmh:refresh")), true)`);
	// the first reading where the lane note shows the new NICs (polled every 100 ms)
	const want = ["backend=nic 0", "storage=nic 3"];
	const first = await until(wait, async () => { const r = JSON.parse(await ev(READ)); return J(fromNote(r.note)) === J(want) ? r : null; }, 10_000, 100);
	await wait(1500);
	const counts = JSON.parse(await ev(`JSON.stringify(window.__mock.callCounts())`));
	const r1 = JSON.parse(await ev(READ));
	check(N.agree, J(fromNote(r0.note)) === J(["backend=nic 0", "storage=nic 1"]) && Boolean(first) && J(fromInsp(first.insp)) === J(want) && first.active === "insp-title" && r1.active === "insp-title",
		J({ before: r0, first, settled: r1 }));
	const n = (p) => counts[p] ?? 0;
	const perGuest = Object.keys(counts).filter((p) => /^\/api\/view\/(vm|vm-activity|outages)(\/|$)/.test(p));
	check(N.reads, n("/api/view/vms") === 1 && n("/api/view/inventory") === 1 && n("/api/view/networks") === 1 && perGuest.length === 0,
		J({ vms: n("/api/view/vms"), inventory: n("/api/view/inventory"), networks: n("/api/view/networks"), perGuest, views: Object.keys(counts).filter((p) => p.startsWith("/api/view/")) }));
});
