// scene3d-layers-data.js: the DATA of the map's Layers plates and the paired comparison (Atlas phase 3 Task 6; design section 14
// P3-4, section 15 R9-A and the data half of R9-B). Pure: no DOM, no timer, no storage and no import, so Node's unit test
// (web-dev/scene3d-p3-units-test.mjs) loads it as is. The one helper that reads (readLayers) takes the console's `view` function as
// a parameter. Task 7 draws the plates from what this module returns; scene3d.js holds the reads' state and their schedule.
//
// What the broker's metrics route returns (design section 15, read from broker/metrics.ts): each series is
// { name, step: "raw" | "5m" | "1h", points: [[ms, value | null], …] }. Within the last 48 h it is raw samples at their real collection
// times (one per VM a minute). An uncapped answer marks a gap with a null point wherever two stored samples are more than 3x the
// median interval apart: that null is a MARKER at a made-up time, never a sample and never 0. A series the store holds nothing for
// in the window comes back as points: [], whether the store never saw it or merely has no row in this hour. Only when the rows exceed `points` is the answer bucketed in SQLite, and it still says
// step "raw" then, so the answer alone cannot say whether a point is one sample or a mean of several (hence alignSeries' `raw`).
//
// R9-A, one time grid: both guests' series go on ONE grid (the same window, cut into equal slots); each sample lands in the slot of
// its own timestamp, never by its position in the array; a slot with no sample stays null (a gap: lines never join across it); the
// coverage counts the slots that hold a sample. A measured 0 is 0; an empty series is "empty"; a failed read is "not-read" ("not read ·
// try again"). Ruling T6-N (fix round 1): "empty" says only that the window holds no rows. Task 7 words it "history not collected" only
// when collectorExcludes(row) says the collector skips the guest (not running, a sandbox, a restore copy), and "no samples in this
// window" otherwise (a running monitored guest whose collection has a gap, or one newer than the collector's last sample).
// R9-B, bound responses: every Layers request carries a token naming its pair (order included) and its window; scene3d.js keeps the
// token of the newest request and refuses any reply whose token is not that one, so a late reply for an older pair (or an older
// window of the same pair) never fills the current plates. A comparison ends only when a GOOD fleet read no longer holds the uuid.
// Identity is the uuid alone (ruling T4-M4): a name is never looked at, and a guest known only by name (model.js guestId's
// `name:<name>`) has no series, so no request is made for it. Uuids are lower-cased before use and compared without case (fix round 1,
// M3): a uuid pasted in capitals is the same guest.

/** The six series read per guest (the broker's `vm.<uuid>.<metric>` suffixes), in the order they are asked for. */
export const LAYER_SERIES = ["cpu", "mem_used_mib", "net_rx_bps", "net_tx_bps", "disk_read_bps", "disk_write_bps"];
/** The Layers window: the last 60 minutes in one-minute slots, asked with points=120 so the broker's answer is never capped (one
 *  sample a minute gives about 61 rows in an hour, under 120). */
export const LAYERS_SLOT_MS = 60_000;
export const LAYERS_SLOTS = 60;
export const LAYERS_WINDOW_MS = LAYERS_SLOT_MS * LAYERS_SLOTS;
export const LAYERS_POINTS = 120;
/** How often an open Layers re-reads its pair (design P3-4: every 60 s while Layers stays open). */
export const LAYERS_REFRESH_MS = 60_000;
/** The time limit of one Layers read (ms): a hung read ends as "not read", never as a plate that waits for ever. */
export const LAYERS_READ_TIMEOUT_MS = 20_000;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Is `x` a VM uuid (8-4-4-4-12 hex)? Only a uuid names a metrics series; `name:<name>` identities never do. */
export const isUuid = (x) => typeof x === "string" && UUID.test(x);

