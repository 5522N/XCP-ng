// chart-fixtures.js: DEV ONLY. Assistant texts carrying ```chart blocks (Atlas phase 2, Task 14), for the chart-block tests and,
// once chat.js and richtext.js are merged, for an assistant entry in the mock-up's transcript (the lead moves them into
// fixtures.js at merge; they live in their own file here so the parallel builders do not edit the same lines).
//
// The series names are the mock store's (mock-api.js MOCK_METRIC_NAMES: placeholder uuids, hardware set), so the mock metrics
// route answers them; "vm.<uuid>.gpu_temp" is a well-shaped name the store does NOT list (the unknown-series fallback).
// No site value: invented uuids, no addresses.

const U1 = "00000011-0000-4000-8000-000000000011"; // mock-api.js MOCK_METRIC_UUIDS[0] (web-01)
const U2 = "00000012-0000-4000-8000-000000000012"; // MOCK_METRIC_UUIDS[1]

const fence = (obj) => "```chart\n" + JSON.stringify(obj) + "\n```";

/** One block each, as a model would write them. */
export const MOCK_CHART_BLOCKS = {
	// An absolute interval: the caption names it, and reopening the conversation tomorrow draws the same hours.
	absolute: fence({ series: [`vm.${U1}.cpu`, `vm.${U2}.cpu`], from: "2026-12-14T12:00:00Z", to: "2026-12-14T18:00:00Z" }),
	// A relative window: drawn for the last six hours at the moment it is drawn ("live window, drawn now HH:MM").
	relative: fence({ series: ["hw.inlet", "hw.ctrl"], range: "6h" }),
	// A well-shaped name the broker's list does not have: falls back to the JSON as code.
	unknown: fence({ series: [`vm.${U1}.gpu_temp`], range: "1h" }),
};

/** The texts of the chart entries (each a whole assistant message). `seven` holds seven blocks in ONE entry: six are drawn
 *  (lazily), the seventh says "not drawn: 6 charts per view" and offers "draw". */
export const MOCK_CHART_TEXTS = {
	absolute: `CPU of web-01 and its neighbour over yesterday afternoon:\n\n${MOCK_CHART_BLOCKS.absolute}\n\nThe two lines move together.`,
	relative: `The inlet and the controller now:\n\n${MOCK_CHART_BLOCKS.relative}`,
	unknown: `A series the store does not keep:\n\n${MOCK_CHART_BLOCKS.unknown}`,
	// A paragraph that CLAIMS the console's provenance: model text, so it must never get the console's frame.
	claim: "drawn by the console from broker data · hw.inlet · 2026-12-14 12:00–18:00 UTC",
	seven: ["hw.inlet", "hw.cpu1", "hw.cpu2", "hw.ctrl", "hw.ctrl.slot", "hw.pcizone.max", `vm.${U1}.mem_used_mib`]
		.map((s, i) => `Chart ${i + 1}:\n\n${fence({ series: [s], range: "24h" })}`).join("\n\n"),
};
