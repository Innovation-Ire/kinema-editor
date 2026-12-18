import { describe, expect, it } from "vitest";
import type { AgentModel, ModelInput } from "../connectors/model.ts";
import { SceneError } from "../render/scene.ts";
import { type AgentPorts, type AgentRequest, type Evidence, runAgent } from "./loop.ts";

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
	const usage: number[] = [];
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
		async recordUsage(_request, tokens) {
			usage.push(tokens);
		},
		async status() {},
		async search() {
			return {
				items: [
					{ assetId: "opaque", description: "Camera clip" },
					{ assetId: "decoy", description: "Best crowd wide.mov" },
				],
			};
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
describe("host agent", () => {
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
	it("allows reading timeline frames but rejects new graphics in Ask", async () => {
		const f = fixture([
			{ action: "frame", frame: 23 },
			{ action: "frame", frame: 12, layers: [] },
		]);
		const calls: number[] = [];
		f.ports.frame = async (frame) => {
			calls.push(frame);
			return { clipId: "shown", image: "/9j/" };
		};
		await expect(runAgent({ ...request, action: "ask" }, f.model, f.ports, signal())).rejects.toThrow(
			"Invalid frame request",
		);
		expect(calls).toEqual([23]);
	});
	it("proposes multiple timed previews in one turn and reuses their exact design", async () => {
		const layers = [
			{
				startFrame: 0,
				endFrame: 48,
				motion: "fade",
				elements: [{ kind: "rect", x: 0, y: 0, width: 1, height: 1, color: "#eeeeee" }],
			},
		];
		const f = fixture([
			{ action: "frame", frames: [12, 24], layers },
			{
				action: "propose",
				batch: [{ type: "graphics", usePreview: true }],
				selections: [],
				explanation: "Titles",
			},
		]);
		const frames: number[] = [];
		f.ports.frame = async (frame) => {
			frames.push(frame);
			return { clipId: "shown", image: "/9j/" };
		};
		f.ports.validateBatch = async (_request, batch) => {
			expect(batch).toEqual([{ type: "graphics", layers }]);
			return { batch: { pictureOnly: true }, sources: [] };
		};
		const result = await runAgent(request, f.model, f.ports, signal());
		expect(frames).toEqual([12, 24]);
		expect(result.kind).toBe("candidate");
	});
	it("repairs an animation and commits the revised preview", async () => {
		const layer = { startFrame: 0, endFrame: 48, motion: "still", elements: [], program: "return []" };
		const edited = { ...layer, program: "return [['circle',t*200,300,50,'#ffffff']]" };
		const f = fixture([
			{ action: "frame", frame: 0, layers: [layer] },
			{ action: "frame", frame: 12, replace: [{ index: 0, layer: { ...layer, program: "oops" } }] },
			{ action: "frame", frame: 16, replace: [{ index: 0, layer: edited }] },
			{
				action: "propose",
				batch: [{ type: "graphics", usePreview: true }],
				selections: [],
				explanation: "Revised animation",
			},
		]);
		f.ports.frame = async (frame, layers) => {
			if (frame === 12) throw new SceneError("Invalid program");
			expect(layers).toEqual([frame === 0 ? layer : edited]);
			return { clipId: "shown", image: "/9j/" };
		};
		f.ports.validateBatch = async (_request, batch) => {
			expect(batch).toEqual([{ type: "graphics", layers: [edited] }]);
			return { batch: { pictureOnly: true }, sources: [] };
		};
		expect((await runAgent(request, f.model, f.ports, signal())).kind).toBe("candidate");
		expect(JSON.stringify(f.inputs[2])).toContain("Invalid program");
	});
	it("meters long edits without stopping for tokens, tool calls or turns", async () => {
		const f = fixture([
			...Array.from({ length: 25 }, (_, frame) => ({ action: "frame", frame })),
			{ action: "reply", text: "Done" },
		]);
		const turn = f.model.turn;
		f.model.turn = async (...args) => ({ ...(await turn(...args)), inputTokens: 50000 });
		f.ports.frame = async (frame) => ({ frame, image: "/9j/", clipId: "shown" });
		expect(await runAgent(request, f.model, f.ports, signal())).toEqual({ kind: "answer", text: "Done" });
		expect(f.usage).toEqual(Array(26).fill(50010));
		expect(JSON.stringify(f.inputs.at(-1)).match(/input_image/g)).toHaveLength(3);
	});
	it("retains both the overview and original frames while preventing repeated inspection cycles", async () => {
		const overview = { action: "overview" };
		const original = { action: "frame", frame: 5, layers: [] };
		const f = fixture([overview, original, overview, { action: "reply", text: "Done" }]);
		const reads: number[] = [];
		f.ports.frame = async (frame) => {
			reads.push(frame);
			return { clipId: "shown", image: "/9j/", frame };
		};
		expect((await runAgent({ ...request, shotFrames: [10, 24] }, f.model, f.ports, signal())).kind).toBe(
			"answer",
		);
		expect(reads).toEqual([10, 24, 5]);
		expect(JSON.stringify(f.inputs.at(-1)).match(/input_image/g)).toHaveLength(3);
	});
	it("stops a stalled action while allowing the model to recover", async () => {
		const f = fixture([search, search, search]);
		expect(await runAgent(request, f.model, f.ports, signal())).toMatchObject({ kind: "clarification" });
		expect(f.operations.filter((action) => action === "search")).toHaveLength(1);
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
	it("honors cancellation without touching the cut", async () => {
		const f = fixture([search]);
		const controller = new AbortController();
		controller.abort();
		await expect(runAgent(request, f.model, f.ports, controller.signal)).rejects.toThrow();
	});
});

it("pages only with returned query-bound cursors and permits inspected results from later pages", async () => {
	const f = fixture([
		{ action: "search", query: "camera" },
		{ action: "search", query: "camera", cursor: "page-one" },
		inspect,
		{ action: "reply", text: "Found later footage" },
	]);
	const calls: Array<string | undefined> = [];
	f.ports.search = async (_request, _query, _signal, cursor) => {
		calls.push(cursor);
		return cursor
			? { items: [{ assetId: "opaque", description: "Later camera clip" }] }
			: { items: [{ assetId: "page-one", description: "First camera clip" }], nextCursor: "page-one" };
	};
	expect(await runAgent(request, f.model, f.ports, signal())).toMatchObject({ kind: "answer" });
	expect(calls).toEqual([undefined, "page-one"]);
	expect(JSON.stringify(f.inputs)).toContain("nextCursor");
	const forged = fixture([{ action: "search", query: "camera", cursor: "unreturned" }]);
	await expect(runAgent(request, forged.model, forged.ports, signal())).rejects.toThrow("not returned");
	const changed = fixture([
		{ action: "search", query: "camera" },
		{ action: "search", query: "different", cursor: "page-one" },
	]);
	changed.ports.search = async () => ({ items: [], nextCursor: "page-one" });
	await expect(runAgent(request, changed.model, changed.ports, signal())).rejects.toThrow("not returned");
});

it("rejects invalid range controls and adjacent samples exceeding the existing six-image budget", async () => {
	for (const range of [
		{ startFrame: 2 },
		{ startFrame: 10, endFrame: 2 },
		{ startFrame: 1.5, endFrame: 4 },
		{ sampleCount: 3, adjacentFrames: 1 },
		{ sampleCount: 0 },
		{ adjacentFrames: 3 },
	]) {
		const f = fixture([
			{ action: "search", query: "camera" },
			{ action: "inspect", assetId: "opaque", ...range },
		]);
		let inspected = false;
		f.ports.inspect = async () => {
			inspected = true;
			throw new Error("Unexpected inspection");
		};
		await expect(runAgent(request, f.model, f.ports, signal())).rejects.toThrow();
		expect(inspected).toBe(false);
	}
});

it("fixture inference selects targeted transcript evidence, not the misleading filename or a predetermined ID (not live provider acceptance)", async () => {
	// Swap the content while keeping IDs and names fixed: the fixture model must change its choice.
	for (const matchingId of ["opaque", "decoy"]) {
		const f = fixture([]);
		const inspectedIds: string[] = [];
		const importedIds: string[] = [];
		const inputs: ModelInput[][] = [];
		const requestedRange = { startFrame: 240, endFrame: 288, sampleCount: 2, adjacentFrames: 1 };
		f.ports.inspect = async (_request, assetId, _signal, range) => {
			expect(range).toEqual(requestedRange);
			inspectedIds.push(assetId);
			return {
				assetId,
				fingerprint: `hash-${assetId}`,
				startFrame: 240,
				endFrame: 288,
				stills: [{ frame: 250, mime: "image/jpeg", base64: "/9j/" }],
				transcript: [
					{
						startFrame: 248,
						endFrame: 272,
						text:
							assetId === matchingId ? "The crowd cheers as the speaker enters." : "The empty room is quiet.",
					},
				],
			};
		};
		f.ports.materialize = async (_request, selection) => {
			importedIds.push(selection.assetId);
			return { assetId: selection.assetId, fingerprint: selection.fingerprint };
		};
		f.ports.validateBatch = async (_request, value) => {
			const batch = value as {
				pictureOnly: boolean;
				source: { assetId: string; fingerprint: string; startFrame: number; endFrame: number };
			};
			expect(batch.pictureOnly).toBe(true);
			return { batch, sources: [batch.source] };
		};
		const model: AgentModel = {
			async turn(input) {
				inputs.push(structuredClone(input) as ModelInput[]);
				let candidates: Array<{ assetId: string }> | undefined;
				const observations = new Map<string, Omit<Evidence, "stills">>();
				const imported = new Set<string>();
				for (const message of input) {
					if (message.role !== "user") continue;
					if (typeof message.content === "string") {
						const data = JSON.parse(message.content);
						if (data.untrustedSearchResults) candidates = data.untrustedSearchResults;
						if (data.verifiedOriginal) imported.add(data.verifiedOriginal.assetId);
					} else {
						for (const part of message.content)
							if (part.type === "input_text" && part.text.startsWith("{")) {
								const data = JSON.parse(part.text);
								if (data.untrustedEvidence)
									observations.set(data.untrustedEvidence.assetId, data.untrustedEvidence);
							}
					}
				}
				let action: unknown;
				const unseen = candidates?.find((candidate) => !observations.has(candidate.assetId));
				if (!candidates) action = { action: "search", query: "*" };
				else if (unseen) action = { action: "inspect", assetId: unseen.assetId, ...requestedRange };
				else {
					const match = [...observations.values()].find((item) =>
						item.transcript.some((cue) => cue.text.includes("crowd cheers")),
					);
					if (!match) throw new Error("Fixture model found no requested content");
					const cue = match.transcript.find((cue) => cue.text.includes("crowd cheers"));
					if (!cue) throw new Error("Missing matching cue");
					const selection = {
						assetId: match.assetId,
						fingerprint: match.fingerprint,
						startFrame: cue.startFrame,
						endFrame: cue.endFrame,
						reason: `Inspected transcript: ${cue.text}`,
					};
					action = imported.has(match.assetId)
						? {
								action: "propose",
								batch: { pictureOnly: true, source: selection },
								selections: [selection],
								explanation: "Use the evidenced reaction as picture only; retain dialogue.",
							}
						: { action: "import", selection };
				}
				return { text: JSON.stringify(action), inputTokens: 10, outputTokens: 10 };
			},
		};
		const result = await runAgent(
			{ ...request, brief: "Find the crowd cheering. Keep dialogue unchanged." },
			model,
			f.ports,
			signal(),
		);
		expect(result).toMatchObject({
			kind: "candidate",
			batch: { pictureOnly: true },
			selections: [
				{
					assetId: matchingId,
					startFrame: 248,
					endFrame: 272,
					reason: "Inspected transcript: The crowd cheers as the speaker enters.",
				},
			],
		});
		expect(inspectedIds).toEqual(["opaque", "decoy"]);
		expect(importedIds).toEqual([matchingId]);
		expect(JSON.stringify(inputs)).toContain("data:image/jpeg;base64,/9j/");
		expect(JSON.stringify(inputs)).not.toContain("unapproved-source");
	}
	const unapproved = fixture([
		search,
		{ action: "inspect", assetId: "unapproved-source", startFrame: 240, endFrame: 288 },
	]);
	let inspected = false;
	unapproved.ports.inspect = async () => {
		inspected = true;
		return evidence;
	};
	await expect(runAgent(request, unapproved.model, unapproved.ports, signal())).rejects.toThrow("outside");
	expect(inspected).toBe(false);
});

it("does not promote incomplete previews and retains the last successful layers", async () => {
	const layers = [{ startFrame: 0, endFrame: 48, motion: "still", elements: [], program: "return []" }];
	const replacement = [{ ...layers[0], program: "return [] // replacement" }];
	const f = fixture([
		{ action: "frame", frame: 12, layers },
		{ action: "frame", frames: [12, 99], layers: replacement },
		{
			action: "propose",
			batch: [{ type: "graphics", usePreview: true }],
			selections: [],
			explanation: "Keep verified layers",
		},
	]);
	f.ports.frame = async (frame) => (frame < 48 ? { clipId: "shown", image: "/9j/", frame } : undefined);
	f.ports.validateBatch = async (_request, batch) => {
		expect(batch).toEqual([{ type: "graphics", layers }]);
		return { batch: { pictureOnly: true }, sources: [] };
	};
	await runAgent(request, f.model, f.ports, signal());
	expect(JSON.stringify(f.inputs[2])).toContain("Preview incomplete");
});

it("preserves frame evidence order while deduplicating repeated reads in a batch", async () => {
	const f = fixture([
		{ action: "frame", frames: [24, 12, 24] },
		{ action: "reply", text: "Inspected" },
	]);
	const calls: number[] = [];
	f.ports.frame = async (frame) => {
		calls.push(frame);
		return { clipId: "shown", image: "/9j/", frame };
	};
	await runAgent(request, f.model, f.ports, signal());
	expect(calls).toEqual([24, 12]);
	const shown = f.inputs[1]?.flatMap((message) =>
		Array.isArray(message.content)
			? message.content
					.filter((part) => part.type === "input_text")
					.map((part) =>
						part.type === "input_text" ? JSON.parse(part.text).untrustedTimelineFrame.frame : null,
					)
			: [],
	);
	expect(shown).toEqual([24, 12, 24]);
});
