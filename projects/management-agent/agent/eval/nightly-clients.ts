// nightly-clients.ts: the nightly's small HTTP clients (the agent's busy flag and the lazily warmed shadow clef client), RSI R0
// Task 9, moved out of nightly.ts in RSI R1 Task 12 fix round 1.
//
// Why a module of its own: eval/lab.ts (the lab child) needs agentBusy and clefFromEnv, and nightly.ts statically imports lab.ts
// (listCandidates for the Monday clause). lab.ts once took them with a top-level `await import("./nightly.ts")`: an import cycle
// in which that await never settles, so Node ended the child with exit 13 before any lab work. This file imports NEITHER
// lab.ts NOR nightly.ts (only clef.ts, clef-types.ts and review.ts), so every importer gets it without a cycle. nightly.ts
// re-exports everything here under the same names, so its callers and tests are unchanged.
import { clefClient } from "./clef.ts";
import type { ClefClient } from "./clef-types.ts";
import { oneLineText } from "./review.ts";

/** One stderr line, control characters replaced (every printed message is one line). */
const say = (m: string) => process.stderr.write(oneLineText(m) + "\n");

// ---- clef wiring (Rulings 10 and 11) -------------------------------------------------------------------------------------

/** The warm-up's own limit: a cold load of a 9B model can take tens of seconds; the per-question timeout (20 s) cannot cover it. */
export const WARMUP_TIMEOUT_MS = 120_000;

/** The agent's busy flag, read as the runner reads it. True (busy) on anything but HTTP 200 with `busy: false`. */
export async function agentBusy(agentUrl: string, token: string, fetchFn: typeof fetch = fetch): Promise<boolean> {
	try {
		const r = await fetchFn(`${agentUrl.replace(/\/+$/, "")}/api/status`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15_000) });
		if (!r.ok) return true;
		const j: any = await r.json();
		return j?.busy !== false;
	} catch { return true; }
}

/**
 * Wrap a clefClient with the lazy warm-up and an unconditional unload. `inner` asks the questions (its busy check before every
 * call, its packing and limits are unchanged); this wrapper only adds: (1) before the burst's first question, one load-only call
 * (POST /api/chat with no messages, Ollama's documented "load the model"), sent only when isBusy() answers false, with its own
 * WARMUP_TIMEOUT_MS; its time is reported through `log`; (2) when the warm-up fails or the agent is busy, every question of the
 * burst answers null without a call; (3) unload() calls the inner unload and, when a warm-up was sent, sends its own keep_alive 0
 * as well (best effort), so a warm-up with no question after it never leaves clef loaded. Never throws.
 */
export function lazyClef(o: { ollamaUrl: string; model: string; token: string; isBusy: () => Promise<boolean>; fetchFn?: typeof fetch; log?: (m: string) => void; inner?: ClefClient; warmupMs?: number }): ClefClient {
	const f = o.fetchFn ?? fetch;
	const base = o.ollamaUrl.replace(/\/v1\/?$/, "").replace(/\/$/, "");
	const headers = { "content-type": "application/json", ...(o.token ? { authorization: `Bearer ${o.token}` } : {}) };
	const inner = o.inner ?? clefClient({ ollamaUrl: o.ollamaUrl, model: o.model, token: o.token, isBusy: o.isBusy, fetchFn: o.fetchFn });
	const log = o.log ?? say;
	let state: "cold" | "warm" | "off" = "cold";
	let sent = false; // a warm-up request went out since the last unload (the model may be loaded)
	async function warm(): Promise<boolean> {
		if (state !== "cold") return state === "warm";
		let busy = true;
		try { busy = await o.isBusy(); } catch { busy = true; }
		if (busy) { state = "off"; log("clef: not loaded, the agent is busy; intake goes on without clef"); return false; }
		const t0 = Date.now();
		sent = true;
		try {
			const r = await f(`${base}/api/chat`, { method: "POST", headers, signal: AbortSignal.timeout(o.warmupMs ?? WARMUP_TIMEOUT_MS), body: JSON.stringify({ model: o.model, messages: [] }) });
			if (!r.ok) { state = "off"; log(`clef: warm-up refused (HTTP ${r.status}); intake goes on without clef`); return false; }
			try { await r.text(); } catch { /* the body only says "load" */ }
			state = "warm";
			log(`clef: loaded in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
			return true;
		} catch (e: any) {
			state = "off";
			log(`clef: warm-up failed after ${((Date.now() - t0) / 1000).toFixed(1)} s (${String(e?.name === "TimeoutError" ? "timeout" : e?.message ?? e).slice(0, 80)}); intake goes on without clef`);
			return false;
		}
	}
	return {
		async verdict(items) { return (await warm()) ? inner.verdict(items) : new Map(items.map((i) => [i.id, null])); },
		async injection(items) { return (await warm()) ? inner.injection(items) : new Map(items.map((i) => [i.id, null])); },
		async predict(items) { return (await warm()) ? inner.predict(items) : new Map(items.map((i) => [i.id, null])); },
		async unload() {
			try { await inner.unload(); } catch { /* best effort */ }
			if (sent) {
				sent = false;
				try { await f(`${base}/api/chat`, { method: "POST", headers, signal: AbortSignal.timeout(15_000), body: JSON.stringify({ model: o.model, keep_alive: 0 }) }); }
				catch { /* the model then unloads on Ollama's own idle timer */ }
			}
			state = "cold"; // the next burst warms again
		},
		probe: () => inner.probe(),
	};
}

/** The shadow clef client as the nightly's environment describes it (AGENT_API_TOKEN, AGENT_LLM_TOKEN, EVAL_CLEF_MODEL, optional
 *  AGENT_URL and EVAL_LLM_URL), or undefined with one line said when a value is missing. Shared by `intake` and trials-night's
 *  `queue` (RSI R1 E4), so both ask in the same way: lazy warm-up, busy check before every call, unload at the end. */
export function clefFromEnv(env: NodeJS.ProcessEnv = process.env): ClefClient | undefined {
	const agentUrl = env.AGENT_URL ?? "http://localhost:8470";
	const apiToken = env.AGENT_API_TOKEN ?? "", llmToken = env.AGENT_LLM_TOKEN ?? "", model = env.EVAL_CLEF_MODEL ?? "";
	if (!apiToken || !llmToken || !model) { say("clef: off (no agent token, LLM token or clef model); the step goes on without clef"); return undefined; }
	return lazyClef({ ollamaUrl: env.EVAL_LLM_URL ?? "http://127.0.0.1:11435/v1", model, token: llmToken, isBusy: () => agentBusy(agentUrl, apiToken) });
}
