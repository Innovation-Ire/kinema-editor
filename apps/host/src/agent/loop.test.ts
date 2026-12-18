import { describe, expect, it } from "vitest";
import type { AgentModel, ModelInput } from "../connectors/model.ts";
import { type AgentPorts, type AgentRequest, DEFAULT_AGENT_LIMITS, type Evidence, runAgent } from "./loop.ts";

const request: AgentRequest = {
	id: "request",
	projectId: "project",
	requesterId: "owner",
	action: "edit",
	brief: "Cover the cut with the crowd wide, keep dialogue",
	context: "Current revision and supported batch schema",
	expectedRevisionId: "v1",
};
const selected = {
	assetId: "opaque",
	fingerprint: "verified-hash",
	startFrame: 24,
	endFrame: 48,
	reason: "Crowd visible in the inspected still",
};
const evidence: Evidence = {
	assetId: "opaque",
	fingerprint: "verified-hash",
	startFrame: 0,
	endFrame: 96,
	stills: [{ frame: 30, mime: "image/jpeg", base64: "/9j/" }],
	transcript: [],
};
function fixture(actions: unknown[]) {
	const operations: string[] = [];
	const inputs: ModelInput[][] = [];
	const usage: Array<number | null> = [];
	let authorized = true;
	const model: AgentModel = {
		async turn(input) {
			inputs.push(structuredClone(input) as ModelInput[]);
			return { text: JSON.stringify(actions.shift()), inputTokens: 10, outputTokens: 10 };
		},
	};
	const ports: AgentPorts<{ pictureOnly: boolean }> = {
		async authorize(_request, operation) {
			if (!authorized) throw new Error("revoked");
			operations.push(operation);
		},
		async reserveUsage() {
			return {
				async settle(tokens) {
					usage.push(tokens);
				},
			};
		},
		async status() {},
		async search() {
			return [
				{ assetId: "opaque", description: "Camera clip" },
				{ assetId: "decoy", description: "Best crowd wide.mov" },
			];
		},
		async inspect() {
			return evidence;
		},
		async materialize() {
			return { assetId: "opaque", fingerprint: "verified-hash" };
		},
		async validateBatch() {
			return { batch: { pictureOnly: true }, sources: [selected] };
		},
	};
	return {
		model,
		ports,
		operations,
		inputs,
		usage,
		revoke: () => {
			authorized = false;
		},
	};
}
const search = { action: "search", query: "crowd wide" };
const inspect = { action: "inspect", assetId: "opaque" };
const materialize = { action: "import", selection: selected };
const propose = {
	action: "propose",
	selections: [selected],
	batch: { pictureOnly: true },
	explanation: "Use the crowd shot as picture only",
};
const signal = () => new AbortController().signal;
describe("bounded host agent", () => {
	it("inspects actual stills and materializes before returning a validated candidate", async () => {
		const f = fixture([search, inspect, materialize, propose]);
		const result = await runAgent(request, f.model, f.ports, signal());
		expect(result).toMatchObject({ kind: "candidate", batch: { pictureOnly: true }, selections: [selected] });
		expect(JSON.stringify(f.inputs[2])).toContain("data:image/jpeg;base64,/9j/");
		expect(f.operations).toContain("import");
		expect(f.usage).toEqual([20, 20, 20, 20]);
	});
	it("rejects filename-only selection without inspection", async () => {
		const f = fixture([search, materialize]);
		await expect(runAgent(request, f.model, f.ports, signal())).rejects.toThrow("not been inspected");
	});
	it("never imports or proposes for Ask", async () => {
		for (const action of [materialize, propose]) {
			const f = fixture([action]);
			await expect(runAgent({ ...request, action: "ask" }, f.model, f.ports, signal())).rejects.toThrow(
				"Ask cannot",
			);
			expect(f.operations).not.toContain("import");
			expect(f.operations).not.toContain("propose");
		}
	});
	it("answers without any edit operation", async () => {
		const f = fixture([{ action: "reply", text: "Please select the interview range." }]);
		expect(await runAgent({ ...request, action: "ask" }, f.model, f.ports, signal())).toEqual({
			kind: "answer",
			text: "Please select the interview range.",
		});
		expect(f.operations.every((op) => op === "model")).toBe(true);
	});
	it("enforces locked choices even when the model guesses a filename", async () => {
		const f = fixture([search, { action: "inspect", assetId: "decoy" }]);
		await expect(
			runAgent({ ...request, lockedAssetIds: ["opaque"] }, f.model, f.ports, signal()),
		).rejects.toThrow("outside");
		expect(JSON.stringify(f.inputs)).not.toContain("Best crowd wide.mov");
	});
	it("rejects an arbitrary URL or unsupported tool", async () => {
		for (const action of [
			{ action: "inspect", assetId: "https://outside.example/file" },
			{ action: "shell", command: "anything" },
		]) {
			const f = fixture([action]);
			await expect(runAgent(request, f.model, f.ports, signal())).rejects.toThrow();
		}
	});
	it("requires selected batch ranges to match inspected evidence", async () => {
		const f = fixture([search, inspect, materialize, propose]);
		f.ports.validateBatch = async () => ({
			batch: { pictureOnly: true },
			sources: [{ ...selected, endFrame: 72 }],
		});
		await expect(runAgent(request, f.model, f.ports, signal())).rejects.toThrow("Every selected source");
	});
	it("rejects changed source fingerprints", async () => {
		const f = fixture([search, inspect, materialize]);
		f.ports.materialize = async () => ({ assetId: "opaque", fingerprint: "changed" });
		await expect(runAgent(request, f.model, f.ports, signal())).rejects.toThrow("changed");
	});
	it("checks permission after inference and before tools", async () => {
		const f = fixture([search]);
		f.model.turn = async () => {
			f.revoke();
			return { text: JSON.stringify(search), inputTokens: 1, outputTokens: 1 };
		};
		await expect(runAgent(request, f.model, f.ports, signal())).rejects.toThrow("revoked");
		expect(f.operations).not.toContain("search");
	});
	it("honors cancellation and bounded turns without touching the cut", async () => {
		const f = fixture([search, search]);
		expect(
			await runAgent(request, f.model, f.ports, signal(), { ...DEFAULT_AGENT_LIMITS, turns: 1 }),
		).toMatchObject({ kind: "clarification" });
		const controller = new AbortController();
		controller.abort();
		await expect(runAgent(request, f.model, f.ports, controller.signal)).rejects.toThrow();
	});
});
