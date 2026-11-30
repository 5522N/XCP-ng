// spike.ts: a throwaway feasibility test for the lab-host management-agent plan (2026-11-29).
// Questions it answers:
//   1. Does pi-durable 1.7.0 drive a LOCAL Ollama model through pi-ai's OpenAI-completions API?
//   2. Does the model call a custom tool (defineTool) and use its result?
//   3. Does the conversation survive a process restart on SQLite storage (run phase "b" after "a")?
// The tool returns CANNED data: no credentials, no contact with the host.
// Usage: node spike.ts a|b   (env MODEL overrides the Ollama model id)
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels, createProvider, type Model } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { AssistantEntry, createRegistry, defineExtension, defineTool, Harness } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { obj, str } from "@earendil-works/pi-schema";

const context = BACKGROUND_CONTEXT;
const phase = process.argv[2] ?? "a";
const modelId = process.env.MODEL ?? "qwen3.6:35b-a3b-mlx-bf16";
const base = process.env.OLLAMA ?? "http://127.0.0.1:11434/v1";

// Keyless local provider, as in pi-ai's README (createProvider section).
const model: Model<"openai-completions"> = {
	id: modelId, name: modelId, api: "openai-completions", provider: "ollama", baseUrl: base,
	reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 32768, maxTokens: 4096,
};
const models = createModels();
models.setProvider(createProvider({
	id: "ollama", name: "Ollama", baseUrl: base,
	auth: { apiKey: { name: "Ollama", resolve: async () => ({ auth: { apiKey: "ollama" } })  /* a dummy key: the OpenAI-completions API refuses an empty one; Ollama ignores it */ } },
	models: [model], api: openAICompletionsApi(),
}));

// One read-only tool with canned VM data, shaped like the XO REST fields the real tool would use.
let toolCalls = 0;
const vmList = defineTool({
	name: "vm_list",
	description: "List the virtual machines on the XCP-ng host lab-host with power state and IP. Optional filter by power state.",
	parameters: obj({ power_state: str({ description: "Running, Halted or any" }) }),
	replay: "safe",
	execute: async (args) => {
		toolCalls++;
		const vms = [
			{ name: "xo", power_state: "Running", ip: "192.0.2.8", os: "Debian 12" },
			{ name: "win-srv-01", power_state: "Running", ip: "192.0.2.101", os: "Windows Server 2019" },
			{ name: "rhel-01", power_state: "Running", ip: "192.0.2.17", os: "RHEL 9.8" },
			{ name: "agent-lab-01", power_state: "Halted", ip: null, os: "Rocky Linux 10" },
		].filter((v) => !args.power_state || args.power_state === "any" || v.power_state === args.power_state);
		return { output: [{ type: "text", text: JSON.stringify(vms) }] };
	},
});
const registry = createRegistry();
registry.install(defineExtension({ name: "vmh000-spike", tools: [vmList] }));

const storage = await openNodeSqliteStorage(new URL("./spike.sqlite", import.meta.url).pathname);
const harness = await Harness.open(storage, { models, registry }, context);
const root = await harness.root(context, { agent: { model: { provider: "ollama", modelId } } });

const prompt = phase === "a"
	? "Which VMs on lab-host are running right now, and what are their IPs? Use your tool."
	: "Without calling any tool: which VM did you tell me was halted, and which OS does it run?";
const t0 = Date.now();
const settled = await (await root.submit({ type: "input", content: prompt, requestId: `spike-${phase}` }, context)).wait(context);
console.log(`phase ${phase} model ${modelId} status ${settled.status} in ${((Date.now() - t0) / 1000).toFixed(1)} s, tool calls ${toolCalls}`);
if (settled.status === "done" && settled.type === "input") {
	const answer = await root.commit((tx) => tx.entry(AssistantEntry, settled.answer), context);
	const msg: any = answer?.model?.[0];
	const text = Array.isArray(msg?.content) ? msg.content.filter((c: any) => c.type === "text").map((c: any) => c.text).join("") : msg?.content;
	console.log("ANSWER:", text);
} else console.log("SETTLED:", JSON.stringify(settled).slice(0, 800));
console.log("usage:", JSON.stringify(await harness.usage(context)));
await harness.close(context);