/**
 * Put one series' points on a time grid (R9-A; ruling P4-A: general, so phase 4's Signals can use 5-minute and hourly grids).
 * Slot i covers [from + i * slotMs, from + (i + 1) * slotMs); the last slot also takes a sample stamped exactly at the window's end
 * (the read time), so every sample inside [from, to] lands in exactly one slot. Samples outside the window are left out.
 * Only points [ms, finite number] are samples: the broker's null gap markers, NaN or Infinity, strings and malformed entries are not.
 * @param {[number, number | null][]} points  the series' points as the broker returns them (any order)
 * @param {{ from?: number, to?: number, slotMs?: number, slots?: number, raw?: boolean }} opts  give `from` or `to` (or both, when
 *   they agree: to = from + slots * slotMs); slotMs defaults to one minute and slots to 60. `raw: true` says each point is ONE stored
 *   sample (an uncapped raw answer); without it the raw-sample count of a slot is unknown and `rawCounts` is null.
 * @returns {{ from: number, to: number, slotMs: number, slots: (number | null)[], counts: number[], rawCounts: number[] | null,
 *   coverage: number, newest: { at: number, value: number } | null }}  `slots`: the mean of each slot's samples, or null (a gap, never
 *   0); `counts`: how many returned points fell in each slot (always known); `rawCounts`: the stored samples per slot when `raw`, else
 *   null (unknown: a capped or rolled-up point is a mean of an unknown number of samples, never inferred); `coverage`: the slots that
 *   hold a sample; `newest`: the newest sample in the window with its own time, or null when there is none (never 0).
 * @throws {TypeError} when the grid cannot be placed (neither from nor to, the two disagreeing, a non-positive width or slot count).
 */
export function alignSeries(points, opts = {}) {
	const slotMs = opts.slotMs ?? LAYERS_SLOT_MS, n = opts.slots ?? LAYERS_SLOTS;
	if (!(Number.isFinite(slotMs) && slotMs > 0)) throw new TypeError("alignSeries: slotMs must be a positive number of ms");
	if (!(Number.isInteger(n) && n > 0)) throw new TypeError("alignSeries: slots must be a positive whole number");
	const hasFrom = opts.from !== undefined && opts.from !== null, hasTo = opts.to !== undefined && opts.to !== null;
	if (!hasFrom && !hasTo) throw new TypeError("alignSeries: give the window's from or to");
	if ((hasFrom && !Number.isFinite(opts.from)) || (hasTo && !Number.isFinite(opts.to))) throw new TypeError("alignSeries: from and to must be times in ms");
	const from = hasFrom ? opts.from : opts.to - n * slotMs, to = from + n * slotMs;
	if (hasFrom && hasTo && opts.to !== to) throw new TypeError("alignSeries: from and to disagree with slots x slotMs");
	const sums = new Array(n).fill(0), counts = new Array(n).fill(0);
	let newest = null;
	for (const p of Array.isArray(points) ? points : []) {
		if (!Array.isArray(p)) continue;
		const at = p[0], v = p[1];
		if (typeof at !== "number" || !Number.isFinite(at) || typeof v !== "number" || !Number.isFinite(v)) continue; // a gap marker or junk: no sample
		if (at < from || at > to) continue;
		const i = Math.min(n - 1, Math.floor((at - from) / slotMs)); // (a sample AT the window's end belongs to the newest slot)
		sums[i] += v; counts[i]++;
		if (!newest || at >= newest.at) newest = { at, value: v }; // (equal times: the later point in the answer wins)
	}
	const slots = counts.map((c, i) => (c ? sums[i] / c : null));
	return { from, to, slotMs, slots, counts, rawCounts: opts.raw === true ? counts.slice() : null, coverage: counts.filter((c) => c > 0).length, newest };
}

/**
 * Does the broker's metrics collector skip this guest (rulings T6-N, T6-N2)? It records per-VM load every 60 s only for RUNNING guests
 * that are not sandboxes and not restore-test copies; the collector (broker/metrics-wire.ts) knows a copy by the tag "restore-test"
 * ALONE (broker/vmtags.ts isRestoreCopy: an exact tag match, so "restore-test-old" is not it; the "[restore test] " name prefix plays no
 * part there), and so does this function. True also for no row: nothing is claimed about a guest the fleet does not know.
 * @param {{ running?: boolean, sandbox?: boolean, tags?: string[], name?: string } | null | undefined} row  a fleet row (model.js buildRow)
 * @returns {boolean}  true: an empty series reads "history not collected"; false: it reads "no samples in this window"
 */
