// send-request.ts: what became of ONE console send, by its own request id (Atlas Task 18; Codex final review H1, state review ST-7).
//
// The console POSTs each message with a request id it makes once (crypto.randomUUID()) and keeps through Retry. pi-durable stores
// that id on the submission (SubmissionRecord.requestId, scoped to the conversation) and answers a repeated id with the SAME
// submission, so the id names exactly one send. This module reads that record and reduces it to what the console needs to settle
// the send: its state and, once the input is in the transcript, its entry id. Nothing else of the record (no text, no reason or
// detail, no answer id) leaves here: the console settles a send ONLY when its own id maps to an entry, never by matching text
// (two clients sending the same words must not settle each other's sends).
//
// Used by ui.ts (GET /api/conversations/<name>/requests/<request_id>) and main.ts (the POST's reply carries the same view).
// Pure apart from the one read in readRequest; no import, so the test drives it with a fake pi-durable conversation.

/** The console's request id form: crypto.randomUUID()'s lower-case UUID. The route refuses anything else (400). */
export const REQUEST_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * A send's state, as the console reads it:
 *   queued     admitted, not yet in the transcript (the conversation was busy); no entry yet
 *   placed     in the transcript, owned by the run in progress; `entry` is its transcript entry
 *   done       in the transcript and settled (answered, or ended without an answer after it was placed); `entry` as above
 *   withdrawn  admitted but ended before it was ever placed (pi-durable's "unanswered" with no entry: a conversation abort
 *              withdraws queued inputs). It never reached the transcript, and a Retry with the same id cannot deliver it
 *              (pi-durable answers a known request id with the existing submission), so the console treats it as not sent.
 *   unknown    pi-durable has no input submission with this id in this conversation (never received, or not a console send)
 */
export type RequestState = "queued" | "placed" | "done" | "withdrawn" | "unknown";
export type RequestView = { state: RequestState; entry?: number };

/** An entry id as the console may use it: a positive safe integer (pi-durable's EntryId is a number), else left out. */
const entryOf = (x: unknown) => (typeof x === "number" && Number.isSafeInteger(x) && x > 0 ? { entry: x } : {});

/**
 * pi-durable's submission record (or undefined) → { state, entry? }. Only `type: "input"` records count: a passive write or a
 * continue is never a console send. An unanswered input WITH an entry was placed before it ended (an aborted run): it is in the
 * transcript, so it reads as done. Any status this module does not know reads as unknown.
 */
export function requestView(rec: any): RequestView {
	if (!rec || typeof rec !== "object" || rec.type !== "input") return { state: "unknown" };
	switch (rec.status) {
		case "queued": return { state: "queued" };
		case "placed": return { state: "placed", ...entryOf(rec.entry) };
		case "done": return { state: "done", ...entryOf(rec.entry) };
		case "unanswered": return rec.entry !== undefined ? { state: "done", ...entryOf(rec.entry) } : { state: "withdrawn" };
		default: return { state: "unknown" };
	}
}

/**
 * The view of a submission just admitted (main.ts's POST …/messages: its reply carries `state` and, once placed, `entry`, so the
 * console can settle the send at once). `sub` is pi-durable's Submission handle. A failed status read gives {} (the reply then
 * says nothing of it, and the console asks the requests route instead): the send itself was admitted, so the POST must not fail.
 */
export async function submittedView(sub: { status: (context: any) => Promise<unknown> }, context: unknown): Promise<RequestView | Record<string, never>> {
	try { return requestView(await sub.status(context)); } catch { return {}; }
}

/**
 * Read one send's record: pi-durable's `tx.submissionByRequest(conversationId, requestId)` inside a commit of the conversation
 * (Harness and Conversation expose the lookup only on the transaction; a commit that writes nothing is discarded by pi-durable,
 * so this stores nothing, as main.ts's answerText read does). `conv` is a pi-durable Conversation (its `id` and `commit`);
 * `requestId` must already have passed REQUEST_ID_RE. A storage failure rejects: the caller answers it.
 */
export async function readRequest(conv: { id: unknown; commit: (cb: (tx: any) => unknown, context: any) => Promise<unknown> }, requestId: string, context: unknown): Promise<RequestView> {
	const rec = await conv.commit((tx: any) => tx.submissionByRequest(conv.id, requestId), context);
	return requestView(rec);
}
