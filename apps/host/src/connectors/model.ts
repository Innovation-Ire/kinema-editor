import { HostError } from "../db/repository.ts";
export interface ModelInput {
	role: "user" | "assistant";
	content:
		| string
		| Array<{ type: "input_text"; text: string } | { type: "input_image"; image_url: string; detail: "low" }>;
}
export interface ModelTurn {
	text: string;
	inputTokens: number;
	outputTokens: number;
}
export interface AgentModel {
	turn(
		input: readonly ModelInput[],
		instructions: string,
		signal: AbortSignal,
		onProgram?: () => Promise<void>,
	): Promise<ModelTurn>;
}
function modelError(status: number) {
	if (status === 401) return new HostError("model_sign_in", "Reconnect ChatGPT and try again.");
	if (status === 403) return new HostError("model_denied", "This account can’t use GPT-6.3 Astra High.");
	if (status === 429)
		return new HostError("model_limited", "ChatGPT usage limit reached. Try again later.", 429);
	return new HostError("model_request_failed", `ChatGPT request failed (${status}). Try again.`, 502);
}
export class PlanModel implements AgentModel {
	private model: string | null = null;
	get verified() {
		return this.model !== null;
	}
	private generation = 0;
	private disconnected = new AbortController();
	constructor(
		private readonly accessToken: () => Promise<string>,
		private readonly fetcher: (input: string | URL, init?: RequestInit) => Promise<Response> = fetch,
		private readonly maxEventBytes = 2_000_000,
	) {}
	/** A successful actual High turn is required; no slug guess, API-key or alternate-model fallback. */
	async verifyCapability(signal: AbortSignal): Promise<{ displayName: string; slug: string }> {
		this.model = null;
		const generation = ++this.generation;
		const response = await this.fetcher("https://api.openai.com/v1/models", {
			headers: { Authorization: `Bearer ${await this.accessToken()}` },
			signal,
			redirect: "error",
		});
		if (!response.ok) throw modelError(response.status);
		const catalog = (await response.json()) as {
			models?: Array<{ display_name: string; slug: string; visibility: string }>;
		};
		const matches = catalog.models?.filter(
			(model) =>
				["GPT-6.3 Astra", "GPT-6.3-Astra"].includes(model.display_name) && model.visibility === "list",
		);
		if (matches?.length !== 1 || !matches[0]?.slug)
			throw new HostError("model_unavailable", "GPT-6.3 Astra is not available to this account.");
		const model = matches[0];
		await this.request(
			model.slug,
			[{ role: "user", content: "Reply OK." }],
			"Confirm this High reasoning turn with a short reply.",
			signal,
		);
		if (generation !== this.generation) throw new Error("Model connection changed during verification");
		this.model = model.slug;
		return { displayName: model.display_name, slug: model.slug };
	}
	invalidate() {
		this.disconnected.abort();
		this.disconnected = new AbortController();
		this.generation++;
		this.model = null;
	}
	async turn(
		input: readonly ModelInput[],
		instructions: string,
		signal: AbortSignal,
		onProgram?: () => Promise<void>,
	): Promise<ModelTurn> {
		if (!this.model) throw new Error("Verify GPT-6.3 Astra High access for the connected account first");
		return this.request(this.model, input, instructions, signal, onProgram);
	}
	private async request(
		model: string,
		input: readonly ModelInput[],
		instructions: string,
		signal: AbortSignal,
		onProgram?: () => Promise<void>,
	): Promise<ModelTurn> {
		for (const message of input) {
			if (!["user", "assistant"].includes(message.role)) throw new Error("Unsupported model input role");
			if (typeof message.content === "string") continue;
			if (!Array.isArray(message.content)) throw new Error("Unsupported model input");
			for (const part of message.content) {
				if (part.type === "input_text" && typeof part.text === "string") continue;
				if (
					part.type === "input_image" &&
					/^data:image\/(jpeg|png);base64,[A-Za-z0-9+/]+={0,2}$/.test(part.image_url)
				)
					continue;
				throw new Error(
					"Only locally extracted stills and text are supported; audio and video inputs are prohibited",
				);
			}
		}
		signal = AbortSignal.any([signal, this.disconnected.signal]);
		const response = await this.fetcher("https://api.openai.com/v1/responses", {
			method: "POST",
			redirect: "error",
			signal,
			headers: { Authorization: `Bearer ${await this.accessToken()}`, "Content-Type": "application/json" },
			body: JSON.stringify({
				model,
				reasoning: { effort: "high" },
				store: false,
				stream: true,
				instructions,
				input,
			}),
		});
		if (!response.ok || !response.body) throw modelError(response.status);
		const reader = response.body.getReader();
		const decoder = new TextDecoder();
		let buffer = "";

		let tail = "";
		const parse = async (block: string): Promise<ModelTurn | null> => {
			if (Buffer.byteLength(block) > this.maxEventBytes) throw new Error("Oversized model event");
			const data = block
				.split("\n")
				.filter((line) => line.startsWith("data:"))
				.map((line) => line.slice(5).trimStart())
				.join("\n");
			if (!data || data === "[DONE]") return null;
			const event = JSON.parse(data) as {
				type: string;
				delta?: string;
				response?: {
					status?: string;
					output?: Array<{ type: string; content?: Array<{ type: string; text?: string }> }>;
					usage?: { input_tokens?: number; output_tokens?: number };
				};
			};
			if (["error", "response.failed", "response.incomplete"].includes(event.type))
				throw new Error("Model did not complete the turn");
			if (event.type === "response.output_text.delta" && onProgram && typeof event.delta === "string") {
				tail += event.delta;
				if (/"program"\s*:\s*"/.test(tail)) {
					await onProgram();
					onProgram = undefined;
				}
				tail = tail.slice(-64);
			}
			if (event.type !== "response.completed") return null;
			if (event.response?.status !== "completed") throw new Error("Model did not complete the turn");
			const text = event.response.output
				?.filter((item) => item.type === "message")
				.flatMap((item) => item.content ?? [])
				.filter((part) => part.type === "output_text")
				.map((part) => part.text ?? "")
				.join("");
			const inputTokens = event.response.usage?.input_tokens;
			const outputTokens = event.response.usage?.output_tokens;
			if (
				!text ||
				!Number.isSafeInteger(inputTokens) ||
				!Number.isSafeInteger(outputTokens) ||
				(inputTokens as number) < 0 ||
				(outputTokens as number) < 0
			)
				throw new Error("Model result or usage is missing");
			return { text, inputTokens: inputTokens as number, outputTokens: outputTokens as number };
		};
		try {
			for (;;) {
				signal.throwIfAborted();
				const { done, value } = await reader.read();
				if (done) break;
				buffer += decoder.decode(value, { stream: true });
				buffer = buffer.replace(/\r\n/g, "\n");
				let boundary = buffer.indexOf("\n\n");
				while (boundary !== -1) {
					const result = await parse(buffer.slice(0, boundary));
					buffer = buffer.slice(boundary + 2);
					if (result) return result;
					boundary = buffer.indexOf("\n\n");
				}
				if (buffer.length > this.maxEventBytes) throw new Error("Oversized model event");
			}
			buffer += decoder.decode();
			const result = buffer.trim() ? await parse(buffer) : null;
			if (result) return result;
			throw new Error("Model stream ended before response.completed");
		} finally {
			await reader.cancel();
			reader.releaseLock();
		}
	}
}
