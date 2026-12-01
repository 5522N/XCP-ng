// duties-test.ts: unit tests for the standing duties' own logic (src/duties.ts), with no broker, no model, no host and
// no durable store. Run: node projects/management-agent/agent/tests/duties-test.ts   (PASS/FAIL per check; exit 1 on a failure)
// The broker is faked by replacing global fetch, so each duty's check() sees exactly the reply a test gives it.
// duties.ts reads the container's SITE_* environment at import (src/site.ts), so made-up documentation values are set
// first and the module is imported afterwards (a static import would run before these lines).
for (const [k, v] of Object.entries({ SITE_HOST_NAME: "lab-host", SITE_DOM0: "192.0.2.10", SITE_XO: "192.0.2.11", SITE_AGW: "192.0.2.12", SITE_LAN_PREFIX: "192.0.2", SITE_SBX_PREFIX: "10.99" }))
	process.env[k] ??= v;
const { DUTIES, feedText } = await import("../src/duties.ts");

let fails = 0;
const check = (name: string, ok: boolean, detail = "") => { if (!ok) fails++; console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : `: ${detail}`}`); };
/** The durable runtime hands a duty its previous state deep-frozen (pi-durable cached-storage freeze()). */
const deepFreeze = <T>(o: T): T => { if (o && typeof o === "object") { for (const v of Object.values(o)) deepFreeze(v); Object.freeze(o); } return o; };
/** Fake broker: GET /v1/<verb> answers with replies[verb]. */
let replies: Record<string, unknown> = {};
globalThis.fetch = (async (url: string) => {
	const verb = String(url).replace(/^.*\/v1\//, "");
	return Object.hasOwn(replies, verb) ? new Response(JSON.stringify(replies[verb]), { status: 200 }) : new Response(JSON.stringify({ error: "not found" }), { status: 404 });
}) as unknown as typeof fetch;
const deps: any = { broker: { url: "http://broker.invalid", token: "t" }, ollamaUrl: "http://llm.invalid/v1", modelId: "m", dbFile: "/nonexistent", statSize: () => undefined, logAlerts: false, log: () => {} };

// F03: the feed-text choke point (every event text and status summary goes through feedText before the commit).
check("F03: feedText shows controls as visible escapes and makes one line; ordinary text unchanged",
	feedText("a\x1b[2Kb\nfake item\u009b") === "a\\x1b[2Kb fake item\\x9b" && feedText("host health: 12/12 checks pass") === "host health: 12/12 checks pass", feedText("a\x1b[2Kb\nfake item\u009b"));
check("F03: feedText still redacts secret shapes", feedText("XO_TOKEN=abcdefgh1234") === "XO_TOKEN=[REDACTED]", feedText("XO_TOKEN=abcdefgh1234"));

// E008: the autopilot duty reports "not running" once when it starts and once when it ends, not on every 2-minute run.
{
	const ap = DUTIES.autopilot;
	replies = { autopilot: { running: false } };
	const a1 = await ap.check(null, deps);
	const a2 = await ap.check(deepFreeze(structuredClone(a1.state)), deps);
	replies = { autopilot: { running: true, enabled: true, recent: [], breaker: {}, halted_waiting: {}, liveness: {} } };
	const a3 = await ap.check(deepFreeze(structuredClone(a2.state)), deps);
	const a4 = await ap.check(deepFreeze(structuredClone(a3.state)), deps);
	check("E008: autopilot not running: one alert when it starts, none on the next run",
		a1.events.length === 1 && a1.events[0].level === "alert" && !a1.ok && a2.events.length === 0 && !a2.ok, JSON.stringify([a1.events, a2.events]));
	check("E008: autopilot running again: one 'recovered' event, then quiet",
		a3.events.length === 1 && a3.events[0].level === "recovered" && /autopilot/.test(a3.events[0].text) && a3.ok && a4.events.length === 0, JSON.stringify([a3.events, a4.events]));
}

console.log(fails ? `RESULT ${fails} FAILED` : "RESULT all passed");
process.exit(fails ? 1 : 0);
