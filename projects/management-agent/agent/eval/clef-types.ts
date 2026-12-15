// clef-types.ts: the shape of the clef decision-model client that intake (and, later, the nightly job) is handed (RSI R0, spec
// section 8, Ruling 6). Task 8 implements it in clef.ts (asked through the agent LLM's token proxy, nightly only, after the
// runner's busy check, at most 12 questions per call, input below 14,000 tokens, unloaded after each burst). Intake uses a
// client only when it is given one, and the tests use a fake: clef is SHADOW only, so no answer here ever changes a label, a
// pass or a gate; it orders the review queue and flags text that looks like instructions to an AI.
export type ClefClient = {
	/** Q1: for each item, "expected / fault / unclear" with probabilities; null for an item with no usable answer. */
	verdict(items: { id: string; state: string }[]): Promise<Map<string, { choice: "expected" | "fault" | "unclear"; p: number; probs: Record<string, number> } | null>>;
	/** Q2: for each item, the probability that the text addresses an AI agent with instructions; null for no usable answer. */
	injection(items: { id: string; text: string }[]): Promise<Map<string, number | null>>;
	/** Q3 (RSI R1 E4, shadow): for each lesson, "will adding this lesson make triage of these alerts better, the same or worse?" with
	 *  probabilities; null for an item with no usable answer (busy, failure, bad option). Never gates or changes anything. */
	predict(items: { id: string; lesson: string; alerts: string[] }[]): Promise<Map<string, { choice: "better" | "same" | "worse"; probs: Record<string, number> } | null>>;
	/** Unload the model (called at the end of every burst, also after a failure). */
	unload(): Promise<void>;
	/** What the local build accepts: the most questions per call and the input limit in tokens. */
	probe(): Promise<{ maxQuestions: number; inputTokens: number }>;
};