export function collectorExcludes(row) {
	if (!row || typeof row !== "object") return true;
	if (row.running !== true || row.sandbox === true) return true;
	return Array.isArray(row.tags) && row.tags.includes("restore-test");
}

/**
 * One series' state in a Layers read (R9-A: the three are worded apart and never stand in for one another).
 * @param {{ name?: string, step?: string, points?: unknown } | null | undefined} answer  the series' entry in the metrics answer
 * @param {boolean} ok  whether the read itself succeeded (a 200 that is a metrics answer, not { error } or { off })
 * @returns {"ok" | "empty" | "not-read"}  "not-read" when the read failed, and also when a good answer does not carry the series (or
 *   carries it malformed): the broker answers every name it is asked, so an absent entry is unknown, never empty; "empty" when the
 *   series came back with no points at all (no rows in the window: see collectorExcludes for how it is worded); "ok" when it has points
 *   (its slots may still all be gaps: coverage 0).
 */
export function seriesState(answer, ok) {
	if (ok !== true) return "not-read";
	if (!answer || typeof answer !== "object" || !Array.isArray(answer.points)) return "not-read";
	return answer.points.length === 0 ? "empty" : "ok";
}

/**
 * The request for one Layers read of a pair, bound to its pair and window (R9-B).
 * @param {{ a: string, b: string | null }} pair  the primary guest's uuid and the comparison guest's uuid (null: no comparison)
 * @param {number} to  the read time (ms): the window is the hour before it
 * @returns {{ token: string, query: string, from: number, to: number, pair: { a: string, b: string | null } }}  `query` is
 *   `?series=vm.<a>.cpu,…&from=<ISO>&to=<ISO>&points=120` with the six series per uuid, the primary's first; `token` names the pair
 *   (order included) and the window, so any other pair or window has another token and the same pair and window the same one. The
 *   uuids are lower-cased first (M3), in the query, the token and the returned pair.
 * @throws {TypeError} for a primary or comparison that is not a uuid (a `name:<name>` identity has no series and is never
 *   substituted), a pair compared with itself, or a read time that is not a number.
 */
export function layersRequest(pair, to) {
	const a = typeof pair?.a === "string" ? pair.a.toLowerCase() : pair?.a, b0 = pair?.b ?? null, b = typeof b0 === "string" ? b0.toLowerCase() : b0;
	if (!isUuid(a)) throw new TypeError("layersRequest: the primary must be a VM uuid");
	if (b !== null && !isUuid(b)) throw new TypeError("layersRequest: the comparison must be a VM uuid or null");
	if (b !== null && b === a) throw new TypeError("layersRequest: a guest is not compared with itself");
	if (typeof to !== "number" || !Number.isFinite(to)) throw new TypeError("layersRequest: the read time must be a time in ms");
	const end = Math.trunc(to), from = end - LAYERS_WINDOW_MS;
	const names = [a, b].filter(Boolean).flatMap((u) => LAYER_SERIES.map((m) => `vm.${u}.${m}`));
	// (uuids, the metric names and ISO times hold only characters a query string carries as they are: nothing to encode)
	const query = `?series=${names.join(",")}&from=${new Date(from).toISOString()}&to=${new Date(end).toISOString()}&points=${LAYERS_POINTS}`;
	return { token: `layers:${a}:${b ?? "-"}:${from}:${end}`, query, from, to: end, pair: { a, b } };
}

/**
 * May a reply with `token` fill the plates? Only when it is the token of the newest request (R9-B): a reply for an older pair or
 * an older window of the same pair is refused, its failure included (a late failure never marks newer plates "not read").
 * @param {string | null | undefined} activeToken  the token of the newest request
 * @param {string | null | undefined} token  the reply's token
 */
export function acceptAnswer(activeToken, token) {
	return typeof activeToken === "string" && activeToken !== "" && activeToken === token;
}

