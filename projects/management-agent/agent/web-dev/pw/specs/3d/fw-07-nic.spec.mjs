// fw-07-nic.spec.mjs: Atlas phase 3 final fix wave, item 7 (Codex 010-02, final review M4, Task 10 review M2): one NIC identity
// everywhere. PORT-ONLY check (tools/port-only.json), written before the fix and seen failing first.
//
// The pulled lane's NIC note and the Inspector must name each interface by the device number Xen Orchestra REPORTS ("nic 0", "nic 1"),
// never by device + 1 or by position; a NIC with no device number is "nic ?". db-01's NICs are replaced (the mock's setNics) by a
// non-contiguous, reordered list with one number missing: device 3 on storage, device 0 on backend, no device on dmz. With the backend
// lane pulled (U on its label) and db-01 selected in the Inspector (the dock in Inspector mode), the note and the Inspector's networks row
// name the same (identifier, network) pairs; web-01 (devices 0 and 1) likewise.
import { test, mockChecks } from "../../lib/s3.mjs";
import { J, until, uuidOf, VIEWS, fresh, keyOnLabel } from "./fw-helpers.mjs";
import { MOCK_NETWORKS } from "../../../fixtures.js";

const NAME = "FW 7 (010-02, M4): the pulled lane's NIC note and the Inspector name each interface by its reported device ('nic 0', 'nic 3'), a missing number 'nic ?', never device + 1 or a position: non-contiguous, reordered and missing numbers, and the two agree pair for pair";

const net = (n) => MOCK_NETWORKS.find((x) => x.name === n);
/** "nic 0 · backend / nic 3 · storage" → [["nic 0", "backend"], …] (sorted); the Inspector's "backend (nic 0), storage (nic 3)" likewise. */
const notePairs = (t) => (t ?? "").split(" / ").filter(Boolean).map((p) => p.split(" · ")).map(([a, b]) => [a, b]).sort((x, y) => J(x).localeCompare(J(y)));
const inspPairs = (t) => [...(t ?? "").matchAll(/([^,()]+?) \(([^)]+)\)/g)].map((m) => [m[2].trim(), m[1].trim()]).sort((x, y) => J(x).localeCompare(J(y)));

test("FW 7: one NIC identity: the pulled lane's note and the Inspector agree", mockChecks(NAME), async ({ s3, check }) => {
	test.setTimeout(90_000);
	const { ev, wait } = s3;
	await fresh(s3, VIEWS.dock1440, "#theme=dark&tab=environment", { prefs: { "vmh-dock-mode": "inspector" } });
	const db = uuidOf("db-01");
	await ev(`window.__mock.setNics(${J(db)}, ${J([{ device: 3, network: "storage", network_uuid: net("storage").uuid }, { device: 0, network: "backend", network_uuid: net("backend").uuid }, { network: "dmz", network_uuid: net("dmz").uuid }])})`);
	await ev(`(document.dispatchEvent(new Event("vmh:refresh")), true)`);
	await until(wait, async () => (await ev(`(window.__mock.sceneStats()?.blocks ?? []).some((b) => b.name === "db-01")`)) || null, 5000);
	await wait(2500);
	await keyOnLabel(s3, `net:${net("backend").uuid}`, "u"); await wait(1200);
	const noteOf = async (n) => ev(`([...document.querySelectorAll(".s3-lbl.vm")].find((b) => b.querySelector(".n")?.textContent === ${J(n)})?.querySelector(".nic")?.textContent ?? null)`);
	const inspOf = async (n) => {
		await ev(`(() => { const b = window.__mock.sceneStats().blocks.find((x) => x.name === ${J(n)}); window.__mock.select({ uuid: b.uuid, name: b.name }); return true; })()`);
		return until(wait, async () => ev(`(() => { const dt = [...document.querySelectorAll("#insp-dock dt")].find((d) => d.textContent.trim() === "networks"); const t = dt?.nextElementSibling?.textContent ?? null; return t && t.includes(${J(n === "db-01" ? "storage" : "dmz")}) ? t : null; })()`), 6000);
	};
	const seen = {};
	for (const n of ["db-01", "web-01"]) { const insp = await inspOf(n); await wait(400); seen[n] = { note: await noteOf(n), insp }; }
	const ok = (n, want) => J(notePairs(seen[n].note)) === J(want) && J(inspPairs(seen[n].insp)) === J(want);
	const wantDb = [["nic 0", "backend"], ["nic 3", "storage"], ["nic ?", "dmz"]].sort((x, y) => J(x).localeCompare(J(y)));
	const wantWeb = [["nic 0", "dmz"], ["nic 1", "backend"]].sort((x, y) => J(x).localeCompare(J(y)));
	check(NAME, ok("db-01", wantDb) && ok("web-01", wantWeb) && /^nic 0 · backend \/ nic 3 · storage \/ nic \? · dmz$/.test(seen["db-01"].note ?? ""), J(seen));
});
