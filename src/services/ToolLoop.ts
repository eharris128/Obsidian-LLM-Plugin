// The tool-calling loop, over a shared provider adapter. One loop for every provider that can call
// tools (Claude, OpenAI-compatible, Gemini), replacing the two copies the agent used to have.
//
// Each turn asks the model for a reply, streams its text to the UI, and, if it stopped to call tools,
// runs them and sends the results back for the next turn. The adapter keeps what each provider needs to
// see again (Claude's signed thinking blocks, Gemini's signatures), so the assistant turn is sent back
// exactly as `collect` returns it.
//
// No Obsidian imports: permissions and tool execution are passed in as `execute`, so this can be tested.

import { streamWithRetry, type StreamOptions } from "services/ChatProviders";
import {
	collect,
	type ChatMessage,
	type ChatRequest,
	type Provider,
	type StreamEvent,
	type ToolCallBlock,
	type ToolDefinition,
	type ToolResultBlock,
} from "vendor/providers";

export interface ToolOutcome {
	text: string;
	/** The call failed or was refused; the model is told so. */
	isError: boolean;
}

export interface ToolLoopCallbacks {
	/** Called once before the first request. */
	onStart: () => void;
	/** Each piece of the model's text as it arrives. */
	onChunk: (text: string) => void;
	/** Between running tools and the next request. */
	onThinking: () => void;
	/** Just before a tool runs. */
	onToolStart?: (toolName: string, input: Record<string, unknown>) => void;
	/** Total tokens used so far this turn, after each model reply. */
	onUsage?: (inputTokens: number, outputTokens: number) => void;
}

export interface ToolLoopOptions {
	provider: Provider;
	/** The first request: model, system prompt, the conversation so far, limits. `tools` and `signal` are added here. */
	request: ChatRequest;
	tools: ToolDefinition[];
	/** Tool-call rounds allowed before the loop stops. */
	maxToolCalls: number;
	callbacks: ToolLoopCallbacks;
	/** Runs one call (permission check included) and says what to tell the model. Not called for a call whose input was invalid JSON. */
	execute: (call: { name: string; input: Record<string, unknown> }) => Promise<ToolOutcome>;
	signal?: AbortSignal;
	streamOptions?: StreamOptions;
}

/** Wraps a stream so each text piece also goes to `onText`. */
async function* tapText(source: AsyncIterable<StreamEvent>, onText: (text: string) => void) {
	for await (const event of source) {
		if (event.type === "text") onText(event.text);
		yield event;
	}
}

/** What a model that only called tools, and said nothing, is shown instead of an empty bubble. */
export function synthesizeConfirmation(summaries: string[]): string {
	if (summaries.length === 1) return `Done — ${summaries[0].toLowerCase()}.`;
	const lines = summaries.map((s) => `- ${s}`).join("\n");
	return `Done — here's what I did:\n${lines}`;
}

export function toolLimitMessage(maxToolCalls: number): string {
	return `Agent stopped after reaching the maximum of ${maxToolCalls} tool call(s). You can raise this limit in Settings → Tools.`;
}

/** Runs the loop and returns all the text the model wrote (or a confirmation if it wrote none). */
export async function runToolLoop(options: ToolLoopOptions): Promise<string> {
	const { provider, tools, maxToolCalls, callbacks, execute, signal } = options;
	const messages: ChatMessage[] = [...options.request.messages];
	let fullText = "";
	let toolCallCount = 0;
	let totalInput = 0;
	let totalOutput = 0;
	const summaries: string[] = [];
	const onText = (text: string) => {
		fullText += text;
		callbacks.onChunk(text);
	};

	callbacks.onStart();
	for (let turn = 0; ; turn++) {
		if (signal?.aborted) break;
		if (turn > 0) callbacks.onThinking();

		const request: ChatRequest = { ...options.request, messages, tools, ...(signal ? { signal } : {}) };
		const response = await collect(tapText(streamWithRetry(provider, request, { ...options.streamOptions, signal }), onText));

		if (response.usage) {
			totalInput += response.usage.inputTokens;
			totalOutput += response.usage.outputTokens;
		}
		callbacks.onUsage?.(totalInput, totalOutput);

		// Stop pressed while the reply was streaming: don't run tools the user no longer wants.
		if (signal?.aborted) break;

		if (response.stopReason !== "tool_calls" || response.toolCalls.length === 0) break;
		if (toolCallCount >= maxToolCalls) {
			// Say why the agent halted, unless the model already said something.
			if (fullText === "") onText(toolLimitMessage(maxToolCalls));
			break;
		}

		const results: ToolResultBlock[] = [];
		for (const call of response.toolCalls) {
			const outcome = await runOne(call, execute, callbacks);
			summaries.push(outcome.text);
			results.push({ type: "tool_result", callId: call.id, content: outcome.text, ...(outcome.isError ? { isError: true } : {}) });
		}
		// The assistant turn goes back as the adapter returned it (text, signed thinking, tool calls in order).
		messages.push({ role: "assistant", content: response.content });
		messages.push({ role: "user", content: results });
		toolCallCount++;
	}

	// A model that only called tools and stopped gets a confirmation, so the user never sees an empty bubble.
	if (fullText === "" && summaries.length > 0) onText(synthesizeConfirmation(summaries));
	return fullText;
}

async function runOne(
	call: ToolCallBlock,
	execute: ToolLoopOptions["execute"],
	callbacks: ToolLoopCallbacks,
): Promise<ToolOutcome> {
	const input = (call.input !== null && typeof call.input === "object" && !Array.isArray(call.input) ? call.input : {}) as Record<string, unknown>;
	callbacks.onToolStart?.(call.name, input);
	if (call.invalidInput !== undefined) {
		// The model's arguments were cut off or malformed. Running the tool with {} could do the wrong thing.
		return { text: `Error: the input for ${call.name} wasn't valid JSON, so the tool was not run. Call it again with valid JSON.`, isError: true };
	}
	try {
		const outcome = await execute({ name: call.name, input });
		// Some providers reject an empty tool result.
		return outcome.text === "" ? { ...outcome, text: "(no output)" } : outcome;
	} catch (e) {
		// A tool that throws is a failed tool, not a failed reply: tell the model and let it carry on.
		return { text: `Error: ${e instanceof Error ? e.message : String(e)}`, isError: true };
	}
}