/**
 * Has the pair ended (R9-B)? Only a SUCCESSFUL fleet read decides: "gone" when it no longer holds the primary or the comparison
 * uuid ("Guest no longer in current inventory"), "unverified" when the fleet read failed (or no fleet set is given: "inventory not
 * read · comparison unverified", and the plates stay), else "ok". Names are never compared: a rename keeps the uuid ("ok"), and a
 * new guest under an old name has a new uuid, so the old one is "gone" and never substituted. Ask with { a: x, b: null } to learn
 * about one guest of the pair alone.
 * @param {{ a: string, b: string | null }} pair
 * @param {boolean} fleetReadOk  whether the newest fleet read succeeded
 * @param {Set<string>} fleetUuids  the uuids of that read's guests
 * @returns {"ok" | "gone" | "unverified"}
 */
export function pairEnded(pair, fleetReadOk, fleetUuids) {
	if (fleetReadOk !== true || !(fleetUuids instanceof Set)) return "unverified";
	// (M3: compared without case on both sides)
	const low = (x) => (typeof x === "string" ? x.toLowerCase() : x), have = new Set([...fleetUuids].map(low));
	const a = low(pair?.a ?? null), b = low(pair?.b ?? null);
	if (!have.has(a)) return "gone";
	if (b !== null && !have.has(b)) return "gone";
	return "ok";
}

/**
 * Read one pair's Layers data through the console's `view` (core.js view, or a test's fake). Never rejects for a failed read: a
 * thrown error, a time-out, a 200 carrying { error } or { off }, or an answer that is not a metrics answer all give ok false, with
 * every series "not-read" and the request's token, so the caller can still check the token before showing the failure.
 * @param {(verb: string, query: string, opts: { timeoutMs: number }) => Promise<unknown>} view
 * @param {{ a: string, b: string | null }} pair
 * @param {number} to  the read time (ms); the window and the token come from layersRequest(pair, to)
 * @param {{ timeoutMs?: number }} [opts]
 * @returns {Promise<{ token: string, pair: { a: string, b: string | null }, from: number, to: number, ok: boolean,
 *   guests: Record<string, Record<string, { state: "ok" | "empty" | "not-read", step: string | null } & ({ from: number,
 *   to: number, slotMs: number, slots: (number | null)[], counts: number[], rawCounts: number[] | null, coverage: number,
 *   newest: { at: number, value: number } | null } | { slots: null, coverage: null, newest: null })>> }>}  `guests` is keyed by uuid,
 *   then by the series suffix (LAYER_SERIES); both guests' series are aligned on the request's window (one grid).
 * @throws {TypeError} only for a pair layersRequest refuses, before anything is asked.
 */
export async function readLayers(view, pair, to, opts = {}) {
	const req = layersRequest(pair, to);
	let ans = null, ok = false;
	try {
		ans = await view("metrics", req.query, { timeoutMs: Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : LAYERS_READ_TIMEOUT_MS });
		ok = Boolean(ans) && typeof ans === "object" && !Array.isArray(ans) && !ans.error && !ans.off && Array.isArray(ans.series);
	} catch { ok = false; }
	// The FIRST entry of each name (an answer naming a series twice is not trusted to mean the second); names not asked are ignored.
	const by = new Map();
	if (ok) for (const s of ans.series) if (s && typeof s === "object" && typeof s.name === "string" && !by.has(s.name)) by.set(s.name, s);
	const guests = {};
	for (const u of [req.pair.a, req.pair.b].filter(Boolean)) {
		guests[u] = {};
		for (const m of LAYER_SERIES) {
			const s = by.get(`vm.${u}.${m}`), state = seriesState(s, ok);
			const step = state === "not-read" ? null : (typeof s.step === "string" ? s.step : null);
			// (raw: an uncapped raw answer, which a Layers read always is: one sample a minute is about 61 rows, under points=120)
			guests[u][m] = state === "ok" ? { state, step, ...alignSeries(s.points, { from: req.from, raw: step === "raw" }) } : { state, step, slots: null, coverage: null, newest: null };
		}
	}
	return { token: req.token, pair: req.pair, from: req.from, to: req.to, ok, guests };
}
