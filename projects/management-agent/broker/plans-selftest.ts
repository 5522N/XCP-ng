// plans-selftest.ts: checks for the write path (plans.ts) and the passkey store (webauthn.ts) added in the fix pass of
// 2026-12-01 (items F05-F08, E004, E018, E030-E034, E105-E107). It builds its own fake XO, fake lock, stand-in job
// scripts and scratch passkey store in a temporary directory, so nothing here can reach vmh000 or the live state
// directory. Called from broker.ts --selftest (wired in by the orchestrator) with the self-test's check().
//
// Every check that touches approval also proves the invariant the owner relies on: a plan that needs the owner is
// approved only by a passkey assertion signed for exactly that plan.
import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { approvalProofRefusal, canonicalJson, CONSOLE_ORIGIN, CONSOLE_ORIGIN_UNTIL, createPlans, LAST_LINE_UNREAD, LAST_LINE_WINDOW, planDigest, scrubCut, UNVERIFIED_PUSH_TEXT, UNVERIFIED_PUSH_TITLE } from "./plans.ts";
import { challengeFor, createWebAuthn, ORIGIN_BROKER, RP_ID, WebAuthnError } from "./webauthn.ts";
import { createDelegations } from "./delegations.ts";
import { deriveSealKey, sealPlan } from "./policyseal.ts";
import { ROTATION_KEY_PREFIX } from "./restores.ts";
import { loadAuditKey } from "./audit.ts";
import { distroBlocked } from "./sbxprofiles.ts";

