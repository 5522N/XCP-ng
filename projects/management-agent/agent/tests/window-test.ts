// window-test.ts: phase 10 stage 3, the agent's side of delegated windows (skills.ts openWindowFor). A tiny fake broker
// answers /v1/delegations?open=1; the check must find this conversation's window, ignore others, treat a broker without
// the route (404) as "no windows", and fail CLOSED on any other failure. Run: node agent/tests/window-test.ts
import { createServer } from "node:http";
// skills.ts reads the site at import: documentation-range placeholders, as the other agent tests use.
Object.assign(process.env, { SITE_HOST_NAME: "lab-host", SITE_DOM0: "192.0.2.10", SITE_XO: "192.0.2.8", SITE_AGW: "192.0.2.9", SITE_LAN_PREFIX: "192.0.2", SITE_SBX_PREFIX: "10.99" });
const { openWindowFor } = await import("../src/skills.ts");

let mode: "windows" | "none" | "404" | "500" | "garbage" = "windows";
const srv = createServer((req, res) => {
	if (!req.url?.startsWith("/v1/delegations")) { res.writeHead(404, { "content-type": "application/json" }); res.end('{"error":"no route"}'); return; }
	if (mode === "404") { res.writeHead(404, { "content-type": "application/json" }); res.end('{"error":"no route"}'); return; }
	if (mode === "500") { res.writeHead(500, { "content-type": "application/json" }); res.end('{"error":"boom"}'); return; }
	res.writeHead(200, { "content-type": "application/json" });
	res.end(mode === "garbage" ? '{"not":"a list"}' : JSON.stringify(mode === "none" ? [] : [{ id: "w-abc123", conversation: "dev-work", end: "2099-01-01T00:00:00Z" }]));
});
await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
const cfg = { url: `http://127.0.0.1:${(srv.address() as any).port}`, token: "t".repeat(40) };
let fails = 0;
const check = (name: string, ok: boolean, detail = "") => { if (!ok) fails++; console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` · ${detail}` : ""}`); };

check("the conversation holding a window is found", (await openWindowFor(cfg, "dev-work"))?.id === "w-abc123");
check("another conversation holds no window", (await openWindowFor(cfg, "other")) === undefined);
check("no owner name: no window", (await openWindowFor(cfg, undefined)) === undefined);
mode = "none"; check("no open windows: none", (await openWindowFor(cfg, "dev-work")) === undefined);
mode = "404"; check("a broker without the route (404) has no windows", (await openWindowFor(cfg, "dev-work")) === undefined);
mode = "500"; check("any other broker failure fails CLOSED (treated as a window)", (await openWindowFor(cfg, "dev-work")) !== undefined);
mode = "garbage"; check("an answer that is not a list fails CLOSED", (await openWindowFor(cfg, "dev-work")) !== undefined);
srv.close();
console.log(fails ? `${fails} check(s) FAILED` : "ALL PASS");
process.exit(fails ? 1 : 0);