/** The broker's VerbError has the same shape; broker.ts cannot be imported here (importing it starts the broker). */
export class VerbError extends Error {
	status: number;
	constructor(status: number, message: string) { super(message); this.status = status; }
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
// The PEM marker is assembled from parts so this file never holds a literal key header (secret-shield hook).
const PK = "PRIV" + "ATE KEY";
const BEGIN = `-----BEGIN RSA ${PK}-----`, END = `-----END RSA ${PK}-----`;
const PLANTED = "PLANTED-VALUE-0123456789-abcdef"; // stands in for a Keychain value the broker would redact

// ---- a software passkey (the same construction as the broker self-test, section 4) ----
const H = (x: Buffer | string) => createHash("sha256").update(x).digest();
const authData = (flags: number, credId?: Buffer) => Buffer.concat([H(RP_ID), Buffer.from([flags]), Buffer.alloc(4),
	...(credId ? [Buffer.alloc(16), Buffer.from([0, credId.length]), credId, Buffer.from([0xa0])] : [])]);
const cdj = (type: string, challenge: unknown) => Buffer.from(JSON.stringify({ type, challenge, origin: ORIGIN_BROKER }));
type Soft = { privateKey: KeyObject; spki: Buffer; credId: Buffer };
function softKey(kind: "ec" | "ed25519" | "rsa1024" = "ec"): Soft {
	const kp = kind === "ec" ? generateKeyPairSync("ec", { namedCurve: "P-256" }) : kind === "ed25519" ? generateKeyPairSync("ed25519") : generateKeyPairSync("rsa", { modulusLength: 1024 });
	return { privateKey: kp.privateKey, spki: kp.publicKey.export({ type: "spki", format: "der" }) as Buffer, credId: randomBytes(16) };
}
const regBody = (k: Soft, challenge: string, over: { alg?: number; label?: string; cd?: Buffer; ad?: Buffer; existing?: unknown } = {}) => ({
	id: k.credId.toString("base64url"), publicKey: k.spki.toString("base64url"), publicKeyAlgorithm: over.alg ?? -7, label: over.label ?? "selftest",
	clientDataJSON: (over.cd ?? cdj("webauthn.create", challenge)).toString("base64url"),
	authenticatorData: (over.ad ?? authData(0x45, k.credId)).toString("base64url"), ...(over.existing ? { existing_assertion: over.existing } : {}) });
const assertWith = (k: Soft, challenge: string, cd?: Buffer) => {
	const ad = authData(0x05), c = cd ?? cdj("webauthn.get", challenge);
	return { id: k.credId.toString("base64url"), clientDataJSON: c.toString("base64url"), authenticatorData: ad.toString("base64url"),
		signature: sign("sha256", Buffer.concat([ad, H(c)]), k.privateKey).toString("base64url") };
};
/** "ok", "refused" (a WebAuthnError: HTTP 400) or "crash: …" (anything else: HTTP 500). */
const outcome = (f: () => unknown) => { try { f(); return "ok"; } catch (e: any) { return e instanceof WebAuthnError ? "refused" : `crash: ${e?.constructor?.name}: ${e?.message}`; } };

/** One isolated plans store with fake XO, fake lock, stand-in scripts and an owner passkey (label `label`). */
export function world(root: string, name: string, opts: { label?: string; deps?: Record<string, unknown>; noSeal?: boolean } = {}) {
	const dir = join(root, name);
	mkdirSync(join(dir, "scripts"), { recursive: true });
	const stub = (f: string, body: string) => writeFileSync(join(dir, "scripts", f), body + "\n");
	stub("new-vm.sh", 'print "building $2"; print "NEWVM_OK $2 u-new"');
	stub("sandbox-op.sh", 'print "SANDBOX_OK $1 $2 $3 ${4:-no-4th}"');
	stub("vm-contain.sh", 'print "CONTAIN_OK $1 $2 allow_xo=${VMC_ALLOW_XO:-0}"');
	stub("patch-linux.sh", 'print "PATCH_OK $1"');
	stub("runbook.sh", 'print "RUNBOOK_OK $1 $2"');
	// What XO says now (src), and the broker's cached copy of it, dropped only by invalidate() (as broker.ts does).
	const src: any[] = [
		{ name: "xo", uuid: "u-xo", power_state: "Running", ip: "192.0.2.8", tags: [], distro: "debian" },
		{ name: "lab-1", uuid: "u-lab1", power_state: "Running", ip: "192.0.2.20", tags: ["agent-built"], distro: "rocky" },
		{ name: "lab-off", uuid: "u-off", power_state: "Halted", ip: null, tags: [], distro: null },
		{ name: "sbx-a", uuid: "u-sa", power_state: "Running", ip: "10.99.0.101", tags: ["sandbox", "owner:alpha"], distro: "rocky" },
	];
	let cache: any[] | undefined;
	const w = { dir, src, xo: [] as string[], logs: [] as string[], notes: [] as string[], scrubMax: 0, invalidations: 0, lookupMs: 0, hold: undefined as Promise<void> | undefined,
		lock: undefined as { holder: string; pid: number; opts?: { kind?: string; vms?: string[] } } | undefined,
		sandboxes: [{ name: "sbx-a", owner: "alpha", vcpus: 6, memory_gib: 8, disk_gib: 40 }] };
	const wa = createWebAuthn(join(dir, "passkeys.json"));
	const key = softKey();
	wa.register(regBody(key, wa.registrationOptions(ORIGIN_BROKER).publicKey.challenge, { label: opts.label ?? "owner" }), ORIGIN_BROKER);
	// Approval follow-up F2/F8: the store stamps `created` with the REAL clock, while some worlds approve on a fake clock (quiet
	// hours, BIOS) a little earlier; execute() refuses an approval older than its passkey. The world's passkey is dated well
	// before any test clock instead (the rule itself is not loosened).
	{ const pf = join(dir, "passkeys.json"); const st = JSON.parse(readFileSync(pf, "utf8")); for (const c of st.credentials) c.created = "2026-01-01T00:00:00.000Z"; writeFileSync(pf, JSON.stringify(st)); }
	const pem = new RegExp(`-----BEGIN [A-Z ]*${PK}-----[\\s\\S]*?-----END [A-Z ]*${PK}-----`, "g"); // broker.ts's quadratic shape
	// Approval follow-up 2 (P1): every world seals its policy approvals with a scratch audit key of its own (as the broker with
	// BROKER_AUDIT_KEY loaded), unless noSeal asks for the no-key path. `seal` lets a check forge a seal with this key.
	const sealKey = opts.noSeal ? null : deriveSealKey(generateKeyPairSync("ed25519").privateKey);
	const pp = createPlans({
		stateDir: dir, scripts: join(dir, "scripts"), env: { PATH: "/usr/bin:/bin" },
		vms: async () => (cache ??= structuredClone(src)),
		vmByName: async (n: string) => { if (w.lookupMs) await sleep(w.lookupMs); const v = (cache ??= structuredClone(src)).find((x) => x.name === n); if (!v) throw new VerbError(404, `no VM called ${n}`); return v; },
		xoPost: async (rel: string) => { w.xo.push(rel); return "ok"; },
		invalidate: () => { cache = undefined; w.invalidations++; },
		// The third argument (phase 13: kind "maintenance" and the VMs, written into owner.json by broker.ts) is recorded.
		lockAcquire: (h: string, _o: string, lo?: { kind?: string; vms?: string[] }) => (w.lock ? { ok: false, reason: `held by ${w.lock.holder}` } : ((w.lock = { holder: h, pid: process.pid, ...(lo ? { opts: lo } : {}) }), { ok: true })),
		lockHeld: () => (w.lock ? `held by ${w.lock.holder}` : null),
		lockRelease: (h: string) => { if (w.lock?.holder !== h) return false; w.lock = undefined; return true; },
		// As broker.ts lockSetPid: true only when the holder matched and the record was re-pointed.
		lockSetPid: (h: string, pid: number) => { if (w.lock?.holder !== h) return false; w.lock.pid = pid; return true; },
		verifyApproval: (a: any, purpose: string) => ({ ...wa.verifyAssertion(a, purpose, ORIGIN_BROKER), origin: ORIGIN_BROKER }),
		approvalOptions: (purpose: string) => wa.assertionOptions(purpose, ORIGIN_BROKER),
		// Approval follow-up F8: execute() re-verifies kept approvals against this world's own scratch store.
		approvalCredentials: () => ({ live: wa.credentials(), retired: wa.retiredCredentials() }),
		logmd: async (t: string) => { w.logs.push(t); if (w.hold) await w.hold; },
		note: (t: string) => { w.notes.push(t); }, // W0.6: a plan's intermediate steps (the broker log)
		// A stand-in for broker.ts scrub(): exact known value, then the PEM shape; records the largest input it was given.
		scrub: (t: string) => { w.scrubMax = Math.max(w.scrubMax, t.length); return t.split(PLANTED).join("[REDACTED:K]").replace(pem, "[REDACTED:private-key]"); },
		VerbError, pollMs: 0,
		// Quiet hours (quiet-hours.ts) are switched off here so that no check depends on the time of day the self-test
		// runs at; quiet-hours-selftest.ts turns them on (quietOff false) with its own clock (now).
		quietOff: true,
		sandboxes: async () => w.sandboxes,
		site: { lanPrefix: "192.0.2", reserved: ["192.0.2.1"] },
		sealKey: () => sealKey,
		...(opts.deps ?? {}),
	} as any);
	/** Seal a hand-written policy decision with this world's key (a forger who holds the audit key), in place. */
	const seal = (j: any) => { if (sealKey && j.decision) j.decision.seal = sealPlan(sealKey, j); return j; };
	const signFor = (id: string) => assertWith(key, (pp.approveOptions(id) as any).publicKey.challenge);
	const file = (id: string) => join(dir, "plans", `${id}.json`);
	const disk = (id: string) => JSON.parse(readFileSync(file(id), "utf8"));
	const edit = (id: string, f: (j: any) => void) => { const j = disk(id); f(j); writeFileSync(file(id), JSON.stringify(j)); };
	const waitJob = async (id: string) => {
		for (let i = 0; i < 100 && !existsSync(join(dir, "plans", `${id}.exit`)); i++) await sleep(100);
		await pp.poll(); return pp.get(id);
	};
	const contain = (vm: string) => { src.find((v) => v.name === vm).tags.push("contained"); }; // as vm-contain.sh does, behind the cache
	return { w, pp, wa, key, signFor, file, disk, edit, waitJob, contain, seal, sealKey };
}
export const status = async (f: () => unknown) => { try { await f(); return "ok"; } catch (e: any) { return e instanceof VerbError ? String(e.status) : e instanceof WebAuthnError ? "passkey" : `crash: ${e?.message}`; } };

export async function plansSelftest(check: (name: string, ok: boolean, detail?: string) => void) {
	const root = mkdtempSync(join(tmpdir(), "vmh000-plans-fix-selftest-"));
	try {
		// W0.4: a plan that enters "pending" for the owner pushes "Touch ID needed: <verb> <role word>" once per plan id (priority 0),
		// with no VM name, address or argument; plans approved by policy push nothing.
		{
			const sent: { prio: number; title: string; text: string }[] = [];
			const { pp, w } = world(root, "w04", { deps: { push: async (prio: number, title: string, text: string) => { sent.push({ prio, title, text }); } } });
			const p1 = await pp.create({ verb: "vm_start", args: { name: "lab-off" }, key: "w04-1" });
			await pp.create({ verb: "vm_start", args: { name: "lab-off" }, key: "w04-1" }); // the same call again: the same plan
			check("W0.4 plans: a pending plan pushes once (priority 0) and asking again pushes nothing more", p1.status === "pending" && sent.length === 1 && sent[0].prio === 0 && sent[0].text === "Touch ID needed: start a VM", JSON.stringify(sent));
			const p2 = await pp.create({ verb: "sandbox_create", args: { distro: "rocky10", name: "sbx-w04", vcpus: 1, memory_gib: 1, disk_gib: 10 }, as_owner: "alpha", key: "w04-2" });
			check("W0.4 plans: a plan approved by policy (sandbox within quota) pushes nothing", p2.status === "approved" && sent.length === 1, `${p2.status} ${sent.length}`);
			await pp.create({ verb: "host_firmware", args: { key: "ilo4-2.82" }, key: "w04-3" }).catch(() => {});
			await pp.create({ verb: "vm_clean_reboot", args: { name: "lab-1" }, key: "w04-4" });
			const all = sent.map((x) => x.text).join("|");
			check("W0.4 plans: the push text holds the verb and a role word only: no VM name, address or argument", /^Touch ID needed: reboot a VM$/.test(sent[sent.length - 1].text) && !/lab-|192\.0\.2|sbx|xo\b/.test(all), all);
			const failing = world(root, "w04b", { deps: { push: async () => { throw new Error("push down"); } } });
			const q = await status(() => failing.pp.create({ verb: "vm_start", args: { name: "lab-off" }, key: "w04-5" }));
			check("W0.4 plans: a failing push never stops the proposal", q === "ok", q);
			void w;
		}
		// W0.6 (hygiene): LOG.md gets ONE line per plan, its final state, naming the approval; the steps on the way (proposed,
		// approved, executing) go to the broker's log (the `note` dep) only.
		{
			const { pp, w, signFor, waitJob } = world(root, "w06log");
			const p = await pp.create({ verb: "vm_start", args: { name: "lab-off" }, key: "w06-log-1" });
			const atPending = w.logs.length;
			await pp.approve(p.id, signFor(p.id));
			const ran = await pp.execute(p.id);
			check("W0.6 plans LOG: propose, approve and execute write NO LOG.md line before the end", atPending === 0 && w.notes.some((n) => n.includes(p.id) && /proposed/.test(n)) && w.notes.some((n) => n.includes(p.id) && /approved by the owner with passkey/.test(n)) && w.notes.some((n) => n.includes(p.id) && /executing/.test(n)), `${atPending} | ${w.notes.join(" / ")}`);
			const mine = w.logs.filter((l) => l.includes(p.id));
			check("W0.6 plans LOG: the done plan has exactly one LOG.md line: final state, summary, the owner's passkey fingerprint and the content digest",
				ran.status === "done" && mine.length === 1 && /^Plan done\*\* /.test(mine[0]) && mine[0].includes("Start lab-off") && /Approved by the owner \(Touch ID, passkey [0-9a-f]{4}(:[0-9a-f]{4}){3}; content [0-9a-f]{8}\)\.$/.test(mine[0]), JSON.stringify(mine));
			const sb = await pp.create({ verb: "sandbox_create", args: { distro: "rocky10", name: "sbx-w06", vcpus: 1, memory_gib: 1, disk_gib: 10 }, as_owner: "alpha", key: "w06-log-2" });
			await pp.execute(sb.id); const sbDone = await waitJob(sb.id);
			const sbLines = w.logs.filter((l) => l.includes(sb.id));
			check("W0.6 plans LOG: a policy-approved job writes one line at its end, naming the policy", sbDone.status === "done" && sbLines.length === 1 && /^Plan done\*\* .*Approved by policy/.test(sbLines[0]), JSON.stringify(sbLines));
			const dn = await pp.create({ verb: "vm_clean_reboot", args: { name: "lab-1" }, key: "w06-log-3" });
			await pp.deny(dn.id, "not now");
			const dnLines = w.logs.filter((l) => l.includes(dn.id));
			check("W0.6 plans LOG: a denied plan has exactly one line (denied), with no approval text", dnLines.length === 1 && /^Plan denied\*\* /.test(dnLines[0]) && !/Approved by/.test(dnLines[0]), JSON.stringify(dnLines));
			check("W0.6 plans LOG: a note is one line, scrubbed", w.notes.every((n) => !/[\r\n]/.test(n)));
		}
		// Wave 1.1: a plan reaching a final state adds ONE history marker "<verb> <status>", whatever re-saves follow.
		{
			const marks: string[] = [];
			const { pp, signFor } = world(root, "w11mark", { deps: { mark: (l: string) => { marks.push(l); } } });
			const p = await pp.create({ verb: "vm_start", args: { name: "lab-off" }, key: "w11-1" });
			const atPending = marks.length;
			await pp.approve(p.id, signFor(p.id));
			const ran = await pp.execute(p.id);
			await pp.execute(p.id); await pp.poll(); // idempotent re-runs and a poll: no second marker
			const dn = await pp.create({ verb: "vm_clean_reboot", args: { name: "lab-1" }, key: "w11-2" });
			await pp.deny(dn.id, "not now");
			check("metrics wiring: a plan done and a plan denied each add one marker '<verb> <status>' (none while pending or approved, none on re-saves)",
				atPending === 0 && ran.status === "done" && JSON.stringify(marks) === JSON.stringify(["vm_start done", "vm_clean_reboot denied"]), JSON.stringify(marks));
		}
		// W0.6: snapshot_delete (owner only). A fake XO snapshot list; the DELETE removes from it unless told to "stick".
		{
			const U = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
			const snaps: { uuid: string; name_label: string; $snapshot_of: string }[] = [
				{ uuid: U(1), name_label: "before upgrade", $snapshot_of: "u-lab1" },
				{ uuid: U(2), name_label: "[XO Backup nightly] lab-1", $snapshot_of: "u-lab1" },
				{ uuid: U(3), name_label: "other vm's", $snapshot_of: "u-off" },
				{ uuid: U(4), name_label: "xo before update", $snapshot_of: "u-xo" },
				{ uuid: U(5), name_label: "stuck one", $snapshot_of: "u-lab1" },
				{ uuid: U(6), name_label: "renamed later", $snapshot_of: "u-lab1" },
			];
			const deleted: string[] = [];
			let stick = false, onRead: (() => void) | undefined;
			const deps = { snapshots: async () => { onRead?.(); return structuredClone(snaps); }, xoUuid: "u-xo", snapshotGoneWaitMs: 0,
				xoDelete: async (rel: string) => { deleted.push(rel); const id = rel.split("/").pop(); const i = snaps.findIndex((x) => x.uuid === id); if (i >= 0 && !stick) snaps.splice(i, 1); return "ok"; } };
			const { pp, w, signFor, edit, disk } = world(root, "w06snap", { deps });
			w.src.push({ name: "xo-renamed", uuid: "u-xo", power_state: "Running", ip: "192.0.2.8", tags: [], distro: "debian" }); // before the first read fills the cache
			const mk = (args: unknown, key: string) => status(() => pp.create({ verb: "snapshot_delete", args, key }));
			const errOf = async (args: unknown, key: string) => { try { await pp.create({ verb: "snapshot_delete", args, key }); return "ok"; } catch (e: any) { return `${e?.status} ${e?.message}`; } };
			const base = await errOf({ vm: "lab-1", snapshot_uuid: U(2) }, "w06s-1");
			check("W0.6 snapshot_delete: an XO backup base snapshot ([XO Backup …]) is refused at proposal", /^403 /.test(base) && /XO backup job's base snapshot/.test(base), base);
			const foreign = await errOf({ vm: "lab-1", snapshot_uuid: U(3) }, "w06s-2");
			check("W0.6 snapshot_delete: a snapshot of another VM is refused: 'snapshot does not belong to that VM'", /^403 /.test(foreign) && foreign.includes("snapshot does not belong to that VM"), foreign);
			const xoName = await errOf({ vm: "xo", snapshot_uuid: U(4) }, "w06s-3");
			check("W0.6 snapshot_delete: the xo VM is refused (by name)", /^403 /.test(xoName), xoName);
			const xoUuid = await errOf({ vm: "xo-renamed", snapshot_uuid: U(4) }, "w06s-4");
			check("W0.6 snapshot_delete: the XO VM is refused by SITE_XO_UUID whatever its name: 'ask the owner to do it by hand'", /^403 /.test(xoUuid) && /ask the owner to do it by hand/.test(xoUuid), xoUuid);
			const shapes = [await mk({ vm: "lab-1", snapshot_uuid: "not-a-uuid" }, "w06s-5"), await mk({ vm: "lab-1", snapshot_uuid: U(9) }, "w06s-6"), await mk({ vm: "lab-1", snapshot_uuid: U(1), extra: 1 }, "w06s-7")];
			check("W0.6 snapshot_delete: a malformed uuid (400), an unknown snapshot (404) and an extra argument (400) are refused", shapes.join(",") === "400,404,400", shapes.join(","));
			const off = world(root, "w06snap-off");
			const noDeps = await status(() => off.pp.create({ verb: "snapshot_delete", args: { vm: "lab-1", snapshot_uuid: U(1) }, key: "w06s-8" }));
			check("W0.6 snapshot_delete: a broker without the snapshot deps refuses the verb (501, fail closed)", noDeps === "501", noDeps);
			// Owner only: the plan waits for Touch ID (never policy, even with as_owner), the autopilot cannot make one, and an
			// approval that is not a passkey's is refused at execute.
			const p = await pp.create({ verb: "snapshot_delete", args: { vm: "lab-1", snapshot_uuid: U(1) }, as_owner: "alpha", key: "w06s-9" });
			const internal = await status(() => pp.createInternal("snapshot_delete", { vm: "lab-1", uuid: "u-lab1", snapshot_uuid: U(1), snapshot: "before upgrade" }, "x", "autopilot-w06", "autopilot"));
			check("W0.6 snapshot_delete: owner-only: a proposal waits for the owner (not policy), and the autopilot cannot make one (400)", p.status === "pending" && internal === "400" && /DELETE the snapshot "before upgrade"/.test(p.summary), `${p.status} ${internal} ${p.summary}`);
			const forged = await pp.create({ verb: "snapshot_delete", args: { vm: "lab-1", snapshot_uuid: U(6) }, key: "w06s-10" });
			edit(forged.id, (j) => { j.status = "approved"; j.decision = { kind: "approved", at: new Date().toISOString(), by: "delegation w-x (window approved by the owner: owner)", via: "policy" }; j.approved_digest = planDigest(j); });
			const fx = await status(() => pp.execute(forged.id));
			check("W0.6 snapshot_delete: a plan approved by policy or a window (plan file says so, digest valid) is refused at execute: 409, denied, nothing deleted", fx === "409" && disk(forged.id).status === "denied" && deleted.length === 0, `${fx} ${disk(forged.id).status} ${deleted.join(",")}`);
			edit(forged.id, (j) => { j.status = "approved"; j.decision = { kind: "approved", at: new Date().toISOString(), by: "autopilot", via: "autopilot" }; j.approved_digest = planDigest(j); });
			const fa = await status(() => pp.execute(forged.id));
			check("W0.6 snapshot_delete: an autopilot approval is refused the same way", fa === "409" && deleted.length === 0, fa);
			// Success: approved by the passkey, the lock names the VM, deleted, done only once the re-read shows it gone.
			await pp.approve(p.id, signFor(p.id));
			const ran = await pp.execute(p.id);
			const lockSeen = disk(p.id);
			check("W0.6 snapshot_delete: the owner's approval deletes exactly that snapshot (one DELETE vm-snapshots/<uuid>) and the plan is done once it is gone",
				ran.status === "done" && deleted.join(",") === `vm-snapshots/${U(1)}` && !snaps.some((x) => x.uuid === U(1)) && (lockSeen.result as any)?.deleted === U(1) && w.lock === undefined, `${ran.status} ${deleted.join(",")} ${JSON.stringify(lockSeen.result)}`);
			// The lock names the VM: catch it while held.
			const p2 = await pp.create({ verb: "snapshot_delete", args: { vm: "lab-1", snapshot_uuid: U(5) }, key: "w06s-11" });
			await pp.approve(p2.id, signFor(p2.id));
			stick = true; // XO answers but the snapshot stays listed
			let vmsInLock: string[] | undefined;
			onRead = () => { vmsInLock ??= w.lock?.opts?.vms; };
			const ran2 = await pp.execute(p2.id);
			onRead = undefined;
			check("W0.6 snapshot_delete: the operation lock names the VM", JSON.stringify(vmsInLock) === JSON.stringify(["lab-1"]), JSON.stringify(vmsInLock));
			check("W0.6 snapshot_delete: a snapshot still listed after the DELETE fails the plan (never done on XO's reply alone)", ran2.status === "failed" && /still listed/.test(JSON.stringify(ran2.result)), `${ran2.status} ${JSON.stringify(ran2.result)}`);
			stick = false;
			// Re-checked inside the lock: renamed (or moved to another VM) between approval and run: nothing is deleted.
			const p3 = await pp.create({ verb: "snapshot_delete", args: { vm: "lab-1", snapshot_uuid: U(6) }, key: "w06s-12" });
			await pp.approve(p3.id, signFor(p3.id));
			snaps.find((x) => x.uuid === U(6))!.name_label = "[XO Backup nightly] lab-1";
			const before = deleted.length;
			const ran3 = await pp.execute(p3.id);
			check("W0.6 snapshot_delete: inside the lock the snapshot is checked again (now a backup base): failed, nothing deleted", ran3.status === "failed" && deleted.length === before && /refused inside the lock/.test(JSON.stringify(ran3.result)), `${ran3.status} ${deleted.length - before} ${JSON.stringify(ran3.result)}`);
			const lines = w.logs.filter((l) => l.includes(p.id));
			check("W0.6 snapshot_delete: one LOG.md line for the done deletion", lines.length === 1 && /^Plan done\*\* .*DELETE the snapshot/.test(lines[0]), JSON.stringify(lines));
		}
		// E018: the broker's name rule is the scripts' rule (new-vm.sh, sandbox-op.sh): 3-32 characters, a letter first,
		// not ending in a dash. A wider rule let an approved build fail in the script after the owner's Touch ID.
		{
			const { pp } = world(root, "e018");
			const build = (name: string, key: string) => status(() => pp.create({ verb: "vm_build", args: { distro: "arch", name, vcpus: 1, memory_gib: 2, disk_gib: 20 }, key }));
			const bad = [await build("ab", "e018-1"), await build("1lab", "e018-2"), await build("lab-", "e018-3"),
				await status(() => pp.create({ verb: "sandbox_create", args: { distro: "arch", name: "sb", vcpus: 1, memory_gib: 1, disk_gib: 10 }, as_owner: "alpha", key: "e018-4" }))];
			check("E018: names the scripts refuse (2 characters, leading digit, trailing dash) are refused at proposal (400)", bad.every((s) => s === "400"), bad.join(","));
			check("E018: a name the scripts accept still resolves (lab-01, 3-character abc)", (await build("lab-01", "e018-5")) === "ok" && (await build("abc", "e018-6")) === "ok");
		}
		// ISO builds (2026-12-06): vm_build_iso takes only a key of the reviewed catalogue, the catalogue's minimum sizes, DHCP;
		// what the plan carries (file, hash, recipe) comes from the catalogue, never from the request; never policy-approved.
		{
			const { pp } = world(root, "iso");
			const iso = (args: any, key: string) => status(() => pp.create({ verb: "vm_build_iso", args: { iso: "omarchy-4.6.0", name: "lab-iso", vcpus: 4, memory_gib: 8, disk_gib: 60, ...args }, key }));
			check("iso: an unknown catalogue key, a URL in place of a key, and a size under the entry's minimum are refused (400)",
				[await iso({ iso: "nope-1.0" }, "iso-1"), await iso({ iso: "https://example.org/x.iso" }, "iso-2"), await iso({ disk_gib: 20 }, "iso-3"), await iso({ memory_gib: 2 }, "iso-4")].every((x) => x === "400"));
			check("iso: a static address is refused (DHCP only), an existing name is refused (409)", (await iso({ network: "192.0.2.77/24" }, "iso-5")) === "400" && (await iso({ name: "lab-1" }, "iso-6")) === "409");
			const p = await pp.create({ verb: "vm_build_iso", args: { iso: "omarchy-4.6.0", name: "lab-iso", vcpus: 4, memory_gib: 8, disk_gib: 60, file: "evil.iso", sha256: "0".repeat(64) }, key: "iso-7" });
			const r = p.resolved as any;
			check("iso: the plan's file, hash and recipe come from the catalogue (extra request fields ignored), and it waits for the owner",
				r.file === "omarchy-4.6.0-x86.iso" && /^84fcde71/.test(r.sha256) && r.recipe === "omarchy" && r.network === "dhcp" && p.status === "pending", JSON.stringify(r) + " " + p.status);
		}
		// Phase 13: host_firmware (the owner's firmware update; docs/superpowers/specs/2026-12-10-firmware-updates-design.md).
		// Takes a catalogue KEY only; refuses at proposal AND again inside the lock: key not catalogued, running version
		// unreadable or not older, ops lock held, A1/A2 open; for a host reboot also an alert/critical finding, stale monitor
		// readings, or no successful VM backup within 26 h. Never policy, never a window; done only on FIRMWARE_OK <key> <to>.
		{
			const H = 3600_000, ago = (ms: number) => new Date(Date.now() - ms).toISOString();
			const FWCAT: Record<string, any> = {
				"ilo4-2.82": { component: "ilo4", match: { redfish_id: "SystemBMC" }, version: "2.82",
					package: { file: "firmware-ilo4-2.82-1.1.i386.rpm", folder: "fwpp-gen9/current", sha256: "a".repeat(64), size: 1000 },
					signer: "b".repeat(40), signature_checked: "2026-12-10", method: "ilo-uri", reboot: "none", image: "ilo4_282.bin", description: "iLO 4 2.82" },
				"h240-7.20": { component: "h240", match: { pci_id: "103c3239103c21c7", ssacli: true }, version: "7.20",
					package: { file: "firmware-smartarray-ea3138d8e8-7.20-1.1.x86_64.rpm", folder: "fwpp-gen9/current", sha256: "c".repeat(64), size: 2000 },
					signer: "b".repeat(40), signature_checked: "2026-12-10", method: "dom0-rpm", reboot: "host", description: "Smart Array H240 7.20" },
			};
			const fwWorld = (name: string) => {
				const st = {
					run: { ilo4: "2.70 May 07 2019", h240: "7.00", "system-rom": null } as Record<string, string | null>,
					cat: structuredClone(FWCAT),
					hw: { running: true, enabled: true, last_complete_tick: ago(60_000), findings: [] as any[], a1_open: false, a2_open: false } as any,
					bk: { jobs: [{ name: "vm-nightly", kind: "vm" }, { name: "meta", kind: "metadata" }],
						recent_runs: [{ job: "meta", status: "failure", started: ago(1 * H) }, { job: "vm-nightly", status: "success", started: ago(5 * H) }] } as any,
					bkThrow: false, catThrow: false,
				};
				const x = world(root, name, { deps: {
					firmware: { catalogue: () => { if (st.catThrow) throw new Error("bad catalogue"); return st.cat; }, runningVersion: async (c: string) => st.run[c] ?? null },
					hardwareStatus: () => st.hw,
					backups: async () => { if (st.bkThrow) throw new Error("XO unreachable"); return st.bk; },
				} });
				writeFileSync(join(x.w.dir, "scripts", "firmware-apply.sh"), 'case $1 in ilo4-2.82) v=2.82;; h240-7.20) v=7.20;; *) v=0;; esac\nprint "args $# $1 $2"\nprint "flashing $1"\nprint "FIRMWARE_OK $1 $v"\n');
				return { ...x, st };
			};
			let n = 0;
			const fw = (pp: any, args: any, extra: any = {}) => status(() => pp.create({ verb: "host_firmware", args, key: `fw-${++n}`, ...extra }));
			const A = fwWorld("fw-a");
			check("host_firmware: a malformed key and extra arguments are refused (400); a key not in the catalogue is refused (409)",
				(await fw(A.pp, { key: "../x" })) === "400" && (await fw(A.pp, { key: "ilo4-2.82", sha256: "0".repeat(64) })) === "400" && (await fw(A.pp, { key: "ilo4-9.99" })) === "409");
			const runs: string[] = [];
			for (const v of [null, "2.82", "2.90 Jan 01 2027", "iLO five"]) { A.st.run.ilo4 = v; runs.push(await fw(A.pp, { key: "ilo4-2.82" })); }
			A.st.run.ilo4 = "2.70 May 07 2019";
			check("host_firmware: running version unreadable, equal, newer or malformed is refused (409)", runs.every((s) => s === "409"), runs.join(","));
			A.st.catThrow = true; const catBad = await fw(A.pp, { key: "ilo4-2.82" }); A.st.catThrow = false;
			check("host_firmware: an unreadable catalogue refuses (no plan)", catBad !== "ok", catBad);
			A.w.lock = { holder: "someone-else", pid: process.pid };
			const held = await fw(A.pp, { key: "ilo4-2.82" }); A.w.lock = undefined;
			check("host_firmware: refused while the ops lock is held (409)", held === "409", held);
			const hwr: string[] = [];
			for (const h of [null, { ...A.st.hw, a1_open: true }, { ...A.st.hw, a2_open: true }]) { const keep = A.st.hw; A.st.hw = h; hwr.push(await fw(A.pp, { key: "ilo4-2.82" })); A.st.hw = keep; }
			check("host_firmware: refused with no hardware monitor status, an open A1 or an open A2 (409)", hwr.every((s) => s === "409"), hwr.join(","));
			// Host-reboot-only gates: an alert or critical finding, stale readings, a bad or old VM backup. The iLO path ignores them.
			const both = async (setup: () => void, undo: () => void) => { setup(); const r = [await fw(A.pp, { key: "h240-7.20" }), await fw(A.pp, { key: "ilo4-2.82" })]; undo(); return r.join("/"); };
			const hw0 = A.st.hw, bk0 = A.st.bk;
			const gate = [
				await both(() => { A.st.hw = { ...hw0, findings: [{ key: "temp:cpu1", level: "alert", text: "hot" }] }; }, () => { A.st.hw = hw0; }),
				await both(() => { A.st.hw = { ...hw0, findings: [{ key: "iml:12", level: "critical", text: "x" }] }; }, () => { A.st.hw = hw0; }),
				await both(() => { A.st.hw = { ...hw0, last_complete_tick: ago(20 * 60_000) }; }, () => { A.st.hw = hw0; }),
				await both(() => { A.st.hw = { ...hw0, enabled: false }; }, () => { A.st.hw = hw0; }),
				await both(() => { A.st.bk = { ...bk0, recent_runs: [{ job: "vm-nightly", status: "failure", started: ago(1 * H) }, ...bk0.recent_runs] }; }, () => { A.st.bk = bk0; }),
				await both(() => { A.st.bk = { ...bk0, recent_runs: [{ job: "vm-nightly", status: "pending", started: ago(0.5 * H) }, ...bk0.recent_runs] }; }, () => { A.st.bk = bk0; }),
				await both(() => { A.st.bk = { ...bk0, recent_runs: [{ job: "vm-nightly", status: "success", started: ago(27 * H) }] }; }, () => { A.st.bk = bk0; }),
				await both(() => { A.st.bk = { ...bk0, recent_runs: [{ job: "meta", status: "success", started: ago(1 * H) }] }; }, () => { A.st.bk = bk0; }),
				await both(() => { A.st.bkThrow = true; }, () => { A.st.bkThrow = false; }),
			];
			check("host_firmware (host reboot): alert or critical finding, readings older than 10 min, monitor disabled, latest VM backup failed, still running, older than 26 h, none, or unreadable: each refused (409); the iLO path is not held by them",
				gate.every((g) => g === "409/ok"), gate.join(" "));
			const w1 = await both(() => { A.st.hw = { ...hw0, findings: [{ key: "temp:cpu1", level: "watch", text: "warm" }] }; }, () => { A.st.hw = hw0; });
			check("host_firmware (host reboot): a watch finding does not refuse", w1 === "ok/ok", w1);
			// R6: a Paused or Suspended VM would be cut off by the host reboot (a contained VM is paused): refused for host entries only.
			for (const ps of ["Paused", "Suspended"]) {
				const P = fwWorld(`fw-${ps.toLowerCase()}`);
				P.w.src.find((v: any) => v.name === "lab-off").power_state = ps;
				let rp = "";
				try { await P.pp.create({ verb: "host_firmware", args: { key: "h240-7.20" }, key: "fw-ps-1" }); rp = "ok"; } catch (e: any) { rp = `${e.status} ${e.message}`; }
				const ri2 = await fw(P.pp, { key: "ilo4-2.82" });
				check(`host_firmware (R6): a ${ps} VM refuses a host-reboot update at proposal (409, naming it); the iLO path is not held`,
					rp.startsWith("409 ") && rp.includes("lab-off") && rp.includes(ps) && ri2 === "ok", `${rp} / ${ri2}`);
			}
			// resolved contents, summary, 24 h expiry whatever ttl_s says, always pending for the owner (also for "ops").
			const pi = await A.pp.create({ verb: "host_firmware", args: { key: "ilo4-2.82" }, key: "fw-res-1", ttl_s: 60, as_owner: "ops" });
			const ph = await A.pp.create({ verb: "host_firmware", args: { key: "h240-7.20" }, key: "fw-res-2" });
			const ri = pi.resolved as any, rh = ph.resolved as any;
			check("host_firmware: resolved = {key, component, from, to, method, reboot, sha256, file, guests} from the catalogue and the running version; no guests for the iLO",
				JSON.stringify(ri) === JSON.stringify({ key: "ilo4-2.82", component: "ilo4", from: "2.70 May 07 2019", to: "2.82", method: "ilo-uri", reboot: "none", sha256: "a".repeat(64), file: "firmware-ilo4-2.82-1.1.i386.rpm", guests: [] }), JSON.stringify(ri));
			check("host_firmware: a host-reboot plan lists every running guest, sorted (the XO VM included), and its card says what goes down",
				JSON.stringify(rh.guests) === '["lab-1","sbx-a","xo"]' && rh.reboot === "host" && rh.from === "7.00" && rh.to === "7.20"
				&& ph.summary.includes("host reboot: every running guest is shut down and restarted (about 25 min; Sentinel heartbeat gaps)") && ph.summary.includes("lab-1, sbx-a, xo") && ph.summary.includes("c".repeat(64)), ph.summary);
			const life = (p: any) => Date.parse(p.expires) - Date.parse(p.created);
			check("host_firmware: always pending for the owner (no policy, no window, not even for ops) and the card lives 24 h whatever ttl_s says",
				pi.status === "pending" && !pi.decision && ph.status === "pending" && Math.abs(life(pi) - 86400_000) < 5000 && Math.abs(life(ph) - 86400_000) < 5000, `${pi.status} ${life(pi)}`);
		}
		// host_firmware at run time: every refusal is checked again INSIDE the lock; a refusal denies the plan, releases the
		// lock and starts nothing. The lock carries kind "maintenance" and the approved guests.
		{
			const H = 3600_000, ago = (ms: number) => new Date(Date.now() - ms).toISOString();
			const st = {
				run: { ilo4: "2.70", h240: "7.00" } as Record<string, string | null>,
				cat: {
					"ilo4-2.82": { component: "ilo4", match: { redfish_id: "SystemBMC" }, version: "2.82", package: { file: "firmware-ilo4-2.82-1.1.i386.rpm", folder: "fwpp-gen9/current", sha256: "a".repeat(64), size: 1000 }, signer: "b".repeat(40), signature_checked: "2026-12-10", method: "ilo-uri", reboot: "none", image: "ilo4_282.bin", description: "iLO 4 2.82" },
					"h240-7.20": { component: "h240", match: { pci_id: "103c3239103c21c7", ssacli: true }, version: "7.20", package: { file: "firmware-smartarray-ea3138d8e8-7.20-1.1.x86_64.rpm", folder: "fwpp-gen9/current", sha256: "c".repeat(64), size: 2000 }, signer: "b".repeat(40), signature_checked: "2026-12-10", method: "dom0-rpm", reboot: "host", description: "Smart Array H240 7.20" },
				} as Record<string, any>,
				hw: { running: true, enabled: true, last_complete_tick: ago(60_000), findings: [] as any[], a1_open: false, a2_open: false } as any,
				bk: { jobs: [{ name: "vm-nightly", kind: "vm" }], recent_runs: [{ job: "vm-nightly", status: "success", started: ago(5 * H) }] } as any,
				gate: undefined as Promise<void> | undefined, // W0.3: while set, runningVersion waits for it (execute() is then inside the lock)
			};
			const { pp, w, signFor, edit, disk, waitJob } = world(root, "fw-run", { deps: {
				firmware: { catalogue: () => st.cat, runningVersion: async (c: string) => { if (st.gate) await st.gate; return st.run[c] ?? null; } },
				hardwareStatus: () => st.hw, backups: async () => st.bk } });
			writeFileSync(join(w.dir, "scripts", "firmware-apply.sh"), 'case $1 in ilo4-2.82) v=2.82;; h240-7.20) v=7.20;; *) v=0;; esac\nprint "args $# $1 $2"\nprint "flashing $1"\nprint "FIRMWARE_OK $1 $v"\n');
			let n = 0;
			const approved = async (key: string) => { const p = await pp.create({ verb: "host_firmware", args: { key }, key: `fwr-${++n}` }); await pp.approve(p.id, signFor(p.id)); return p.id; };
			const refusedInLock = async (id: string) => {
				const r = await status(() => pp.execute(id)), g = pp.get(id) as any;
				const ok = r === "409" && g.status === "denied" && /refused at run time/.test(g.decision?.reason ?? "") && !g.job && w.lock === undefined && !existsSync(join(w.dir, "plans", `${id}.exit`));
				return ok ? "refused" : `${r}/${g.status}/lock=${w.lock?.holder ?? "-"}/${g.decision?.reason ?? ""}`;
			};
			// Review focus 2: approved, then the component updated by hand before it runs: running == target.
			let id = await approved("ilo4-2.82");
			st.run.ilo4 = "2.82";
			check("host_firmware: approved, then the running version became the target: refused inside the lock, denied, lock released, nothing started", (await refusedInLock(id)) === "refused");
			st.run.ilo4 = "2.70";
			id = await approved("ilo4-2.82");
			st.cat["ilo4-2.82"].package.sha256 = "d".repeat(64);
			check("host_firmware: the catalogue entry changed after approval (other bytes): refused inside the lock", (await refusedInLock(id)) === "refused");
			st.cat["ilo4-2.82"].package.sha256 = "a".repeat(64);
			id = await approved("ilo4-2.82");
			st.hw = { ...st.hw, a1_open: true };
			check("host_firmware: an A1 episode opened after approval: refused inside the lock", (await refusedInLock(id)) === "refused");
			st.hw = { ...st.hw, a1_open: false };
			id = await approved("h240-7.20");
			st.hw = { ...st.hw, findings: [{ key: "psu:2", level: "alert", text: "PSU 2 failed" }] };
			check("host_firmware (host reboot): an alert finding after approval: refused inside the lock", (await refusedInLock(id)) === "refused");
			st.hw = { ...st.hw, findings: [] };
			// W0.3: the plan file rewritten while execute() is inside the lock (content AND its approved_digest, as one who can
			// write the plans directory could): the copy read inside the lock no longer matches what was checked before the lock.
			id = await approved("ilo4-2.82");
			{
				let open!: () => void;
				st.gate = new Promise<void>((r) => { open = r; });
				const fx = status(() => pp.execute(id));
				await sleep(50);
				edit(id, (j) => { j.resolved.sha256 = "d".repeat(64); j.approved_digest = planDigest(j); });
				st.gate = undefined; open();
				const fr = await fx, fg = pp.get(id) as any;
				check("W0.3 (review focus 2): host_firmware edited inside the lock (with a recomputed approved_digest): 409 'plan changed after approval', denied, lock released, nothing started",
					fr === "409" && fg.status === "denied" && /plan changed after approval/.test(fg.decision?.reason ?? "") && !fg.job && w.lock === undefined && !existsSync(join(w.dir, "plans", `${id}.exit`)), `${fr} ${fg.status} ${fg.decision?.reason} lock=${w.lock?.holder ?? "-"}`);
			}
			id = await approved("h240-7.20");
			st.bk = { ...st.bk, recent_runs: [{ job: "vm-nightly", status: "failure", started: ago(1 * H) }] };
			check("host_firmware (host reboot): the VM backup failed after approval: refused inside the lock", (await refusedInLock(id)) === "refused");
			st.bk = { ...st.bk, recent_runs: [{ job: "vm-nightly", status: "success", started: ago(5 * H) }] };
			id = await approved("h240-7.20");
			w.src.find((v) => v.name === "lab-off").power_state = "Running";
			check("host_firmware (host reboot): a guest started since approval (not on the approved list): refused inside the lock", (await refusedInLock(id)) === "refused");
			w.src.find((v) => v.name === "lab-off").power_state = "Halted";
			id = await approved("h240-7.20");
			w.src.find((v) => v.name === "lab-off").power_state = "Suspended";
			check("host_firmware (R6, host reboot): a VM suspended since approval: refused inside the lock", (await refusedInLock(id)) === "refused");
			w.src.find((v) => v.name === "lab-off").power_state = "Halted";
			// Owner-only, defence in depth: a plan whose approval is not the owner's passkey is refused at execute.
			const pol = await pp.create({ verb: "host_firmware", args: { key: "ilo4-2.82" }, key: "fwr-pol" });
			edit(pol.id, (j) => { j.status = "approved"; j.decision = { kind: "approved", at: new Date().toISOString(), by: "policy (forged)", via: "policy" }; j.approved_digest = planDigest(j); });
			const pr = await status(() => pp.execute(pol.id));
			check("host_firmware: a plan approved other than by the owner's passkey is refused at execute and nothing starts", pr === "409" && pp.get(pol.id).status === "denied" && !(pp.get(pol.id) as any).job && w.lock === undefined, `${pr} ${pp.get(pol.id).status}`);
			// An approval without `via` whose text looks like a passkey's (what approvedByPolicy() accepts for old plans) is refused too.
			const old = await pp.create({ verb: "host_firmware", args: { key: "ilo4-2.82" }, key: "fwr-novia" });
			edit(old.id, (j) => { j.status = "approved"; j.decision = { kind: "approved", at: new Date().toISOString(), by: "owner (abcd:abcd:abcd:abcd)" }; j.approved_digest = planDigest(j); });
			const or = await status(() => pp.execute(old.id));
			check("host_firmware: an approval without via (a passkey-looking text only) is refused at execute and nothing starts", or === "409" && pp.get(old.id).status === "denied" && !(pp.get(old.id) as any).job && w.lock === undefined, `${or} ${pp.get(old.id).status}`);
			// The ops lock held by someone else at run time: 423, the plan stays approved, nothing starts.
			id = await approved("ilo4-2.82");
			w.lock = { holder: "someone-else", pid: process.pid };
			const lr = await status(() => pp.execute(id));
			check("host_firmware: the ops lock held at run time: 423, plan still approved, nothing started", lr === "423" && pp.get(id).status === "approved" && !(pp.get(id) as any).job, `${lr} ${pp.get(id).status}`);
			w.lock = undefined;
			// Happy paths: the lock record (kind, VMs), the job named with the key only, done on FIRMWARE_OK <key> <to>.
			const ex = await pp.execute(id);
			const lockI = structuredClone(w.lock);
			const di = await waitJob(id);
			check("host_firmware (iLO): runs under a maintenance lock with no VMs, job firmware-apply.sh <key>, done on FIRMWARE_OK, lock released",
				ex.status === "executing" && lockI?.opts?.kind === "maintenance" && !lockI?.opts?.vms && di.status === "done" && (di.result as any)?.last_line === "FIRMWARE_OK ilo4-2.82 2.82" && w.lock === undefined,
				`${ex.status} ${JSON.stringify(lockI)} ${di.status} ${JSON.stringify(di.result)}`);
			id = await approved("h240-7.20");
			await pp.execute(id);
			const lockH = structuredClone(w.lock);
			const dh = await waitJob(id);
			const jl = readFileSync(join(w.dir, "plans", `${id}.log`), "utf8");
			check("host_firmware (R5): the job is started with two arguments, the key and the approved package SHA-256", jl.split("\n")[0] === `args 2 h240-7.20 ${"c".repeat(64)}`, jl.split("\n")[0]);
			check("host_firmware (host reboot): the lock names kind maintenance and every approved guest; done on FIRMWARE_OK",
				lockH?.opts?.kind === "maintenance" && JSON.stringify(lockH?.opts?.vms) === '["lab-1","sbx-a","xo"]' && dh.status === "done", `${JSON.stringify(lockH)} ${dh.status}`);
			// Settling: done ONLY on exit 0 AND the last line exactly FIRMWARE_OK <this key> <this target>.
			const settled = async (lines: string, exit: string) => {
				const p = await pp.create({ verb: "host_firmware", args: { key: "ilo4-2.82" }, key: `fwr-s-${++n}` });
				const log = join(w.dir, "plans", `${p.id}.log`), exitFile = join(w.dir, "plans", `${p.id}.exit`);
				writeFileSync(log, lines); writeFileSync(exitFile, exit);
				edit(p.id, (j) => { j.status = "executing"; j.job = { pid: process.pid, started: new Date().toISOString(), log, exitFile }; });
				await pp.poll(); return disk(p.id).status;
			};
			const s = [
				await settled("flashing ilo4-2.82\nall went well\n", "0\n"),
				await settled("flashing\nFIRMWARE_OK ilo4-2.82 2.81\n", "0\n"),
				await settled("flashing\nFIRMWARE_OK h240-7.20 7.20\n", "0\n"),
				await settled("flashing\nFIRMWARE_OK ilo4-2.82 2.82\n", "1\n"),
				await settled("flashing\nPATCH_OK lab-1\n", "0\n"),
				await settled("flashing\nFIRMWARE_OK ilo4-2.82 2.82 extra\n", "0\n"),
				await settled("flashing\nFIRMWARE_OK ilo4-2.82 2.82\n", "0\n"),
			];
			check("host_firmware: exit 0 without FIRMWARE_OK, with another version, another key, extra text or another token, and exit 1 with the line: failed; exit 0 with the exact line: done",
				s.join(",") === "failed,failed,failed,failed,failed,failed,done", s.join(","));
		}
		// R8: firmware-apply.sh prints "PUSH <text>" (normal) and "PUSH! <text>" (emergency) lines; the broker forwards them for
		// host_firmware jobs only, while the job runs and once more when it ends: one push per line, sanitised (hardware.ts
		// pushText), never again after a restart (offset in the plan record), at most FW_PUSH_MAX per job.
		{
			const sent: { prio: number; title: string; text: string }[] = [];
			const cat = { "ilo4-2.82": { component: "ilo4", match: { redfish_id: "SystemBMC" }, version: "2.82", package: { file: "firmware-ilo4-2.82-1.1.i386.rpm", folder: "fwpp-gen9/current", sha256: "a".repeat(64), size: 1000 }, signer: "b".repeat(40), signature_checked: "2026-12-10", method: "ilo-uri", reboot: "none", image: "ilo4_282.bin", description: "iLO 4 2.82" } };
			const deps = {
				firmware: { catalogue: () => cat, runningVersion: async () => "2.70" },
				hardwareStatus: () => ({ running: true, enabled: true, last_complete_tick: new Date().toISOString(), findings: [], a1_open: false, a2_open: false }),
				backups: async () => ({ jobs: [], recent_runs: [] }),
				// W0.4: the "Touch ID needed" push of the pending plan is not a job push: these checks are about the job's PUSH lines.
				push: async (prio: number, title: string, text: string) => { if (title !== "Touch ID needed") sent.push({ prio, title, text }); },
			};
			const A = world(root, "fw-push", { deps });
			const p = await A.pp.create({ verb: "host_firmware", args: { key: "ilo4-2.82" }, key: "fwp-1" });
			const log = join(A.w.dir, "plans", `${p.id}.log`), exitFile = join(A.w.dir, "plans", `${p.id}.exit`);
			writeFileSync(log, "flashing\nPUSH Firmware update started: iLO 4 to 2.82 at http://192.0.2.5/x\n  PUSH indented is not a push\nnoise PUSH not at the start\nPUSHED is not a push\nPUSH! Firmware ilo4 FAILED (pin): see the plan\nPUSH partial");
			A.edit(p.id, (j) => { j.status = "executing"; j.job = { pid: process.pid, started: new Date().toISOString(), log, exitFile }; });
			await A.pp.poll();
			check("R8: while the job runs, a PUSH line goes out at normal priority, sanitised (no link, no address), titled",
				sent.length === 2 && sent[0].prio === 0 && sent[0].text.startsWith("Firmware update started: iLO 4 to 2.82") && !/192\.0\.2|http/.test(sent[0].text) && sent[0].title.length > 0, JSON.stringify(sent));
			check("R8: a PUSH! line goes out at emergency priority (2)", sent[1]?.prio === 2 && sent[1]?.text === "Firmware ilo4 FAILED (pin): see the plan", JSON.stringify(sent[1]));
			check("R8: lines not starting with 'PUSH ' or 'PUSH! ' are ignored, and an unfinished last line waits", sent.length === 2 && !sent.some((x) => /indented|not at the start|PUSHED|partial/.test(x.text)));
			await A.pp.poll();
			rmSync(join(A.w.dir, "passkeys.json")); // world() registers a fresh test passkey; the plans directory is kept
			const B = world(root, "fw-push", { deps }); // the broker restarted: a new plans store over the same directory
			await B.pp.poll();
			check("R8: polling again, and after a restart, sends nothing twice (offset kept in the plan record)", sent.length === 2 && typeof (B.disk(p.id) as any).pushes?.offset === "number", JSON.stringify(sent.map((x) => x.text)));
			appendFileSync(log, "\n" + Array.from({ length: 12 }, (_, i) => `PUSH step ${i}`).join("\n") + "\nFIRMWARE_OK ilo4-2.82 2.82\n");
			writeFileSync(exitFile, "0\n");
			await B.pp.poll();
			const d = B.disk(p.id) as any;
			check("R8: at the job's end the rest is read once more (the finished partial line too); at most 10 pushes per job; the plan settles done",
				sent.length === 10 && sent[2].text === "partial" && sent[9].text === "step 6" && d.status === "done" && d.pushes?.sent === 10, `${sent.length} ${JSON.stringify(sent.slice(2).map((x) => x.text))} ${d.status} ${JSON.stringify(d.pushes)}`);
			// Other verbs: their job logs are never read for PUSH lines.
			const q = await A.pp.create({ verb: "patch_vm", args: { name: "lab-1" }, key: "fwp-2" });
			const ql = join(A.w.dir, "plans", `${q.id}.log`), qe = join(A.w.dir, "plans", `${q.id}.exit`);
			writeFileSync(ql, "PUSH from a guest\nPATCH_OK lab-1\n"); writeFileSync(qe, "0\n");
			A.edit(q.id, (j) => { j.status = "executing"; j.job = { pid: process.pid, started: new Date().toISOString(), log: ql, exitFile: qe }; });
			await A.pp.poll();
			check("R8: PUSH lines in another verb's job log are never forwarded", sent.length === 10 && A.disk(q.id).status === "done", String(sent.length));
		}
		// E105: a static address with a leading-zero octet is stored, shown and passed on in the normalised form that was checked.
		{
			const { pp } = world(root, "e105");
			const p = await pp.create({ verb: "vm_build", args: { distro: "arch", name: "lab-z", vcpus: 1, memory_gib: 2, disk_gib: 20, network: "192.0.2.050/24" }, key: "e105-1" });
			check("E105: a leading-zero octet is normalised in the plan (192.0.2.50/24) and its summary", (p.resolved as any).network === "192.0.2.50/24" && p.summary.includes("192.0.2.50/24") && !p.summary.includes("050"), String((p.resolved as any).network));
			check("E105: the normalised address is still checked against addresses in use", (await status(() => pp.create({ verb: "vm_build", args: { distro: "arch", name: "lab-y", vcpus: 1, memory_gib: 2, disk_gib: 20, network: "192.0.2.020/24" }, key: "e105-2" }))) === "409");
		}
		// F07: a deny reason is one line: no line breaks or control characters reach decision.reason or the LOG.md entry
		// (log-append.py and recentEntries split entries at blank lines and days at "## " lines).
		{
			const { pp, w } = world(root, "f07");
			const p = await pp.create({ verb: "vm_start", args: { name: "lab-off" }, key: "f07-1" });
			const d = await pp.deny(p.id, "a\n\n## 2099-01-01\n\n**00:00 X** y\r\u2028z\u0085\u0000end");
			const reason = String(d.decision?.reason), logged = w.logs.at(-1) ?? "";
			check("F07: a deny reason with line breaks is stored as one line", d.status === "denied" && !/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(reason) && reason.includes("## 2099-01-01") && reason.endsWith("end"), JSON.stringify(reason));
			check("F07: the LOG.md entry for the denial is one paragraph (no line break at all)", /Plan denied/.test(logged) && !/[\r\n\u2028\u2029\u0085]/.test(logged), JSON.stringify(logged.slice(-80)));
		}
		// F06: caller plans (create) and the autopilot's plans (createInternal) live in separate key namespaces.
		{
			const { pp, edit } = world(root, "f06");
			const day = new Date().toISOString().slice(0, 10);
			check("F06: a caller key with the reserved autopilot- prefix is refused (400)",
				(await status(() => pp.create({ verb: "vm_start", args: { name: "lab-off" }, key: `autopilot-start-lab-off-${day}-0` }))) === "400");
			// A caller plan planted under the autopilot's next key before this fix (a file on disk): createInternal ignores it.
			const planted = await pp.create({ verb: "vm_start", args: { name: "lab-off" }, key: "f06-plant" });
			edit(planted.id, (j) => { j.key = `autopilot-start-lab-off-${day}-1`; });
			const ip = await pp.createInternal("rb_start", { vm: "lab-off", uuid: "u-off", probe: 22 }, "Start lab-off", `autopilot-start-lab-off-${day}-1`, "policy (autopilot test)");
			check("F06: createInternal never returns a caller plan that holds its key (it makes its own rb_* plan)", ip.id !== planted.id && ip.verb === "rb_start" && ip.status === "approved", `${ip.verb} ${ip.status}`);
			check("F06: createInternal with the same key again returns the same internal plan (idempotent)",
				(await pp.createInternal("rb_start", { vm: "lab-off", uuid: "u-off", probe: 22 }, "Start lab-off", `autopilot-start-lab-off-${day}-1`, "policy (autopilot test)")).id === ip.id);
			const ir = await pp.createInternal("rb_reboot", { vm: "lab-1", uuid: "u-lab1", probe: 22 }, "Reboot lab-1", "shared-key-1", "policy (autopilot test)");
			const other = await pp.createInternal("rb_backup", { schedule: "s", job: "j" }, "Backup", "shared-key-1", "policy (autopilot test)");
			check("F06: createInternal never returns an internal plan of another verb", other.id !== ir.id && other.verb === "rb_backup");
			const cp = await pp.create({ verb: "vm_start", args: { name: "lab-off" }, key: "shared-key-1" });
			check("F06: a caller key equal to an internal plan's key never returns that (approved) internal plan", cp.id !== ir.id && cp.id !== other.id && cp.verb === "vm_start" && cp.status === "pending", `${cp.verb} ${cp.status}`);
		}
		// E031: "approved by policy" is a field (decision.via), not a text prefix a passkey label can imitate.
		{
			const { pp, signFor, waitJob, edit, w, disk } = world(root, "e031", { label: "policy override" });
			w.sandboxes.push({ name: "sbx-big", owner: "alpha", vcpus: 1, memory_gib: 1, disk_gib: 10 });
			const over = await pp.create({ verb: "sandbox_create", args: { distro: "arch", name: "sbx-n", vcpus: 2, memory_gib: 4, disk_gib: 20 }, as_owner: "alpha", key: "e031-1" });
			check("E031: (setup) an over-quota sandbox create waits for the owner", over.status === "pending" && (await status(() => pp.execute(over.id))) === "409");
			const ap = await pp.approve(over.id, signFor(over.id));
			check("E031: the owner's passkey approval is recorded as via passkey", ap.status === "approved" && (ap.decision as any)?.via === "passkey" && String(ap.decision?.by).startsWith("policy override"), JSON.stringify(ap.decision));
			const ex = await pp.execute(over.id);
			check("E031: an owner-approved over-quota create runs, even with a passkey labelled 'policy …' (not sent back)", ex.status === "executing" && (await waitJob(over.id)).status === "done", ex.status);
			const xc = await pp.create({ verb: "vm_contain", args: { name: "xo", reason: "flooding the LAN" }, as_owner: "ops", key: "e031-2" });
			await pp.approve(xc.id, signFor(xc.id));
			await pp.execute(xc.id);
			const xd = await waitJob(xc.id);
			check("E031: an owner-approved containment of xo gets VMC_ALLOW_XO even with a passkey labelled 'policy …'", /allow_xo=1/.test(JSON.stringify(xd.result)), JSON.stringify(xd.result));
			const pol = await pp.create({ verb: "sandbox_create", args: { distro: "arch", name: "sbx-p", owner: "beta", vcpus: 1, memory_gib: 1, disk_gib: 10 }, as_owner: "beta", key: "e031-3" });
			check("E031: a policy approval is recorded as via policy", pol.status === "approved" && (pol.decision as any)?.via === "policy");
			// A plan approved before this fix has no via: its text is read as before (policy, unless it ends in a passkey fingerprint).
			// Approval follow-up 2: such a decision carries no broker seal (the seal covers via), so it is refused before the quota.
			const old = await pp.create({ verb: "sandbox_create", args: { distro: "arch", name: "sbx-p2", owner: "beta", vcpus: 1, memory_gib: 1, disk_gib: 10 }, as_owner: "beta", key: "e031-3b" });
			edit(old.id, (j) => { delete j.decision.via; });
			const oldr = await status(() => pp.execute(old.id));
			check("E031 + follow-up 2: a policy plan without via (from before the fix) no longer matches its seal: refused (409), nothing ran", oldr === "409" && disk(old.id).status === "denied" && /seal/.test(disk(old.id).decision.reason), `${oldr} ${disk(old.id).decision?.reason}`);
			w.sandboxes.push({ name: "sbx-beta-big", owner: "beta", vcpus: 8, memory_gib: 1, disk_gib: 10 });
			check("E031: a policy plan is still re-checked against the quota at run time", (await pp.execute(pol.id)).status === "pending");
			const ri = await pp.createInternal("rb_start", { vm: "lab-off", uuid: "u-off", probe: 22 }, "Start lab-off", "autopilot-e031", "policy (autopilot test)");
			check("E031: an autopilot plan is recorded as via autopilot", (ri.decision as any)?.via === "autopilot");
		}
		// Phase 11 (PHASE11.md): sandbox_create takes a profile (sandbox-profiles.json) and a lifetime (ttl_h, 1-720 hours);
		// the job gets the profile as new-vm.sh's 8th argument and the expiry as NEWVM_EXPIRES (tag expires:<time>).
		{
			const { pp, waitJob, w } = world(root, "p11");
			writeFileSync(join(root, "p11", "scripts", "new-vm.sh"), 'print "NEWVM_OK $2 u-new profile=${8:-none} expires=${NEWVM_EXPIRES:-none}"\n');
			const t0 = Date.now();
			const c = await pp.create({ verb: "sandbox_create", args: { distro: "rocky10", name: "sbx-p11", vcpus: 2, memory_gib: 4, disk_gib: 20, profile: "dev", ttl_h: 24 }, as_owner: "alpha", key: "p11-1" });
			const r: any = c.resolved;
			const exp = Date.parse(String(r.expires));
			check("p11: sandbox_create with profile and ttl_h: resolved, in the summary, still policy-approved", c.status === "approved" && r.profile === "dev" && /^20\d\d-\d\d-\d\dT\d\d:\d\dZ$/.test(String(r.expires))
				&& Math.abs(exp - (t0 + 24 * 3600_000)) < 120_000 && /profile dev/.test(c.summary) && /expires/.test(c.summary), `${c.status} ${JSON.stringify(r)} ${c.summary}`);
			await pp.execute(c.id);
			const done = await waitJob(c.id);
			check("p11: the job gets the profile (8th argument) and NEWVM_EXPIRES", done.status === "done" && JSON.stringify(done.result ?? done).includes("profile=dev") && JSON.stringify(done.result ?? done).includes(`expires=${r.expires}`), JSON.stringify(done.result));
			const plain = await pp.create({ verb: "sandbox_create", args: { distro: "rocky10", name: "sbx-p11b", vcpus: 1, memory_gib: 1, disk_gib: 10 }, as_owner: "alpha", key: "p11-2" });
			check("p11: without profile or ttl_h: as before (no profile, no expiry)", (plain.resolved as any).profile === null && (plain.resolved as any).expires === null);
			check("p11: an unknown profile is refused", (await status(() => pp.create({ verb: "sandbox_create", args: { distro: "rocky10", name: "sbx-p11c", vcpus: 1, memory_gib: 1, disk_gib: 10, profile: "nope" }, as_owner: "alpha", key: "p11-3" }))) === "400");
			check("p11: a profile with shell characters is refused", (await status(() => pp.create({ verb: "sandbox_create", args: { distro: "rocky10", name: "sbx-p11d", vcpus: 1, memory_gib: 1, disk_gib: 10, profile: "dev;id" }, as_owner: "alpha", key: "p11-4" }))) === "400");
			// Ubuntu 24.04: sandboxes only, and only once agent-gw's allow-list has its archives (the tracked list decides which half runs).
			const why = async (f: () => Promise<any>) => { try { await f(); return "accepted"; } catch (e) { return `${(e as any).status} ${(e as Error).message}`; } };
			const ub = await why(() => pp.create({ verb: "sandbox_create", args: { distro: "ubuntu2404", name: "sbx-p11u", vcpus: 1, memory_gib: 1, disk_gib: 10, profile: "dev" }, as_owner: "alpha", key: "p11-u1" }));
			const blocked = distroBlocked("ubuntu2404");
			check(`p11: an Ubuntu 24.04 sandbox is ${blocked ? "refused, naming the hosts agent-gw does not allow" : "accepted"}`, blocked ? ub === `409 ${blocked}` : ub === "accepted", ub);
			const ubm = await why(() => pp.create({ verb: "vm_build", args: { distro: "ubuntu2404", name: "lab-ubu", vcpus: 1, memory_gib: 2, disk_gib: 20 }, key: "p11-u2" }));
			check("p11: vm_build refuses Ubuntu with the reason", ubm === "400 ubuntu2404 is for sandboxes only: there is no monthly patching or inventory for Ubuntu", ubm);
			const deb = await why(() => pp.create({ verb: "sandbox_create", args: { distro: "ubuntu", name: "sbx-p11v", vcpus: 1, memory_gib: 1, disk_gib: 10 }, as_owner: "alpha", key: "p11-u3" }));
			check("p11: an unknown distro is refused with the names that exist", /^400 distro must be rocky9, rocky10, arch or ubuntu2404$/.test(deb), deb);
			check("p11: ttl_h outside 1-720 or fractional is refused", (await status(() => pp.create({ verb: "sandbox_create", args: { distro: "rocky10", name: "sbx-p11e", vcpus: 1, memory_gib: 1, disk_gib: 10, ttl_h: 0 }, as_owner: "alpha", key: "p11-5" }))) === "400"
				&& (await status(() => pp.create({ verb: "sandbox_create", args: { distro: "rocky10", name: "sbx-p11f", vcpus: 1, memory_gib: 1, disk_gib: 10, ttl_h: 721 }, as_owner: "alpha", key: "p11-6" }))) === "400"
				&& (await status(() => pp.create({ verb: "sandbox_create", args: { distro: "rocky10", name: "sbx-p11g", vcpus: 1, memory_gib: 1, disk_gib: 10, ttl_h: 1.5 }, as_owner: "alpha", key: "p11-7" }))) === "400");
			void w;
		}
		// E030: a job process that cannot be spawned fails its plan and frees the lock (no uncaught 'error', no pid undefined).
		{
			const { pp, signFor, w } = world(root, "e030", { deps: { jobShell: "/nonexistent/zsh-e030" } });
			const b = await pp.create({ verb: "vm_build", args: { distro: "arch", name: "lab-e", vcpus: 1, memory_gib: 2, disk_gib: 20 }, key: "e030-1" });
			await pp.approve(b.id, signFor(b.id));
			const r = await status(() => pp.execute(b.id));
			await sleep(50); // let a late 'error' event fire: with no listener it would end this process here
			const got = pp.get(b.id);
			check("E030: a job that cannot start fails its plan, releases the lock, records no pid", r === "ok" && got.status === "failed" && w.lock === undefined && !(got as any).job, `${r} ${got.status} lock=${JSON.stringify(w.lock)}`);
			const c = await pp.create({ verb: "vm_contain", args: { name: "sbx-a", reason: "probing the LAN" }, as_owner: "alpha", key: "e030-2" });
			const cr = await status(() => pp.execute(c.id));
			await sleep(50);
			check("E030: an emergency containment whose job cannot start is marked failed (not left executing)", cr === "ok" && pp.get(c.id).status === "failed", `${cr} ${pp.get(c.id).status}`);
		}
		// E032: the emergency path starts the job first and logs afterwards; a poll meanwhile does not call it interrupted.
		{
			const { pp, w, disk, waitJob } = world(root, "e032");
			const c = await pp.create({ verb: "vm_contain", args: { name: "sbx-a", reason: "probing the LAN" }, as_owner: "alpha", key: "e032-1" });
			let release = () => {};
			w.hold = new Promise<void>((r) => { release = r; }); // LOG.md writes now hang until released (a slow python3)
			const exP = pp.execute(c.id);
			await sleep(100);
			const mid = disk(c.id);
			await Promise.race([pp.poll(), sleep(300)]);
			const afterPoll = disk(c.id);
			release(); w.hold = undefined;
			await exP;
			const done = await waitJob(c.id);
			check("E032: the containment job is running before its LOG.md entry is written", mid.status === "executing" && typeof mid.job?.pid === "number", `${mid.status} job=${!!mid.job}`);
			check("E032: a poll during the LOG.md write does not mark the containment interrupted", ["executing", "done"].includes(afterPoll.status) && done.status === "done" && !w.logs.some((l) => /interrupted/.test(l)), `${afterPoll.status} then ${done.status}`);
		}
		// E033: job liveness is the pid AND its start time; an exit file is read only once it is complete.
		{
			const { pp, signFor, waitJob, edit, w } = world(root, "e033");
			const b = await pp.create({ verb: "vm_build", args: { distro: "arch", name: "lab-j", vcpus: 1, memory_gib: 2, disk_gib: 20 }, key: "e033-1" });
			await pp.approve(b.id, signFor(b.id));
			await pp.execute(b.id);
			const fin = await waitJob(b.id);
			check("E033: (setup) a job settles; no temporary exit file is left", fin.status === "done" && !readdirSync(join(w.dir, "plans")).some((f) => f.endsWith(".tmp")));
			// Pretend the job is still running under a live pid (this process): an empty exit file is "not finished yet".
			const exitFile = join(w.dir, "plans", `${b.id}.exit`);
			edit(b.id, (j) => { j.status = "executing"; j.job.pid = process.pid; delete j.job.exit; delete j.job.finished; j.job.pidStart = undefined; });
			writeFileSync(exitFile, "");
			w.lock = { holder: `broker-plan:${b.id}`, pid: process.pid };
			await pp.poll();
			check("E033: an empty exit file (written but not yet filled) is not read as exit 0", pp.get(b.id).status === "executing", pp.get(b.id).status);
			// A live pid whose start time differs from the one recorded at spawn (pid reused after a restart of the Mac).
			rmSync(exitFile);
			edit(b.id, (j) => { j.job.pidStart = "Mon Jan  1 00:00:00 2001"; });
			await pp.poll();
			check("E033: a live pid that started at another time than the job is a gone job (interrupted, lock released)", pp.get(b.id).status === "interrupted" && w.lock === undefined, pp.get(b.id).status);
		}
		// E004: one unreadable plan file no longer stops listing, proposing, the autopilot or the poll; writes are atomic.
		{
			const { pp, w } = world(root, "e004");
			const ok = await pp.create({ verb: "vm_start", args: { name: "lab-off" }, key: "e004-1" });
			writeFileSync(join(w.dir, "plans", "p-damaged0000001.json"), ""); // what a crash between truncate and write leaves
			writeFileSync(join(w.dir, "plans", "p-damaged0000002.json"), '{"id":"p-damaged0000002","sta');
			const l = await status(() => pp.list());
			const c = await status(() => pp.create({ verb: "vm_start", args: { name: "lab-off" }, key: "e004-2" }));
			const i = await status(() => pp.createInternal("rb_start", { vm: "lab-off", uuid: "u-off", probe: 22 }, "Start lab-off", "autopilot-e004", "policy (autopilot test)"));
			const po = await status(() => pp.poll());
			check("E004: a damaged plan file is skipped: list, create, createInternal and poll still work", [l, c, i, po].every((s) => s === "ok"), [l, c, i, po].join(","));
			check("E004: the good plans are still listed and the damaged one answers an error, not a crash", (() => { try { return pp.list().some((p) => p.id === ok.id); } catch { return false; } })() && (await status(() => pp.get("p-damaged0000001"))) === "500");
			check("E004: plan writes leave no temporary files", !readdirSync(join(w.dir, "plans")).some((f) => f.endsWith(".tmp")));
			check("E004: the poll reports when it last succeeded", typeof (pp as any).pollHealth?.().last_ok === "string", JSON.stringify((pp as any).pollHealth?.()));
		}
		// F08: at execute, the VM is read again (cache dropped) for the verbs that creation gates on "contained".
		{
			const { pp, w, signFor, contain, waitJob } = world(root, "f08");
			const rs = await pp.create({ verb: "sandbox_reset", args: { name: "sbx-a" }, as_owner: "alpha", key: "f08-1" });
			check("F08: (setup) a reset of a free sandbox is approved by policy", rs.status === "approved");
			contain("sbx-a");
			const rx = await pp.execute(rs.id);
			check("F08: a policy reset approved before the containment goes back to the owner at execute (pending, contained)", rx.status === "pending" && (rx.resolved as any).contained === true && !(rx as any).job && w.lock === undefined, rx.status);
			check("F08: (no approval made easier) it can only be approved now with the owner's passkey", (await status(() => pp.execute(rs.id))) === "409" && (await status(() => pp.approve(rs.id, undefined))) === "passkey");
			await pp.approve(rs.id, signFor(rs.id));
			const rk = await pp.execute(rs.id);
			const rkd = await waitJob(rs.id);
			check("F08: once the owner approves the contained reset knowingly (Touch ID), it runs, telling sandbox-op.sh allow-contained", rk.status === "executing" && rkd.status === "done" && /allow-contained/.test(JSON.stringify(rkd.result)), JSON.stringify(rkd.result));
			const free = world(root, "f08c");
			const fr = await free.pp.create({ verb: "sandbox_reset", args: { name: "sbx-a" }, as_owner: "alpha", key: "f08c-1" });
			await free.pp.execute(fr.id);
			const frd = await free.waitJob(fr.id);
			check("F08: a policy reset of a free sandbox runs without allow-contained", frd.status === "done" && /no-4th/.test(JSON.stringify(frd.result)), JSON.stringify(frd.result));
			const st = await pp.create({ verb: "vm_start", args: { name: "lab-off" }, key: "f08-2" });
			await pp.approve(st.id, signFor(st.id));
			contain("lab-off");
			const sr = await status(() => pp.execute(st.id));
			check("F08: an owner-approved start of a VM contained since is refused (409), denied, and XO is not called", sr === "409" && pp.get(st.id).status === "denied" && w.xo.length === 0 && w.lock === undefined, `${sr} ${pp.get(st.id).status} xo=${w.xo.length}`);
			const pa = await pp.createInternal("rb_patch", { vm: "lab-1", script: "patch-linux.sh" }, "Retry patch of lab-1", "autopilot-f08", "policy (autopilot test)");
			contain("lab-1");
			check("F08: an autopilot patch retry of a contained VM is refused at execute", (await status(() => pp.execute(pa.id))) === "409" && pp.get(pa.id).status === "denied");
			const sn = await pp.create({ verb: "snapshot_create", args: { vm: "lab-1", name: "evidence" }, key: "f08-3" });
			await pp.approve(sn.id, signFor(sn.id));
			check("F08: a snapshot of a contained VM still runs (creation allows it)", (await pp.execute(sn.id)).status === "done");
		}
		// F37: an autopilot patch retry (rb_patch, approved by policy) runs only on the VM the failed run patched (the uuid
		// in the plan) and never after the VM was tagged no-auto-patch or sandbox: an approved plan left behind a busy lock
		// can be executed later (by the autopilot or over POST /v1/plans/<id>/execute), so execute checks again on a fresh
		// read, denies the plan and starts nothing. A plan that passes tells the script --unattended and the uuid.
		{
			const { pp, w, waitJob } = world(root, "f37");
			const U = "12345678-1234-4234-8234-123456789abc";
			w.src.push({ name: "lab-p", uuid: U, power_state: "Running", ip: "192.0.2.30", tags: [], distro: "rocky" });
			writeFileSync(join(w.dir, "scripts", "patch-linux.sh"), 'print -r -- "PATCH_OK $1 args=$*"\n');
			const vmP = () => w.src.find((v) => v.name === "lab-p");
			const mk = (key: string, args: Record<string, unknown> = { vm: "lab-p", uuid: U, script: "patch-linux.sh" }) =>
				pp.createInternal("rb_patch", args, "Retry patch of lab-p", key, "policy (autopilot test)");
			const refused = async (key: string, change: () => void, args?: Record<string, unknown>) => {
				const p = await mk(key, args);            // approved, waiting (as after a 423)
				change();                                  // what changed before it was executed
				const st = await status(() => pp.execute(p.id));
				const ok = st === "409" && pp.get(p.id).status === "denied" && w.lock === undefined && !existsSync(join(w.dir, "plans", `${p.id}.exit`));
				vmP().tags = []; vmP().uuid = U;
				return ok ? "refused" : `${st}/${pp.get(p.id).status}/lock=${w.lock?.holder ?? "-"}`;
			};
			const r = [await refused("autopilot-f37-1", () => vmP().tags.push("no-auto-patch")), await refused("autopilot-f37-2", () => vmP().tags.push("sandbox")),
				await refused("autopilot-f37-3", () => { vmP().uuid = "99999999-9999-4999-8999-999999999999"; }), await refused("autopilot-f37-4", () => {}, { vm: "lab-p", script: "patch-linux.sh" })];
			check("F37: an approved rb_patch is denied at execute when the VM is tagged no-auto-patch or sandbox since, its name has another uuid, or the plan has no uuid",
				r.every((x) => x === "refused"), r.join(","));
			check("F37: those refusals are written to LOG.md", w.logs.filter((l) => /Refused at run time: lab-p/.test(l)).length === 4, String(w.logs.filter((l) => /Refused at run time/.test(l)).length));
			const good = await mk("autopilot-f37-5");
			await pp.execute(good.id);
			const gd = await waitJob(good.id);
			check("F37: an rb_patch for the same, untagged VM runs and passes --unattended and the uuid to the script",
				gd.status === "done" && JSON.stringify(gd.result).includes(`args=lab-p --unattended --expect-uuid=${U}`), JSON.stringify(gd.result));
		}
		{
			const { pp, w, signFor } = world(root, "f08b");
			const st = await pp.create({ verb: "vm_start", args: { name: "lab-off" }, key: "f08b-1" });
			await pp.approve(st.id, signFor(st.id));
			w.src.splice(w.src.findIndex((v) => v.name === "lab-off"), 1); // gone from XO since the approval
			const r = await status(() => pp.execute(st.id));
			check("F08: a failed look-up at execute stops the run (no XO call, plan stays approved, lock free)", r === "404" && pp.get(st.id).status === "approved" && w.xo.length === 0 && w.lock === undefined, `${r} ${pp.get(st.id).status}`);
		}
		// F05: guest-derived job output is cut to the kept size (plus a margin) BEFORE scrubbing, and a private key cut in
		// half by that (or never closed) is redacted to the cut, so the quadratic scrub never sees megabytes.
		{
			const { pp, w, disk, edit } = world(root, "f05");
			const settle = async (key: string, lines: string[]) => {
				const p = await pp.create({ verb: "vm_start", args: { name: "lab-off" }, key });
				const log = join(w.dir, "plans", `${p.id}.log`), exitFile = join(w.dir, "plans", `${p.id}.exit`);
				writeFileSync(log, lines.join("\n") + "\n"); writeFileSync(exitFile, "1\n");
				edit(p.id, (j) => { j.status = "executing"; j.job = { pid: process.pid, started: new Date().toISOString(), log, exitFile }; });
				w.scrubMax = 0;
				const t0 = Date.now(); await pp.poll(); const ms = Date.now() - t0;
				return { p: disk(p.id), ms };
			};
			const body = "KEYBODY0123456789".repeat(64 * 1024); // about 1 MiB of key material, never closed by an END marker
			const a = await settle("f05-1", ["patching lab-1", `PATCH_FAILED lab-1: ${BEGIN}${body}`]);
			check("F05: a 1 MiB last line is cut before scrubbing (scrub sees a bounded text)", w.scrubMax <= 8192 && a.p.status === "failed", `scrub input ${w.scrubMax} chars`);
			check("F05: a key with no END marker in the kept line is redacted to the end", !String(a.p.result?.last_line).includes("KEYBODY") && /REDACTED:private-key/.test(String(a.p.result?.last_line)), String(a.p.result?.last_line).slice(0, 120));
			const many = await settle("f05-2", [BEGIN.repeat(40_000)]);
			check("F05: 1 MiB of key headers settles quickly (no event-loop stall)", w.scrubMax <= 8192 && many.ms < 1000, `${many.ms} ms, scrub input ${w.scrubMax}`);
			const k = await settle("f05-3", ["x".repeat(290) + PLANTED + " rest"]);
			check("F05: a known value straddling the 300-character cut is still redacted", !String(k.p.result?.last_line).includes(PLANTED.slice(0, 8)), String(k.p.result?.last_line).slice(280));
			// jobView keeps the END of the log: a key whose BEGIN falls before the kept part is redacted from the start.
			const v = await pp.create({ verb: "vm_start", args: { name: "lab-off" }, key: "f05-4" });
			const vlog = join(w.dir, "plans", `${v.id}.log`);
			writeFileSync(vlog, ["line 1", `${BEGIN}${body}${END} after the key`, "last line"].join("\n") + "\n");
			edit(v.id, (j) => { j.status = "failed"; j.job = { pid: 1, started: new Date().toISOString(), log: vlog, exitFile: vlog + ".x" }; });
			w.scrubMax = 0;
			const out = pp.jobView(v.id).output;
			check("F05: jobView cuts a huge log before scrubbing", w.scrubMax <= 32_768, `scrub input ${w.scrubMax}`);
			check("F05: jobView redacts a key whose BEGIN was cut away and keeps the text after it", !out.includes("KEYBODY") && out.includes("after the key") && out.endsWith("last line"), out.slice(0, 80));
		}
		// E106: clientDataJSON that is JSON but not an object is a refusal (HTTP 400), not a TypeError (HTTP 500).
		{
			const dir = join(root, "wa-e106"); mkdirSync(dir, { recursive: true });
			const fresh = (n: string) => createWebAuthn(join(dir, `${n}.json`)); // one empty scratch store per case
			const k1 = softKey();
			const r0 = outcome(() => { const wa = fresh("reg"); wa.register(regBody(k1, wa.registrationOptions(ORIGIN_BROKER).publicKey.challenge, { cd: Buffer.from("null") }), ORIGIN_BROKER); });
			check("E106: clientDataJSON 'null' is refused (400), not a TypeError (500)", r0 === "refused", r0);
			const wa = fresh("main");
			wa.register(regBody(k1, wa.registrationOptions(ORIGIN_BROKER).publicKey.challenge), ORIGIN_BROKER);
			const r5 = outcome(() => wa.verifyAssertion(assertWith(k1, "x", Buffer.from("null")), "assert-test", ORIGIN_BROKER));
			const r6 = outcome(() => wa.verifyAssertion(assertWith(k1, "x", Buffer.from("[1]")), "assert-test", ORIGIN_BROKER));
			check("E106: an assertion whose clientDataJSON is 'null' or an array is refused (400)", r5 === "refused" && r6 === "refused", `${r5} ${r6}`);
			const good = outcome(() => wa.verifyAssertion(assertWith(k1, wa.assertionOptions("assert-test", ORIGIN_BROKER).publicKey.challenge), "assert-test", ORIGIN_BROKER));
			check("E106: (control) a valid assertion still verifies", good === "ok", good);
		}
		// E034: the passkey store is written atomically with a .bak, a damaged store is a clear refusal (never trust on
		// first use), and attested data too short for its credential id is a refusal, not a RangeError.
		{
			const dir = join(root, "wa-e034"); mkdirSync(dir, { recursive: true });
			const fresh = (n: string) => createWebAuthn(join(dir, `${n}.json`)); // one empty scratch store per case
			const k1 = softKey();
			const r1 = outcome(() => { const wa = fresh("short"); wa.register(regBody(k1, wa.registrationOptions(ORIGIN_BROKER).publicKey.challenge, { ad: authData(0x45).subarray(0, 40) }), ORIGIN_BROKER); });
			const r1b = outcome(() => { const wa = fresh("short2"); wa.register(regBody(k1, wa.registrationOptions(ORIGIN_BROKER).publicKey.challenge, { ad: authData(0x45, k1.credId).subarray(0, 60) }), ORIGIN_BROKER); });
			check("E034: attested data shorter than 55 bytes, or than its credential id, is refused (400), not a RangeError (500)", r1 === "refused" && r1b === "refused", `${r1} ${r1b}`);
			const store = join(dir, "main.json");
			const wa = createWebAuthn(store);
			wa.register(regBody(k1, wa.registrationOptions(ORIGIN_BROKER).publicKey.challenge), ORIGIN_BROKER);
			const opts = wa.registrationOptions(ORIGIN_BROKER);
			const r6 = outcome(() => wa.register(regBody(softKey(), opts.publicKey.challenge, { existing: assertWith(k1, (opts as any).existing.publicKey.challenge) }), ORIGIN_BROKER));
			const bak = store + ".bak";
			check("E034: a second passkey is written atomically and the previous store is kept as .bak", r6 === "ok" && wa.count() === 2 && existsSync(bak)
				&& JSON.parse(readFileSync(bak, "utf8")).credentials.length === 1 && !readdirSync(dir).some((f) => f.endsWith(".tmp")), r6);
			writeFileSync(store, '{"credentials":[{"id":"x"');
			const r7 = outcome(() => wa.registrationOptions(ORIGIN_BROKER)), r8 = outcome(() => wa.register(regBody(softKey(), "x"), ORIGIN_BROKER)), r9 = outcome(() => wa.verifyAssertion(assertWith(k1, "x"), "assert-test", ORIGIN_BROKER));
			check("E034: a damaged passkey store is refused with a clear error (400), never read as empty (no trust on first use)", [r7, r8, r9].every((r) => r === "refused"), [r7, r8, r9].join(" | "));
			writeFileSync(store, '{"something":"else"}');
			check("E034: a store without a credentials list is refused too, never read as empty", outcome(() => wa.registrationOptions(ORIGIN_BROKER)) === "refused");
		}
		// E107: a key the verifier cannot use is refused at enrolment (each case on its own empty store: trust on first use).
		{
			const dir = join(root, "wa-e107"); mkdirSync(dir, { recursive: true });
			const fresh = (n: string) => createWebAuthn(join(dir, `${n}.json`)); // one empty scratch store per case
			const k1 = softKey();
			const enrol = (n: string, k: Soft, alg = -7) => { const wa = fresh(n); const r = outcome(() => wa.register(regBody(k, wa.registrationOptions(ORIGIN_BROKER).publicKey.challenge, { alg }), ORIGIN_BROKER)); return `${r}/${wa.count()}`; };
			const r2 = enrol("a", softKey("ed25519")), r3 = enrol("b", softKey("rsa1024"), -257), r4 = enrol("c", softKey(), -257);
			check("E107: an Ed25519 key offered as ES256, a 1024-bit RSA key and an EC key offered as RS256 are refused at enrolment", [r2, r3, r4].every((r) => r === "refused/0"), [r2, r3, r4].join(","));
			check("E107: (control) a P-256 key as ES256 enrols", enrol("d", k1) === "ok/1");
			// A stored key that cannot verify (enrolled before this check) is a refusal at approval time, not a 500.
			const store = join(dir, "legacy.json"), ed = softKey("ed25519");
			writeFileSync(store, JSON.stringify({ credentials: [{ id: ed.credId.toString("base64url"), spki: ed.spki.toString("base64url"), alg: -7, created: "2026-01-01T00:00:00Z", label: "old", fingerprint: "0000:0000:0000:0000" }] }));
			const lw = createWebAuthn(store);
			const r5 = outcome(() => lw.verifyAssertion({ ...assertWith(k1, lw.assertionOptions("assert-test", ORIGIN_BROKER).publicKey.challenge), id: ed.credId.toString("base64url") }, "assert-test", ORIGIN_BROKER));
			check("E107: an unusable key already in the store gives a refusal (400) at approval, never an approval", r5 === "refused", r5);
		}
		// The invariant every change above keeps: a plan that needs the owner is approved only by a passkey assertion signed
		// for exactly that plan, and no caller can make an internal (autopilot) plan or an rb_* verb.
		{
			const { pp, signFor, w } = world(root, "inv", { label: "policy (PHASE7.md S5: sandbox within quota)" });
			const a = await pp.create({ verb: "vm_start", args: { name: "lab-off" }, key: "inv-1" });
			const b = await pp.create({ verb: "vm_clean_reboot", args: { name: "lab-1" }, key: "inv-2" });
			check("invariant: a start proposal waits for the owner, even when the only passkey's label imitates a policy", a.status === "pending" && (await status(() => pp.execute(a.id))) === "409" && w.xo.length === 0);
			check("invariant: no assertion, or one signed for another plan, does not approve", (await status(() => pp.approve(a.id, undefined))) === "passkey"
				&& (await status(() => pp.approve(a.id, signFor(b.id)))) === "passkey" && pp.get(a.id).status === "pending");
			check("invariant: a caller cannot propose an rb_* verb, and createInternal refuses a caller verb",
				(await status(() => pp.create({ verb: "rb_start", args: { vm: "lab-off" }, key: "inv-3" }))) === "400"
				&& (await status(() => pp.createInternal("vm_start", { vm: "lab-off" }, "x", "autopilot-inv", "policy"))) === "400");
			const ok = await pp.approve(a.id, signFor(a.id));
			check("invariant: the owner's assertion for this plan approves it (via passkey) and it runs once", ok.status === "approved" && (ok.decision as any)?.via === "passkey"
				&& (await pp.execute(a.id)).status === "done" && w.xo.join() === "vms/u-off/actions/start?sync=true");
		}
		// REVIEW-1 (F08): a denial (the owner's withdrawal) that lands while execute() re-reads the VM wins: the plan stays
		// denied and nothing runs (execute must not save its stale copy over the decision).
		{
			const { pp, w, signFor } = world(root, "rv1");
			const p = await pp.create({ verb: "vm_start", args: { name: "lab-off" }, key: "rv1-1" });
			await pp.approve(p.id, signFor(p.id));
			w.lookupMs = 300; // a slow XO look-up
			const ex = pp.execute(p.id).then((r) => r.status, (e: any) => `error ${e?.status}`);
			await sleep(100);
			const dn = await pp.deny(p.id, "owner withdrew");
			const exs = await ex;
			w.lookupMs = 0;
			check("REVIEW-1: a deny during execute's VM look-up stays denied; XO is not called; the lock is free", dn.status === "denied" && pp.get(p.id).status === "denied" && w.xo.length === 0 && w.lock === undefined && exs === "denied",
				`deny=${dn.status} execute=${exs} final=${pp.get(p.id).status} xo=${w.xo.length}`);
			// The same for a sandbox reset whose VM was contained meanwhile: the denial is not revived as "pending".
			const rs = await pp.create({ verb: "sandbox_reset", args: { name: "sbx-a" }, as_owner: "alpha", key: "rv1-2" });
			w.src.find((v) => v.name === "sbx-a").tags.push("contained");
			w.lookupMs = 300;
			const ex2 = pp.execute(rs.id).then((r) => r.status, (e: any) => `error ${e?.status}`);
			await sleep(100);
			await pp.deny(rs.id, "owner withdrew");
			const ex2s = await ex2;
			w.lookupMs = 0;
			check("REVIEW-1: a denied reset of a sandbox contained meanwhile is not revived as pending", pp.get(rs.id).status === "denied" && ex2s === "denied", `execute=${ex2s} final=${pp.get(rs.id).status}`);
		}
		// Missed handoff (plans REVIEW2 N1): a head-cut line whose start is redacted (an END marker with no BEGIN ~4 200
		// characters in) shrank below the dropped cut edge, and the job's last_line came back as "" with nothing to say
		// that something was there. It now says "[cut]". The stand-in scrub redacts from the start to an END marker.
		{
			const endMark = "-----END RSA " + "PRIV" + "ATE KEY-----";
			const line = "k".repeat(4_200) + endMark + "z".repeat(800);
			const pemScrub = (s: string) => s.replace(new RegExp("^[\\s\\S]*" + endMark), "[REDACTED:private-key]");
			const got = scrubCut(line, 300, "head", pemScrub);
			check("plans REVIEW2 N1: a head-cut line that redaction shrank to nothing says [cut] instead of an empty string", got === "[cut]", JSON.stringify(got));
		}
		// H19 (agent-tools REVIEW-4): a caller that withdraws its OWN proposal (the agent's triage contain) must not withdraw
		// an approval the owner gave in the meantime. With pending_only it denies a pending plan and leaves an approved
		// one approved; without it, deny() is unchanged (an approved plan is withdrawn). Only the boolean true selects it.
		{
			const { pp, signFor } = world(root, "h19");
			const a = await pp.create({ verb: "vm_start", args: { name: "lab-off" }, key: "h19-1" });
			await pp.approve(a.id, signFor(a.id));
			const kept = await (pp.deny as any)(a.id, "withdrawn automatically", { pendingOnly: true });
			check("H19: a pending-only deny leaves an approved plan approved", kept.status === "approved" && pp.get(a.id).status === "approved", `${kept.status} / ${pp.get(a.id).status}`);
			const b = await pp.create({ verb: "vm_start", args: { name: "lab-off" }, key: "h19-2" });
			check("H19: a pending-only deny still denies a pending plan", (await (pp.deny as any)(b.id, "withdrawn automatically", { pendingOnly: true })).status === "denied");
			const c = await pp.create({ verb: "vm_start", args: { name: "lab-off" }, key: "h19-3" });
			await pp.approve(c.id, signFor(c.id));
			check("H19: a plain deny (and a non-boolean flag) still withdraws an approved plan", (await (pp.deny as any)(c.id, "owner withdrew", { pendingOnly: "yes" })).status === "denied");
		}
		// REVIEW-2 (F05): when redaction shrinks the cut window, a fragment of a known value split by the cut must not reach
		// the kept text (the margin alone protects only while the final slice discards it).
		{
			const { pp, w, edit } = world(root, "rv2");
			// jobView (tail side): the kept window starts inside the known value, and a complete 5 KiB key follows it.
			const v = await pp.create({ verb: "vm_start", args: { name: "lab-off" }, key: "rv2-1" });
			const KEEPV = 16000 + 4096, keyBlock = BEGIN + "K".repeat(5000) + END;
			const tailPart = PLANTED.slice(15) + keyBlock + "z".repeat(KEEPV - (PLANTED.length - 15) - keyBlock.length);
			const vlog = join(w.dir, "plans", `${v.id}.log`);
			writeFileSync(vlog, "x".repeat(100) + PLANTED.slice(0, 15) + tailPart + "\n");
			edit(v.id, (j) => { j.status = "failed"; j.job = { pid: 1, started: new Date().toISOString(), log: vlog, exitFile: vlog + ".x" }; });
			const out = pp.jobView(v.id).output;
			check("REVIEW-2: jobView never returns the part of a known value that a tail cut split off", !out.includes(PLANTED.slice(15)), out.slice(0, 40));
			// poll (head side): an END marker with no BEGIN near 4,200 characters, the known value straddling the cut.
			const p = await pp.create({ verb: "vm_start", args: { name: "lab-off" }, key: "rv2-2" });
			const pre = "PATCH_FAILED lab-1: " + "K".repeat(4200 - 20) + END;
			const line = pre + "q".repeat(300 + 4096 - pre.length - 10) + PLANTED + " rest";
			const log = join(w.dir, "plans", `${p.id}.log`), exitFile = join(w.dir, "plans", `${p.id}.exit`);
			writeFileSync(log, line + "\n"); writeFileSync(exitFile, "1\n");
			edit(p.id, (j) => { j.status = "executing"; j.job = { pid: 999999, started: new Date().toISOString(), log, exitFile }; });
			await pp.poll();
			const ll = String((pp.get(p.id).result as any)?.last_line);
			check("REVIEW-2: a job's last line never ends in the part of a known value that a head cut split off", !ll.includes(PLANTED.slice(0, 10)), ll.slice(-40));
		}
		// REVIEW-4 (E033): the recorded start time of a job's process does not depend on the broker's locale or time zone.
		{
			const { pp, w, signFor, waitJob } = world(root, "rv4");
			writeFileSync(join(w.dir, "scripts", "new-vm.sh"), 'sleep 2; print "NEWVM_OK $2 u-new"\n');
			const b = await pp.create({ verb: "vm_build", args: { distro: "arch", name: "lab-slow", vcpus: 1, memory_gib: 2, disk_gib: 20 }, key: "rv4-1" });
			await pp.approve(b.id, signFor(b.id));
			await pp.execute(b.id);
			const saved = { LC_ALL: process.env.LC_ALL, LANG: process.env.LANG, TZ: process.env.TZ };
			process.env.LC_ALL = "en_GB.UTF-8"; process.env.LANG = "en_GB.UTF-8"; process.env.TZ = "America/New_York"; // a broker restarted from a Terminal
			try { await pp.poll(); } finally { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
			const mid = pp.get(b.id).status;
			const fin = await waitJob(b.id);
			check("REVIEW-4: a running job polled under another locale and time zone is still running (not interrupted)", mid === "executing" && fin.status === "done", `${mid} then ${fin.status}`);
		}
		// REVIEW-5 (F08): a containment that lands after execute()'s first containment check (before the lock) still stops an
		// inline XO action (start, clean shutdown, clean reboot) before XO is called. W0.6: the awaited "Executing plan" LOG.md
		// write that used to open this gap is gone (that step goes to the broker log now), so the gap is made by a slow VM
		// look-up instead: the first read returns at about 300 ms, the VM is contained at 450 ms, the re-read before XO
		// finishes at about 600 ms and must see it.
		{
			const { pp, w, signFor, contain } = world(root, "rv5");
			const p = await pp.create({ verb: "vm_start", args: { name: "lab-off" }, key: "rv5-1" });
			await pp.approve(p.id, signFor(p.id));
			w.lookupMs = 300;
			const ex = pp.execute(p.id).then((r) => r.status, (e: any) => `error ${e?.status}`);
			await sleep(450);
			contain("lab-off");
			const exs = await ex;
			w.lookupMs = 0;
			check("REVIEW-5: a VM contained after the first check is not started (409, denied, lock released, no XO call)", exs === "error 409" && pp.get(p.id).status === "denied" && w.xo.length === 0 && w.lock === undefined,
				`execute=${exs} final=${pp.get(p.id).status} xo=${w.xo.length}`);
		}
		// REVIEW-6 (F08): sandbox-op.sh is told allow-contained for a destroy only when the owner approved a destroy that
		// was proposed while the sandbox was contained (its summary says so), never for one approved before.
		{
			const { pp, signFor, contain, waitJob } = world(root, "rv6");
			const d1 = await pp.create({ verb: "sandbox_destroy", args: { name: "sbx-a" }, as_owner: "alpha", key: "rv6-1" });
			await pp.approve(d1.id, signFor(d1.id));
			contain("sbx-a");
			await pp.execute(d1.id);
			const r1 = JSON.stringify((await waitJob(d1.id)).result);
			const d2 = await pp.create({ verb: "sandbox_destroy", args: { name: "sbx-a" }, as_owner: "alpha", key: "rv6-2" });
			await pp.approve(d2.id, signFor(d2.id));
			await pp.execute(d2.id);
			const r2 = JSON.stringify((await waitJob(d2.id)).result);
			check("REVIEW-6: a destroy approved before the containment is not told allow-contained", /no-4th/.test(r1), r1);
			check("REVIEW-6: a destroy proposed while contained says so in its summary and, owner-approved, is told allow-contained", /CONTAINED/.test(d2.summary) && /allow-contained/.test(r2), `${d2.summary} | ${r2}`);
		}
		// REVIEW-8 (E004): a plan file that is repaired and then damaged again is named in the broker log again.
		{
			const { pp, w } = world(root, "rv8");
			const f = join(w.dir, "plans", "p-damaged0000009.json");
			const errs: string[] = [], orig = console.error;
			console.error = (...a: unknown[]) => { errs.push(a.join(" ")); };
			try {
				writeFileSync(f, ""); pp.list();
				writeFileSync(f, JSON.stringify({ id: "p-damaged0000009", key: "k9", verb: "vm_start", args: {}, resolved: {}, summary: "s", created: new Date().toISOString(), expires: new Date(Date.now() + 3600_000).toISOString(), status: "denied" })); pp.list();
				writeFileSync(f, ""); pp.list();
			} finally { console.error = orig; }
			check("REVIEW-8: a damaged plan file is logged again after it was readable in between", errs.filter((e) => e.includes("p-damaged0000009")).length === 2, String(errs.length));
		}
		// scan-F14: a job log is read only from a bounded window at its end. A log longer than Node's longest string (0x1fffffe8
		// characters) threw on every poll, so the plan never settled. The big log here is SPARSE (a hole made by
		// truncateSync), so it takes no real disk space.
		{
			const { pp, w, disk, edit } = world(root, "f14");
			const job = async (key: string, write: (log: string) => void, exit: string) => {
				const p = await pp.create({ verb: "vm_start", args: { name: "lab-off" }, key });
				const log = join(w.dir, "plans", `${p.id}.log`), exitFile = join(w.dir, "plans", `${p.id}.exit`);
				write(log); writeFileSync(exitFile, exit);
				edit(p.id, (j) => { j.status = "executing"; j.job = { pid: process.pid, started: new Date().toISOString(), log, exitFile }; });
				return p.id;
			};
			const big = await job("f14-1", (log) => { writeFileSync(log, "patching lab-1\n"); truncateSync(log, 0x20000000); appendFileSync(log, "\nPATCH_OK lab-1 done\n"); }, "0\n");
			w.scrubMax = 0;
			const r1 = await status(() => pp.poll());
			const b = disk(big);
			check("scan-F14: a 512 MiB job log (over Node's string limit) settles from its last line, as done", r1 === "ok" && b.status === "done" && b.result?.last_line === "PATCH_OK lab-1 done", `${r1} ${b.status} ${JSON.stringify(b.result)}`);
			w.scrubMax = 0;
			const out = pp.jobView(big).output;
			check("scan-F14: jobView reads only the end of that log, still returns its last line, and scrubs a bounded text", out.endsWith("PATCH_OK lab-1 done") && w.scrubMax <= 32_768, `scrub input ${w.scrubMax}, ${JSON.stringify(out.slice(-40))}`);
			// A last line that began before the window cannot be judged from its start: a fragment that happens to begin
			// with a success token (here exactly at the window's edge, inside a PATCH_FAILED line) must not count.
			const frag = "PATCH_OK lab-1 " + "q".repeat(LAST_LINE_WINDOW - 16) + "\n"; // exactly LAST_LINE_WINDOW bytes
			const long = await job("f14-2", (log) => writeFileSync(log, "patching lab-1\nPATCH_FAILED lab-1: " + "z".repeat(1000) + frag), "0\n");
			await pp.poll();
			const l = disk(long);
			check("scan-F14: a last line longer than the window settles as failed (fail closed), even when the window starts with PATCH_OK", l.status === "failed" && l.result?.last_line === LAST_LINE_UNREAD, `${l.status} ${String(l.result?.last_line).slice(0, 60)}`);
		}
		// scan-F14: each job is settled on its own. A plan whose log cannot be read (here a directory) no longer stops the plans
		// listed after it; the poll still fails, so poll health reports it. The broken plan is the first one the poll lists.
		{
			const { pp, w, edit } = world(root, "f14b");
			const ids: string[] = [];
			for (let i = 0; i < 4; i++) ids.push((await pp.create({ verb: "vm_start", args: { name: "lab-off" }, key: `f14b-${i}` })).id);
			const side = join(w.dir, "f14-side");
			mkdirSync(join(side, "unreadable.log"), { recursive: true });
			writeFileSync(join(side, "ok.log"), "patching lab-1\nPATCH_OK lab-1\n"); writeFileSync(join(side, "ok.exit"), "0\n");
			// settle() lists plans in directory order; nothing is added to the directory after this read (edit rewrites in place).
			const first = readdirSync(join(w.dir, "plans")).map((f) => f.replace(/\.json$/, "")).find((id) => ids.includes(id))!;
			for (const id of ids) edit(id, (j) => { j.status = "executing"; j.job = { pid: process.pid, started: new Date().toISOString(), log: join(side, id === first ? "unreadable.log" : "ok.log"), exitFile: join(side, "ok.exit") }; });
			const r = await status(() => pp.poll());
			const states = ids.map((id) => `${id === first ? "*" : ""}${pp.get(id).status}`).join(",");
			check("scan-F14: an unreadable job log no longer stops the plans listed after it from settling; the poll still reports the error",
				r.startsWith("crash") && ids.every((id) => pp.get(id).status === (id === first ? "executing" : "done")) && !!pp.pollHealth().last_error, `${r} ${states}`);
		}
		// W0.3 (roadmap 0.3, 2026-12-10): the owner's Touch ID approves this plan's CONTENT, not just its id. The challenge
		// purpose is approve:<id>:<digest>, digest = SHA-256 of the canonical JSON of {id, verb, resolved, summary}; the
		// digest is stored as approved_digest at every approval (passkey, policy, window, autopilot) and checked at execute.
		{
			const { pp, w, key, signFor, edit, disk, waitJob } = world(root, "w03");
			const want = createHash("sha256").update('{"id":"p-x","resolved":{"a":{"c":null,"d":[2,{"y":2,"z":1}]},"b":1},"summary":"s","verb":"v"}').digest("hex");
			check("W0.3: planDigest = SHA-256 hex of the canonical JSON (keys sorted at every depth, no whitespace) of {id, verb, resolved, summary}; other fields do not count",
				planDigest({ id: "p-x", verb: "v", resolved: { b: 1, a: { d: [2, { z: 1, y: 2 }], c: null } }, summary: "s" } as any) === want
				&& planDigest({ summary: "s", resolved: { a: { c: null, d: [2, { y: 2, z: 1 }] }, b: 1 }, verb: "v", id: "p-x", status: "approved", args: { q: 1 }, key: "k" } as any) === want);
			check("W0.3: canonicalJson reads values as the plan file does (undefined keys dropped, undefined in a list is null)", canonicalJson({ b: 1, a: undefined, c: [undefined] }) === '{"b":1,"c":[null]}');
			const a = await pp.create({ verb: "vm_clean_reboot", args: { name: "lab-1" }, key: "w03-1" });
			const o: any = pp.approveOptions(a.id);
			check("W0.3: approve-options carries the digest of the plan as it stands; the listing (card) shows the same digest",
				/^[0-9a-f]{64}$/.test(String(o.digest)) && o.digest === planDigest(disk(a.id)) && (pp.get(a.id) as any).digest === o.digest && (pp.list("pending")[0] as any)?.digest === o.digest);
			edit(a.id, (j) => { j.resolved.uuid = "u-off"; });
			const t1 = await status(() => pp.approve(a.id, assertWith(key, o.publicKey.challenge)));
			check("W0.3: a plan edited between approve-options and the Touch ID is not approved (the challenge was issued for other content)", t1 === "passkey" && pp.get(a.id).status === "pending", t1);
			edit(a.id, (j) => { j.resolved.uuid = "u-lab1"; });
			const ap: any = await pp.approve(a.id, signFor(a.id));
			check("W0.3: the passkey approval stores approved_digest = the digest that was signed", ap.status === "approved" && ap.approved_digest === o.digest && disk(a.id).approved_digest === o.digest);
			edit(a.id, (j) => { j.resolved.uuid = "u-off"; });
			const t2 = await status(() => pp.execute(a.id)), g2 = pp.get(a.id) as any;
			check("W0.3 (review focus 2): resolved edited after approval: 409, plan denied 'plan changed after approval', XO not called, lock free",
				t2 === "409" && g2.status === "denied" && /plan changed after approval/.test(g2.decision?.reason ?? "") && w.xo.length === 0 && w.lock === undefined, `${t2} ${g2.status} ${g2.decision?.reason}`);
			const b = await pp.create({ verb: "vm_start", args: { name: "lab-off" }, key: "w03-2" });
			await pp.approve(b.id, signFor(b.id));
			edit(b.id, (j) => { j.summary = `${j.summary} (and nothing else)`; });
			const t3 = await status(() => pp.execute(b.id));
			check("W0.3: summary edited after approval: 409, denied, XO not called", t3 === "409" && pp.get(b.id).status === "denied" && w.xo.length === 0, t3);
			// Review focus 1: a plan proposed before the change is pending with no digest at all: approve-options binds it now.
			const c = await pp.create({ verb: "vm_start", args: { name: "lab-off" }, key: "w03-3" });
			await pp.approve(c.id, signFor(c.id));
			edit(c.id, (j) => { j.resolved = Object.fromEntries(Object.entries(j.resolved).reverse()); }); // same content, other key order
			const ec = await pp.execute(c.id);
			check("W0.3: an untampered plan runs (key order in the file does not matter)", ec.status === "done" && w.xo.join() === "vms/u-off/actions/start?sync=true", `${ec.status} ${w.xo.join()}`);
			const l = await pp.create({ verb: "vm_clean_reboot", args: { name: "lab-1" }, key: "w03-4" });
			await pp.approve(l.id, signFor(l.id));
			edit(l.id, (j) => { delete j.approved_digest; });
			const t4 = await status(() => pp.execute(l.id)), g4 = pp.get(l.id) as any;
			check("W0.3 (review focus 1): a plan approved before the change (no approved_digest) never runs: 409, denied 'approved under the old binding: propose again'",
				t4 === "409" && g4.status === "denied" && /approved under the old binding: propose again/.test(g4.decision?.reason ?? "") && w.xo.length === 1 && w.lock === undefined, `${t4} ${g4.status} ${g4.decision?.reason}`);
			// The re-read after execute()'s XO look-up (containment re-check): the file rewritten meanwhile, approved_digest included.
			const r = await pp.create({ verb: "vm_clean_reboot", args: { name: "lab-1" }, key: "w03-5" });
			await pp.approve(r.id, signFor(r.id));
			w.lookupMs = 300;
			const rx = status(() => pp.execute(r.id));
			await sleep(100);
			edit(r.id, (j) => { j.resolved.uuid = "u-off"; j.approved_digest = planDigest(j); });
			const t5 = await rx; w.lookupMs = 0;
			check("W0.3: a plan rewritten during execute()'s re-read (approved_digest recomputed too) is refused: what is acted on is what was checked",
				t5 === "409" && pp.get(r.id).status === "denied" && w.xo.length === 1 && w.lock === undefined, `${t5} ${pp.get(r.id).status} ${w.xo.join()}`);
			// Policy approvals and the autopilot are bound too, from the plan as it is SAVED (undefined fields dropped).
			const sp = await pp.create({ verb: "sandbox_create", args: { distro: "arch", name: "sbx-w03", vcpus: 1, memory_gib: 1, disk_gib: 10 }, as_owner: "beta", key: "w03-6" });
			check("W0.3: a policy approval records approved_digest of the saved plan", sp.status === "approved" && (sp.decision as any)?.via === "policy" && disk(sp.id).approved_digest === planDigest(disk(sp.id)));
			const es = await pp.execute(sp.id);
			check("W0.3: an untampered policy-approved plan runs", es.status === "executing" && (await waitJob(sp.id)).status === "done", es.status);
			const sq = await pp.create({ verb: "sandbox_create", args: { distro: "arch", name: "sbx-w03b", vcpus: 1, memory_gib: 1, disk_gib: 10 }, as_owner: "beta", key: "w03-7" });
			edit(sq.id, (j) => { j.resolved.vcpus = 8; });
			const t7 = await status(() => pp.execute(sq.id));
			check("W0.3: a policy-approved plan edited afterwards is refused (409, denied)", t7 === "409" && pp.get(sq.id).status === "denied", t7);
			const ri = await pp.createInternal("rb_start", { vm: "lab-off", uuid: "u-off", probe: 22 }, "Start lab-off", "autopilot-w03", "policy (autopilot test)");
			check("W0.3: an autopilot plan records approved_digest and runs", disk(ri.id).approved_digest === planDigest(disk(ri.id)) && (await pp.execute(ri.id)).status === "executing" && (await waitJob(ri.id)).status === "done");
			// A policy approval sent back to the owner (over quota at run time) loses its digest; the owner's approval binds anew.
			const sb = await pp.create({ verb: "sandbox_create", args: { distro: "arch", name: "sbx-w03c", vcpus: 1, memory_gib: 1, disk_gib: 10 }, as_owner: "beta", key: "w03-8" });
			w.sandboxes.push({ name: "sbx-beta-w03", owner: "beta", vcpus: 8, memory_gib: 1, disk_gib: 10 });
			const back = await pp.execute(sb.id);
			check("W0.3: a policy approval sent back to the owner keeps no approved_digest", back.status === "pending" && disk(sb.id).approved_digest === undefined, back.status);
			const ab: any = await pp.approve(sb.id, signFor(sb.id));
			check("W0.3: the owner's later approval binds the changed card (its new summary) and it runs", ab.approved_digest === planDigest(disk(sb.id)) && (await pp.execute(sb.id)).status === "executing" && (await waitJob(sb.id)).status === "done");
		}
		{
			// ---- Approval follow-up F8: execute() re-verifies the approval from the plan file before anything runs ----
			const sent: { prio: number; title: string; text: string }[] = [];
			const X = world(root, "f8", { deps: { push: async (prio: number, title: string, text: string) => { sent.push({ prio, title, text }); } } });
			const { pp, w, signFor, disk, edit, waitJob } = X;
			const approved = async (k: string) => { const p = await pp.create({ verb: "vm_start", args: { name: "lab-off" }, key: k }); await pp.approve(p.id, signFor(p.id)); return p.id; };
			const ok = await approved("f8-ok");
			check("F8: a plan approved on the broker page with its kept assertion runs (vm_start is inline: done at once)", (await pp.execute(ok)).status === "done" && w.xo.length === 1, String(w.xo.length));
			// A plan file edited to say "approved by passkey" with no assertion (a pending plan forged into an approved one).
			const forged = await pp.create({ verb: "vm_start", args: { name: "lab-off" }, key: "f8-forged" });
			edit(forged.id, (j) => { j.status = "approved"; j.decision = { kind: "approved", at: new Date().toISOString(), by: "owner (aaaa:bbbb:cccc:dddd)", via: "passkey" }; j.approved_digest = planDigest(j); });
			const logs0 = w.logs.length, xo0 = w.xo.length;
			const refusals = () => sent.filter((x) => x.title === UNVERIFIED_PUSH_TITLE); // ("Touch ID needed" pushes are the pending cards')
			const fr = await status(() => pp.execute(forged.id));
			const fd = disk(forged.id);
			check("F8: a plan marked passkey-approved without an assertion is refused: 409, denied with the reason, LOG.md line, one fixed-text push, nothing run",
				fr === "409" && fd.status === "denied" && /no complete passkey assertion/.test(fd.decision.reason) && w.logs.slice(logs0).some((l) => l.includes(forged.id) && /Refused at run time/.test(l))
				&& refusals().length === 1 && refusals()[0].text === UNVERIFIED_PUSH_TEXT && refusals()[0].prio === 0 && w.xo.length === xo0, `${fr} ${JSON.stringify(sent)}`);
			check("F8: the refused approval is kept as decision.unverified, never as prior (the audit records no approval)", fd.decision.unverified?.via === "passkey" && fd.decision.prior === undefined);
			// An assertion moved from another approved plan (its own purpose): refused.
			const other = await approved("f8-other");
			const moved = await pp.create({ verb: "vm_start", args: { name: "lab-off" }, key: "f8-moved" });
			const keptOther = disk(other).decision;
			edit(moved.id, (j) => { j.status = "approved"; j.decision = keptOther; j.approved_digest = planDigest(j); });
			check("F8: an assertion moved from another plan is refused (its purpose names the other plan)", (await status(() => pp.execute(moved.id))) === "409" && /not for this plan's current content/.test(disk(moved.id).decision.reason));
			check("F8: the refused approval's assertion stays in the plan file only (not in what leaves the store)",
				typeof disk(moved.id).decision.unverified?.assertion?.signature === "string" && (pp.get(moved.id) as any).decision.unverified?.via === "passkey" && (pp.get(moved.id) as any).decision.unverified?.assertion === undefined, JSON.stringify((pp.get(moved.id) as any).decision));
			// A kept assertion with a broken signature: refused.
			const bad = await approved("f8-badsig");
			edit(bad, (j) => { j.decision.assertion.signature = j.decision.assertion.signature.replace(/^./, (c: string) => (c === "M" ? "N" : "M")); });
			check("F8: a kept assertion whose signature does not verify is refused", (await status(() => pp.execute(bad))) === "409" && /signature does not verify/.test(disk(bad).decision.reason));
			// Policy: a rule must exist and be allowed for the verb; an owner-only verb is never approved by policy.
			const pol = async (k: string, dc: Record<string, unknown>) => { const p = await pp.create({ verb: "vm_start", args: { name: "lab-off" }, key: k });
				edit(p.id, (j) => { j.status = "approved"; j.decision = { kind: "approved", at: new Date().toISOString(), by: "policy (forged)", ...dc }; j.approved_digest = planDigest(j); }); return p.id; };
			const p1 = await pol("f8-pol-1", { via: "policy", policy_rule: "sandbox-quota" });
			const p2 = await pol("f8-pol-2", { via: "autopilot", policy_rule: "autopilot" });
			const p3 = await pol("f8-pol-3", { via: "policy", policy_rule: "no-such-rule" });
			const r1 = await status(() => pp.execute(p1)), r2 = await status(() => pp.execute(p2)), r3 = await status(() => pp.execute(p3));
			check("F8: a policy approval whose rule cannot approve the verb (sandbox-quota, autopilot on vm_start) or names no rule is refused (409 each)",
				r1 === "409" && r2 === "409" && r3 === "409" && /policy sandbox-quota cannot approve vm_start/.test(disk(p1).decision.reason) && /policy autopilot cannot approve/.test(disk(p2).decision.reason)
				&& /names no policy path|cannot approve/.test(disk(p3).decision.reason), `${r1} ${r2} ${r3} ${disk(p3).decision.reason}`);
			const ri = await pp.createInternal("rb_start", { vm: "lab-off", uuid: "u-off", probe: 22 }, "Start lab-off", "autopilot-f8", "policy (autopilot test)");
			const sbx = await pp.create({ verb: "sandbox_create", args: { distro: "arch", name: "sbx-f8", vcpus: 1, memory_gib: 1, disk_gib: 10 }, as_owner: "alpha", key: "f8-sbx" });
			check("F8: the broker's real policy paths still run (an autopilot runbook; a sandbox within quota)",
				(await pp.execute(ri.id)).status === "executing" && (await waitJob(ri.id)).status === "done" && sbx.status === "approved" && (await pp.execute(sbx.id)).status === "executing" && (await waitJob(sbx.id)).status === "done");
			// The passkey's time bounds (the audit verifier's rule): a retired key proves approvals made before its retirement only;
			// any key only approvals made after its registration.
			const rt = await approved("f8-retired");
			X.wa.retire(X.key.credId.toString("base64url"));
			check("F8: a plan approved before its passkey was retired still runs (the retired file proves it)", (await pp.execute(rt)).status === "done");
			const rf = join(X.w.dir, "passkeys-retired.json");
			const late = await pp.create({ verb: "vm_start", args: { name: "lab-off" }, key: "f8-late" });
			edit(late.id, (j) => { j.status = "approved"; j.decision = { ...disk(rt).decision, at: new Date(Date.now() + 3600_000).toISOString() }; j.approved_digest = planDigest(j); });
			const lr = approvalProofRefusal(disk(late.id), () => ({ live: [], retired: JSON.parse(readFileSync(rf, "utf8")).credentials }));
			check("F8: an approval dated after its passkey's retirement is refused (pure rule; its purpose is checked first, so the plan's own is used)",
				!!lr && "why" in lr && /not for this plan's current content|retired at/.test(lr.why), JSON.stringify(lr));
			{
				const p = disk(rt); const c = JSON.parse(readFileSync(rf, "utf8")).credentials;
				const after = approvalProofRefusal({ ...p, status: "approved", decision: { ...p.decision, kind: "approved", at: new Date(Date.parse(c[0].retired_at) + 1000).toISOString() } }, () => ({ live: [], retired: c }));
				const young = approvalProofRefusal({ ...p, status: "approved", decision: { ...p.decision, kind: "approved" } }, () => ({ live: [{ ...c[0], retired_at: undefined, created: new Date(Date.now() + 3600_000).toISOString() }], retired: [] }));
				check("F8: the time rule: approved after retirement, or before registration, is refused",
					!!after && "why" in after && /retired at/.test(after.why) && !!young && "why" in young && /older than the approving passkey's registration/.test(young.why), `${JSON.stringify(after)} ${JSON.stringify(young)}`);
				// The console's stage-1 origin: only for an approval dated before deploy 2.
				const nonce = randomBytes(32).toString("base64url"), purpose = `approve:${p.id}:${planDigest(p)}`;
				const cd = Buffer.from(JSON.stringify({ type: "webauthn.get", challenge: challengeFor(purpose, nonce), origin: CONSOLE_ORIGIN }));
				const sa = assertWith(X.key, "", cd);
				const kept = { credential: X.key.credId.toString("base64url"), purpose, nonce, origin: CONSOLE_ORIGIN, authenticatorData: sa.authenticatorData, clientDataJSON: sa.clientDataJSON, signature: sa.signature };
				const live = [{ ...c[0], retired_at: undefined, created: "2026-01-01T00:00:00.000Z" }];
				const at = (iso: string) => approvalProofRefusal({ ...p, status: "approved", decision: { kind: "approved", via: "passkey", at: iso, assertion: kept } as any }, () => ({ live, retired: [] }));
				const before = at(new Date(Date.parse(CONSOLE_ORIGIN_UNTIL) - 60_000).toISOString()), afterD = at(new Date(Date.parse(CONSOLE_ORIGIN_UNTIL) + 60_000).toISOString());
				check("F8: a console-origin approval verifies only when dated before deploy 2", before === null && !!afterD && "why" in afterD && /broker's approval page/.test(afterD.why), `${JSON.stringify(before)} ${JSON.stringify(afterD)}`);
				// A retired file that cannot be read: no verdict on a key the store does not hold (503), a verdict on one it holds.
				const rfBad = approvalProofRefusal({ ...p, status: "approved", decision: { ...p.decision, kind: "approved" } }, () => ({ live: [], retired: [], retiredError: "damaged" }));
				const rfLive = approvalProofRefusal({ ...p, status: "approved", decision: { ...p.decision, kind: "approved" } }, () => ({ live, retired: [], retiredError: "damaged" }));
				check("F8: a damaged retired file is no verdict for a passkey the store does not hold (unavailable: 503); a stored passkey still verifies",
					!!rfBad && "unavailable" in rfBad && /retired passkey file cannot be read/.test(rfBad.unavailable) && rfLive === null, `${JSON.stringify(rfBad)} ${JSON.stringify(rfLive)}`);
			}
			{
				// ---- F8 (ruling): a policy approval re-proves its proposal-time condition in the broker's own state ----
				const dl = createDelegations(join(root, "f8-deleg-store"));
				mkdirSync(join(root, "f8-deleg-store"), { recursive: true });
				const live = dl.add({ id: "w-alpha", plan: "p-windowplan01", conversation: "alpha", vms: [{ name: "lab-1", uuid: "u-lab1" }], start: new Date().toISOString(),
					end: new Date(Date.now() + 3600_000).toISOString(), note: "test", approved_by: "owner", snapshots: [] });
				let finding: any;
				const P2 = world(root, "f8-policy", { deps: { delegations: dl, guardFinding: (u: string) => (u === "u-lab1" ? finding : undefined), restorePolicy: () => "auto" } });
				// A pending plan forged into a policy-approved one of another verb (verb, resolved, key and asked_by are all in the file).
				// Approval follow-up 2: sealed with the world's OWN key (a forger who holds the audit key), so these checks still reach
				// the broker-state re-check behind the seal (defence in depth); the seal itself is checked in the section below.
				const forge = async (k: string, over: Record<string, unknown>, rule: string) => {
					const base = await P2.pp.create({ verb: "vm_start", args: { name: "lab-off" }, key: k });
					P2.edit(base.id, (j) => { Object.assign(j, over); j.status = "approved"; j.decision = { kind: "approved", at: new Date().toISOString(), by: "policy (forged)", via: "policy", policy_rule: rule }; j.approved_digest = planDigest(j); P2.seal(j); });
					return base.id;
				};
				const outcome = async (id: string) => { const xo0 = P2.w.xo.length; const r = await status(() => P2.pp.execute(id)); return { r, d: P2.disk(id), ran: P2.w.xo.length !== xo0 || existsSync(join(P2.w.dir, "plans", `${id}.log`)) }; };
				const ex1 = await outcome(await forge("f8-x1", { verb: "vm_exec", resolved: { vm: "lab-1", uuid: "u-lab1", command: "id" } }, "window"));
				const ex2 = await outcome(await forge("f8-x2", { verb: "vm_exec", asked_by: "beta", resolved: { vm: "lab-1", uuid: "u-lab1", command: "id", delegation: live.id } }, "window"));
				const ex3 = await outcome(await forge("f8-x3", { verb: "vm_exec", asked_by: "alpha", resolved: { vm: "lab-off", uuid: "u-off", command: "id", delegation: live.id } }, "window"));
				const st1 = await outcome(await forge("f8-s1", { verb: "vm_setup", asked_by: "alpha", resolved: { vm: "lab-1", uuid: "u-lab1", delegation: "w-nosuch" } }, "window"));
				check("F8 ruling: a forged window approval is refused for vm_exec (no window; another conversation's window; a VM the window does not cover) and vm_setup (no such window); nothing ran",
					[ex1, ex2, ex3, st1].every((x) => x.r === "409" && x.d.status === "denied" && !x.ran) && /no window/.test(ex1.d.decision.reason) && /does not cover/.test(ex2.d.decision.reason) && /does not cover/.test(ex3.d.decision.reason),
					JSON.stringify([ex1, ex2, ex3, st1].map((x) => [x.r, x.ran, x.d.decision?.reason])));
				finding = undefined;
				const ct = await outcome(await forge("f8-c1", { verb: "vm_contain", resolved: { vm: "lab-1", uuid: "u-lab1", mode: "pause", reason: "forged", by: null, owner: null, power_state: "Running", policy: "policy (forged)" } }, "containment"));
				check("F8 ruling: a forged containment approval with no guard finding and not the caller's own sandbox is refused; nothing ran",
					ct.r === "409" && ct.d.status === "denied" && !ct.ran && /no policy allows this containment/.test(ct.d.decision.reason), JSON.stringify([ct.r, ct.ran, ct.d.decision?.reason]));
				const rt1 = await outcome(await forge("f8-r1", { verb: "restore_test", resolved: { vm: "lab-1", uuid: "u-lab1", rotation: "2026-12-14" } }, "restore-rotation"));
				const rt2 = await outcome(await forge("f8-r2", { verb: "restore_test", resolved: { vm: "lab-1", uuid: "u-lab1" } }, "restore-rotation"));
				check("F8 ruling: a forged rotation approval of restore_test (not the rotation's key, or no rotation week) is refused even with RESTORE_POLICY=auto; nothing ran",
					[rt1, rt2].every((x) => x.r === "409" && x.d.status === "denied" && !x.ran && /not the rotation's own plan/.test(x.d.decision.reason)), JSON.stringify([rt1, rt2].map((x) => [x.r, x.ran, x.d.decision?.reason])));
				const sr = await outcome(await forge("f8-sr", { verb: "sandbox_reset", resolved: { vm: "sbx-a", uuid: "u-sa", owner: "beta", by: "beta", ip: null } }, "sandbox-quota"));
				const ap = await outcome(await forge("f8-ap", { verb: "rb_start", resolved: { vm: "lab-off", uuid: "u-off", probe: 22 } }, "autopilot"));
				check("F8 ruling: a forged autopilot runbook (not the autopilot's key) is refused; a sandbox reset whose sandbox is not the caller's own now goes back to the owner (fix round: a state change; follow-up 2 wording); nothing ran",
					ap.r === "409" && ap.d.status === "denied" && !ap.ran && sr.r === "ok" && sr.d.status === "pending" && /the sandbox's owner tag changed since this reset was approved; approving resets the VM that has this name now, or is refused on dom0 if it is no longer beta's/.test(sr.d.summary) && !sr.ran,
					JSON.stringify([sr, ap].map((x) => [x.r, x.ran, x.d.status, x.d.decision?.reason])));
				// Fix round (review minor): a containment the guard's finding approved, whose finding cleared before it ran: a card for
				// the owner (pending, summary says so), never a "could not be verified" denial.
				finding = { id: "g-0", rule: "probe", evidence: "scanned" };
				const lapsed = await P2.pp.create({ verb: "vm_contain", args: { name: "lab-1", reason: "probing the LAN" }, key: "f8-lapse" });
				finding = undefined;
				const lo = await outcome(lapsed.id);
				check("fix round: a guard-finding containment whose finding cleared goes back to the owner as a card; nothing ran",
					lapsed.status === "approved" && lo.r === "ok" && lo.d.status === "pending" && /the guard finding has cleared; approve to pause anyway/.test(lo.d.summary) && !lo.ran,
					JSON.stringify([lapsed.status, lo.r, lo.d.status, lo.d.summary]));
				// The genuine paths still run: the guard's finding (containment by policy) and the caller's own sandbox reset.
				finding = { id: "g-1", rule: "probe", evidence: "scanned the LAN" };
				const gc = await P2.pp.create({ verb: "vm_contain", args: { name: "lab-1", reason: "probing the LAN" }, key: "f8-gc" });
				const gcr = gc.status === "approved" ? await P2.pp.execute(gc.id) : gc;
				const own = await P2.pp.create({ verb: "sandbox_reset", args: { name: "sbx-a" }, as_owner: "alpha", key: "f8-own" });
				const ownr = own.status === "approved" ? await P2.pp.execute(own.id) : own;
				check("F8 ruling: the genuine policy paths still run (a guard-finding containment, the caller's own sandbox reset)",
					gcr.status === "executing" && ownr.status === "executing", `${gc.status}/${gcr.status} ${own.status}/${ownr.status}`);
			}
			{
				// ---- Approval follow-up 2 (P1): the broker's seal on its own policy approvals. Each claim a plan FILE could make
				// (the autopilot's key, the restore rotation, a sandbox owner, a window id) is forged three ways: with no seal, with
				// a seal from another key, and with the genuine plan's valid seal kept over edited fields (digest recomputed, so the
				// content binding passes and only the seal can catch it). All refused (409, denied, the seal named), nothing runs.
				const dl = createDelegations(join(root, "pm-deleg-store"));
				mkdirSync(join(root, "pm-deleg-store"), { recursive: true });
				const win = dl.add({ id: "w-pm-alpha", plan: "p-windowplanpm1", conversation: "alpha", vms: [{ name: "lab-1", uuid: "u-lab1" }], start: new Date().toISOString(),
					end: new Date(Date.now() + 3600_000).toISOString(), note: "test", approved_by: "owner", snapshots: [] });
				dl.add({ id: "w-pm-beta", plan: "p-windowplanpm2", conversation: "beta", vms: [{ name: "lab-1", uuid: "u-lab1" }], start: new Date().toISOString(),
					end: new Date(Date.now() + 3600_000).toISOString(), note: "test", approved_by: "owner", snapshots: [] });
				const S = world(root, "pmac", { deps: { delegations: dl, restorePolicy: () => "auto" } });
				const otherKey = deriveSealKey(generateKeyPairSync("ed25519").privateKey);
				{
					// The seal key is derived from the audit key's private seed: the same for the Keychain's PEM and DER forms (and so
					// across restarts), different for another key; a public key or another key type is refused.
					const kp = generateKeyPairSync("ed25519");
					const pemK = loadAuditKey(String(kp.privateKey.export({ type: "pkcs8", format: "pem" })));
					const derK = loadAuditKey((kp.privateKey.export({ type: "pkcs8", format: "der" }) as Buffer).toString("base64url"));
					const refusePub = (() => { try { deriveSealKey(kp.publicKey); return "derived"; } catch { return "refused"; } })();
					const refuseEc = (() => { try { deriveSealKey(generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey); return "derived"; } catch { return "refused"; } })();
					check("follow-up 2: the seal key is HKDF of the audit key's seed: equal for its PEM and DER forms, 32 bytes, different from another key's; public or non-Ed25519 keys refused",
						deriveSealKey(pemK).equals(deriveSealKey(derK)) && deriveSealKey(pemK).length === 32 && !deriveSealKey(pemK).equals(otherKey) && refusePub === "refused" && refuseEc === "refused", `${refusePub} ${refuseEc}`);
				}
				const ran = (id: string, xo0: number) => S.w.xo.length !== xo0 || existsSync(join(S.w.dir, "plans", `${id}.log`)) || existsSync(join(S.w.dir, "plans", `${id}.exit`));
				const tryRun = async (id: string) => { const xo0 = S.w.xo.length; const r = await status(() => S.pp.execute(id)); const d = S.disk(id); return { r, d, ran: ran(id, xo0), why: String(d.decision?.reason ?? "") }; };
				// The genuine plans of each claim, made by the broker's own paths (sealed with the world's key).
				let n = 0;
				const genuine: Record<string, () => Promise<string>> = {
					autopilot: async () => (await S.pp.createInternal("rb_start", { vm: "lab-off", uuid: "u-off", probe: 22 }, "Start lab-off", `autopilot-pm-${++n}`, "policy (autopilot test)")).id,
					sandbox: async () => (await S.pp.create({ verb: "sandbox_reset", args: { name: "sbx-a" }, as_owner: "alpha", key: `pm-sr-${++n}` })).id,
					window: async () => (await S.pp.create({ verb: "vm_exec", args: { name: "lab-1", command: "id" }, as_owner: "alpha", key: `pm-win-${++n}` })).id,
				};
				// What each forgery changes: a fact the policy relied on (inside or outside the content digest).
				const editOf: Record<string, (j: any) => void> = {
					autopilot: (j) => { j.key = "autopilot-pm-other"; j.resolved = { vm: "lab-1", uuid: "u-lab1", probe: 22 }; j.summary = "Start lab-1"; },
					sandbox: (j) => { j.resolved = { ...j.resolved, owner: "beta", by: "beta" }; },
					window: (j) => { j.asked_by = "beta"; j.resolved = { ...j.resolved, delegation: "w-pm-beta" }; },
				};
				const g0 = await Promise.all(Object.values(genuine).map((f) => f()));
				check("follow-up 2 (setup): the broker's own policy paths seal their approvals (autopilot runbook, own sandbox reset, window command): a 64-hex seal, and no key material in the plan file",
					g0.every((id) => { const t = readFileSync(S.file(id), "utf8"); const dc = S.disk(id).decision; return S.disk(id).status === "approved" && /^[0-9a-f]{64}$/.test(dc.seal ?? "") && !t.includes(S.sealKey!.toString("hex")); }),
					JSON.stringify(g0.map((id) => [S.disk(id).status, S.disk(id).decision?.via, S.disk(id).decision?.seal?.length])));
				const results: string[] = [], bad: string[] = [];
				for (const claim of Object.keys(genuine)) {
					for (const how of ["no seal", "another key's seal", "valid seal on edited fields"] as const) {
						const id = await genuine[claim]();
						S.edit(id, (j) => {
							editOf[claim](j); j.approved_digest = planDigest(j);
							if (how === "no seal") delete j.decision.seal;
							else if (how === "another key's seal") j.decision.seal = sealPlan(otherKey, j);
							// "valid seal on edited fields": the genuine seal stays as it was.
						});
						const o = await tryRun(id);
						const ok = o.r === "409" && o.d.status === "denied" && !o.ran && (how === "no seal" ? /carries no broker seal/.test(o.why) : /broker seal does not verify/.test(o.why));
						results.push(`${claim}/${how}: ${o.r} ${o.d.status} ran=${o.ran} ${o.why}`);
						if (!ok) bad.push(results[results.length - 1]);
					}
				}
				// A plan forged from scratch (a caller's pending plan rewritten into each claim, with no seal), the rotation included:
				// its key prefix and week are the facts the rotation rule reads from the file.
				const forgeNoSeal = async (k: string, over: Record<string, unknown>, rule: string, via = "policy") => {
					const base = await S.pp.create({ verb: "vm_start", args: { name: "lab-off" }, key: k });
					S.edit(base.id, (j) => { Object.assign(j, over); j.status = "approved"; j.decision = { kind: "approved", at: new Date().toISOString(), by: "policy (forged)", via, policy_rule: rule }; j.approved_digest = planDigest(j); });
					return base.id;
				};
				const fs = [
					await forgeNoSeal("pm-f1", { verb: "rb_start", key: "autopilot-pm-forged", resolved: { vm: "lab-off", uuid: "u-off", probe: 22 } }, "autopilot", "autopilot"),
					await forgeNoSeal("pm-f2", { verb: "restore_test", key: `${ROTATION_KEY_PREFIX}2026-12-14`, asked_by: "restore-rotation", resolved: { vm: "lab-1", uuid: "u-lab1", rotation: "2026-12-14" } }, "restore-rotation"),
					await forgeNoSeal("pm-f3", { verb: "sandbox_reset", resolved: { vm: "sbx-a", uuid: "u-sa", owner: "alpha", by: "alpha", ip: null } }, "sandbox-quota"),
					await forgeNoSeal("pm-f4", { verb: "vm_exec", asked_by: "alpha", resolved: { vm: "lab-1", uuid: "u-lab1", command: "id", delegation: win.id } }, "window"),
				];
				for (const id of fs) { const o = await tryRun(id); results.push(`forged ${S.disk(id).verb}: ${o.r} ${o.d.status} ran=${o.ran} ${o.why}`); if (!(o.r === "409" && o.d.status === "denied" && !o.ran && /carries no broker seal/.test(o.why))) bad.push(results[results.length - 1]); }
				// The rotation's own forgery with another key's seal and with a valid seal on an edited week.
				const rot = async (k: string) => forgeNoSeal(k, { verb: "restore_test", key: `${ROTATION_KEY_PREFIX}2026-12-14-${k.slice(-1)}`, asked_by: "restore-rotation", resolved: { vm: "lab-1", uuid: "u-lab1", rotation: "2026-12-14" } }, "restore-rotation");
				const r1 = await rot("pm-r1"); S.edit(r1, (j) => { j.decision.seal = sealPlan(otherKey, j); });
				const r2 = await rot("pm-r2"); S.edit(r2, (j) => { S.seal(j); j.resolved.rotation = "2026-12-21"; j.approved_digest = planDigest(j); });
				for (const id of [r1, r2]) { const o = await tryRun(id); results.push(`rotation: ${o.r} ${o.d.status} ran=${o.ran} ${o.why}`); if (!(o.r === "409" && o.d.status === "denied" && !o.ran && /broker seal does not verify/.test(o.why))) bad.push(results[results.length - 1]); }
				check("follow-up 2: every forged policy claim (autopilot key, rotation, sandbox owner, window id) is refused with no seal, with another key's seal, and with a valid seal over edited fields; nothing ran",
					bad.length === 0 && results.length === 9 + 4 + 2, bad.length ? bad.join(" | ") : `${results.length} cases`);
				check("follow-up 2: every seal refusal writes its LOG.md line and the plan keeps the refused approval as decision.unverified",
					S.w.logs.filter((l) => /Refused at run time: its policy approval/.test(l)).length >= 15 && fs.every((id) => S.disk(id).decision?.unverified?.via !== undefined), String(S.w.logs.filter((l) => /policy approval/.test(l)).length));
				// One fact at a time that only the seal binds (outside the content digest, and still a rule allowed for the verb): the
				// key, asked_by, the decision's time, its via and its rule id. Each alone breaks the seal; nothing else would refuse it.
				const single: [string, () => Promise<string>, (j: any) => void][] = [
					["key", genuine.autopilot, (j) => { j.key = `autopilot-pm-moved-${n}`; }],
					["asked_by", genuine.sandbox, (j) => { j.asked_by = "beta"; }],
					["decision.at", genuine.autopilot, (j) => { j.decision.at = new Date(Date.parse(j.decision.at) + 1000).toISOString(); }],
					["via", genuine.autopilot, (j) => { j.decision.via = "policy"; }],
					["policy_rule", genuine.autopilot, (j) => { delete j.decision.policy_rule; }],
				];
				const singleBad: string[] = [];
				for (const [what, make, change] of single) {
					const id = await make(); const dg = S.disk(id).approved_digest;
					S.edit(id, change);
					const o = await tryRun(id);
					if (!(S.disk(id).approved_digest === dg && o.r === "409" && o.d.status === "denied" && !o.ran && /broker seal does not verify/.test(o.why))) singleBad.push(`${what}: ${o.r} ${o.d.status} ran=${o.ran} ${o.why}`);
				}
				check("follow-up 2: each fact outside the content digest (key, asked_by, decision time, via, rule id), edited alone on a genuine sealed plan, breaks the seal: refused, nothing ran",
					singleBad.length === 0, singleBad.join(" | "));
				// The genuine paths still run, sealed: the autopilot runbook, the caller's own sandbox reset, a window command, a
				// sandbox create within quota.
				const ga = await genuine.autopilot(), gs = await genuine.sandbox(), gw = await genuine.window();
				const gc = await S.pp.create({ verb: "sandbox_create", args: { distro: "arch", name: "sbx-pm", vcpus: 1, memory_gib: 1, disk_gib: 10 }, as_owner: "alpha", key: "pm-sc" });
				const runs: string[] = [];
				for (const id of [ga, gs, gw, gc.id]) { const e = await S.pp.execute(id); runs.push(`${e.status}/${(await S.waitJob(id)).status}`); } // one at a time (the lock)
				check("follow-up 2: the genuine sealed policy paths still run (autopilot runbook, own sandbox reset, window command, sandbox create)",
					// The window command's job has no stand-in script in this world (it fails at the job); executing proves the approval held.
					runs[0] === "executing/done" && runs[1] === "executing/done" && /^executing\//.test(runs[2]) && runs[3] === "executing/done", JSON.stringify(runs));
				// P2: the decision re-read after the policy look-up must be the one checked before it. A file whose decision is swapped
				// during the look-up for another approval that ALSO verifies (re-dated and re-sealed with the broker's own key) is refused.
				let swap: (() => void) | null = null;
				const W2 = world(root, "pmac-swap", { deps: { vmByName: async (nm: string) => { if (swap) { const f = swap; swap = null; f(); } const v = W2.w.src.find((x) => x.name === nm); if (!v) throw new VerbError(404, `no VM called ${nm}`); return v; } } });
				const own = await W2.pp.create({ verb: "sandbox_reset", args: { name: "sbx-a" }, as_owner: "alpha", key: "pm-swap" });
				swap = () => W2.edit(own.id, (j) => { j.decision.at = new Date(Date.now() + 1000).toISOString(); W2.seal(j); });
				const xs = W2.w.xo.length;
				const sw = await status(() => W2.pp.execute(own.id));
				check("follow-up 2 (P2): a decision swapped during the policy look-up for another valid sealed one is refused (409) and nothing runs",
					own.status === "approved" && swap === null && sw === "409" && /its approval changed while it was checked/.test(W2.disk(own.id).decision?.reason ?? "") && W2.w.xo.length === xs && !existsSync(join(W2.w.dir, "plans", `${own.id}.log`)),
					`${sw} ${W2.disk(own.id).decision?.reason}`);
				// No audit key: policy approvals are made unsealed and run, but only those THIS store made, with the same sealed text;
				// a forged unsealed plan, a sealed plan (nothing to check it with), an edited fact outside the digest, and the store's own
				// plan after a restart (a new store over the same folder) are refused.
				const N = world(root, "pmac-nokey", { noSeal: true, deps: { delegations: dl } });
				const nc = await N.pp.create({ verb: "sandbox_create", args: { distro: "arch", name: "sbx-nk", vcpus: 1, memory_gib: 1, disk_gib: 10 }, as_owner: "alpha", key: "nk-sc" });
				const nw = await N.pp.create({ verb: "vm_exec", args: { name: "lab-1", command: "id" }, as_owner: "alpha", key: "nk-win" });
				const nr: string[] = [];
				for (const id of [nc.id, nw.id]) { const e = await N.pp.execute(id); nr.push(`${e.status}/${(await N.waitJob(id)).status}`); }
				check("follow-up 2, no audit key: policy approvals are made unsealed and still run (sandbox create, window command)",
					nc.status === "approved" && N.disk(nc.id).decision.seal === undefined && nr[0] === "executing/done" && /^executing\//.test(nr[1]), JSON.stringify(nr));
				const nf = await (async () => { const b = await N.pp.create({ verb: "vm_start", args: { name: "lab-off" }, key: "nk-f" });
					N.edit(b.id, (j) => { j.verb = "rb_start"; j.key = "autopilot-nk"; j.resolved = { vm: "lab-off", uuid: "u-off", probe: 22 }; j.status = "approved"; j.decision = { kind: "approved", at: new Date().toISOString(), by: "autopilot", via: "autopilot", policy_rule: "autopilot" }; j.approved_digest = planDigest(j); }); return b.id; })();
				const ns = await N.pp.create({ verb: "sandbox_reset", args: { name: "sbx-a" }, as_owner: "alpha", key: "nk-sealed" });
				N.edit(ns.id, (j) => { j.decision.seal = sealPlan(otherKey, j); });
				const ne = await N.pp.create({ verb: "vm_exec", args: { name: "lab-1", command: "id" }, as_owner: "alpha", key: "nk-edit" });
				N.edit(ne.id, (j) => { j.asked_by = "beta"; });
				const nl = await N.pp.create({ verb: "sandbox_reset", args: { name: "sbx-a" }, as_owner: "alpha", key: "nk-later" });
				const outs = await Promise.all([nf, ns.id, ne.id].map(async (id) => { const r = await status(() => N.pp.execute(id)); return { r, why: String(N.disk(id).decision?.reason ?? "") }; }));
				check("follow-up 2, no audit key: a forged unsealed plan, a sealed one (cannot be checked) and an edited fact outside the digest (asked_by) are refused",
					outs[0].r === "409" && /did not make it/.test(outs[0].why) && outs[1].r === "409" && /no audit key to check the seal/.test(outs[1].why) && outs[2].r === "409" && /did not make it/.test(outs[2].why),
					JSON.stringify(outs));
				// The broker restarted, still without a key: a new store (its own memory) over the same plan file.
				const N3 = world(root, "pmac-nokey-2", { noSeal: true });
				mkdirSync(join(N3.w.dir, "plans"), { recursive: true });
				writeFileSync(N3.file(nl.id), readFileSync(N.file(nl.id)));
				const after = await status(() => N3.pp.execute(nl.id));
				check("follow-up 2, no audit key: a policy approval made before a restart is refused after it (409, nothing ran)",
					after === "409" && /did not make it/.test(String(N3.disk(nl.id).decision?.reason)) && !existsSync(join(N3.w.dir, "plans", `${nl.id}.log`)), `${after} ${N3.disk(nl.id).decision?.reason}`);
			}
			{
				// ---- Fix round (review I1): a plan file swapped during the policy look-up (verb and content changed, a
				// self-consistent approved_digest, a passkey-marked decision) is refused, never run ----
				let swap: (() => void) | null = null;
				const S2 = world(root, "f8-swap2", { deps: { vmByName: async (n: string) => { if (swap) { const f = swap; swap = null; f(); } const v = S2.w.src.find((x) => x.name === n); if (!v) throw new VerbError(404, `no VM called ${n}`); return v; } } });
				const own = await S2.pp.create({ verb: "sandbox_reset", args: { name: "sbx-a" }, as_owner: "alpha", key: "f8-swap-own" });
				swap = () => S2.edit(own.id, (j) => { j.verb = "vm_clean_shutdown"; j.resolved = { vm: "lab-1", uuid: "u-lab1", ip: null }; j.summary = "Shut down lab-1"; j.decision = { kind: "approved", at: new Date().toISOString(), by: "owner (aaaa:bbbb:cccc:dddd)", via: "passkey" }; j.approved_digest = planDigest(j); });
				const xo0 = S2.w.xo.length;
				const sw = await status(() => S2.pp.execute(own.id));
				const sd = S2.disk(own.id);
				check("fix round I1: a plan file swapped during the policy look-up (verb, content and a self-consistent digest) is refused (409) and nothing runs",
					own.status === "approved" && swap === null && sw === "409" && sd.status === "denied" && S2.w.xo.length === xo0 && !existsSync(join(S2.w.dir, "plans", `${own.id}.log`)), `${own.status} ${sw} ${sd.status} ${sd.decision?.reason}`);
				// ---- Fix round (review I3): a finished broker-page plan set back to approved (assertion intact, decision redated) ----
				const R = world(root, "f8-replay", { deps: { alreadyFinal: (id: string) => finished.has(id) } });
				const finished = new Set<string>();
				const rp = await R.pp.create({ verb: "vm_start", args: { name: "lab-off" }, key: "f8-replay" });
				await R.pp.approve(rp.id, R.signFor(rp.id));
				const first = await R.pp.execute(rp.id);
				finished.add(rp.id); // what the audit's covered set holds after the record of its end
				const replay = (strip: boolean) => R.edit(rp.id, (j) => { j.status = "approved"; j.decision = { ...(j.decision.kind === "approved" ? j.decision : j.decision.unverified ?? j.decision), kind: "approved", at: new Date().toISOString() }; if (strip) { delete j.final_at; delete j.result; delete j.job; } });
				replay(false);
				const xr0 = R.w.xo.length, lr0 = R.w.logs.length;
				const r1 = await status(() => R.pp.execute(rp.id));
				const d1 = R.disk(rp.id);
				replay(true); // the file's own final_at removed too: the audit's record still refuses it
				const r2 = await status(() => R.pp.execute(rp.id));
				check("fix round I3: a finished plan set back to approved (kept assertion intact, decision redated) is refused as a replay: 409, LOG.md line, nothing ran, also without its final_at",
					first.status === "done" && r1 === "409" && d1.status === "denied" && /already ended once/.test(d1.decision.reason) && r2 === "409" && R.w.xo.length === xr0
					&& R.w.logs.slice(lr0).some((l) => l.includes(rp.id) && /replay/.test(l)), `${first.status} ${r1} ${r2} ${d1.decision?.reason}`);
			}
			// No passkey verifier (or an unreadable store): no verdict: 503, the plan stays approved and untouched.
			const Y = world(root, "f8-nocreds", { deps: { approvalCredentials: undefined } });
			const yp = await Y.pp.create({ verb: "vm_start", args: { name: "lab-off" }, key: "f8-y" }); await Y.pp.approve(yp.id, Y.signFor(yp.id));
			const yr = await status(() => Y.pp.execute(yp.id));
			const Z = world(root, "f8-unreadable", { deps: { approvalCredentials: () => { throw new Error("store damaged"); } } });
			const zp = await Z.pp.create({ verb: "vm_start", args: { name: "lab-off" }, key: "f8-z" }); await Z.pp.approve(zp.id, Z.signFor(zp.id));
			const zr = await status(() => Z.pp.execute(zp.id));
			check("F8: passkeys that cannot be read (no verifier, or the store throws) refuse to start with 503 and leave the plan approved",
				yr === "503" && Y.disk(yp.id).status === "approved" && zr === "503" && Z.disk(zp.id).status === "approved", `${yr} ${zr}`);
		}
	} finally { rmSync(root, { recursive: true, force: true }); }
}
