import { expect, it } from "vitest";
import { media as descriptors, fixture } from "../../../../shared/editor/test-fixtures.ts";
import type { ModelInput } from "../connectors/model.ts";
import type { ConnectionService } from "../connectors/service.ts";
import type { HostRepository } from "../db/repository.ts";
import type { MediaService } from "../media/service.ts";
import { type AgentContext, createAgentService } from "./service.ts";

function setup(action: "ask" | "edit", actions: unknown[], importer?: MediaService<AgentContext>) {
	const request = {
		id: "request",
		project_id: "project",
		requester_id: "owner",
		original_revision_id: "revision",
		instructions: "Inspect and explain",
		action,
	};
	const mutations: boolean[] = [];
	const inputs: readonly ModelInput[][] = [];
	const seen = inputs as ModelInput[][];
	let thumbnails = 0;
	let remoteSearch = false;
	const repository = {
		pool: {
			async query() {
				return { rows: [], rowCount: 1 };
			},
		},
		async authorizeTool(_lease: unknown, mutation: boolean) {
			mutations.push(mutation);
			if (action === "ask" && mutation) throw new Error("Ask is read-only");
			return request;
		},
	} as unknown as HostRepository;
	const media = {
		async resolve(_context: unknown, _projectId: string, id: string) {
			const descriptor = descriptors.find((item) => item.id === id);
			if (!descriptor) throw new Error("Missing media");
			return { id, projectId: "project", fingerprint: descriptor.fingerprint, descriptor };
		},
		async inspect(
			_context: unknown,
			_project: string,
			_id: string,
			options: { startSeconds?: number; endSeconds?: number; sampleCount: number; adjacentFrames: number },
		) {
			if (options.startSeconds !== undefined)
				expect(options).toEqual({ startSeconds: 1.25, endSeconds: 1.75, sampleCount: 2, adjacentFrames: 1 });
			thumbnails += options.sampleCount;
			const startFrame = Math.floor((options.startSeconds ?? 0) * 24),
				endFrame = Math.ceil((options.endSeconds ?? 100) * 24);
			return {
				fingerprint: "hash-a",
				startFrame,
				endFrame,
				stills: [{ frame: startFrame, mime: "image/jpeg", base64: "/9j/" }],
				transcript: { status: "ready", cues: [{ start: 1, end: 2, text: "A local transcript" }] },
			};
		},
	} as unknown as MediaService<AgentContext>;
	const connections = {
		async assertBackground() {},
		repository: {
			async remoteAsset() {
				return null;
			},
			async getDrive() {
				return null;
			},
			async candidates(_project: string, remote: boolean) {
				remoteSearch = remote;
				return { items: [{ assetId: "A", description: "Opaque camera clip" }] };
			},
			async reserveUsage() {
				return { async settle() {} };
			},
		},
	} as unknown as ConnectionService;
	const agent = createAgentService({
		repository,
		media,
		importer,
		connections,
		driveStagingDirectory: "/unused-fixture",
		model: {
			async turn(input) {
				seen.push(structuredClone(input) as ModelInput[]);
				return { text: JSON.stringify(actions.shift()), inputTokens: 10, outputTokens: 10 };
			},
		},
	});
	return { agent, request, mutations, seen, thumbnails: () => thumbnails, remoteSearch: () => remoteSearch };
}
it("concrete Ask ports read local thumbnails/transcripts without import or external catalogue", async () => {
	const f = setup("ask", [
		{ action: "search", query: "camera" },
		{ action: "inspect", assetId: "A" },
		{ action: "reply", text: "The inspected shot contains the requested evidence." },
	]);
	const result = await f.agent.run(
		f.request,
		fixture(),
		{ id: "job", workerId: "worker", fence: "1" },
		new AbortController().signal,
	);
	expect(result.kind).toBe("answer");
	expect(f.thumbnails()).toBe(6);
	expect(f.remoteSearch()).toBe(false);
	expect(f.mutations.every((value) => !value)).toBe(true);
	expect(JSON.stringify(f.seen)).toContain("data:image/jpeg;base64");
	expect(JSON.stringify(f.seen)).toContain("A local transcript");
});
it("concrete edit ports validate the real shared batch schema without publishing", async () => {
	const batch = [{ type: "gain", clipId: "music", gainDb: -12 }];
	const f = setup("edit", [{ action: "propose", batch, selections: [], explanation: "Lowered the music" }]);
	const result = await f.agent.run(
		f.request,
		fixture(),
		{ id: "job", workerId: "worker", fence: "1" },
		new AbortController().signal,
	);
	expect(result).toMatchObject({ kind: "candidate", batch });
	expect(f.mutations).toContain(true);
});
it("concrete ports reject forbidden restore payloads", async () => {
	const f = setup("edit", [
		{
			action: "propose",
			batch: [{ type: "restore", document: fixture() }],
			selections: [],
			explanation: "Restore",
		},
	]);
	await expect(
		f.agent.run(
			f.request,
			fixture(),
			{ id: "job", workerId: "worker", fence: "1" },
			new AbortController().signal,
		),
	).rejects.toThrow("explicit restore");
});

it("passes targeted source frames and adjacent sampling to media.inspect and clips transcript cues", async () => {
	const f = setup("ask", [
		{ action: "search", query: "camera" },
		{ action: "inspect", assetId: "A", startFrame: 30, endFrame: 42, sampleCount: 2, adjacentFrames: 1 },
		{ action: "reply", text: "Checked target" },
	]);
	await f.agent.run(
		f.request,
		fixture(),
		{ id: "job", workerId: "worker", fence: "1" },
		new AbortController().signal,
	);
	const content = f.seen.at(-1)?.at(-1)?.content;
	if (!Array.isArray(content) || content[0]?.type !== "input_text") throw new Error("Missing evidence");
	const evidence = JSON.parse(content[0].text).untrustedEvidence;
	expect(evidence).toMatchObject({
		startFrame: 30,
		endFrame: 42,
		transcript: [{ startFrame: 30, endFrame: 42, text: "A local transcript" }],
	});
	expect(f.thumbnails()).toBe(2);
});

it("retains indexed source resolution, targeted inspection and validation when a staging importer is supplied", async () => {
	const importer = new Proxy({} as MediaService<AgentContext>, {
		get() {
			throw new Error("Staging importer must not resolve or inspect indexed sources");
		},
	});
	const f = setup(
		"edit",
		[
			{ action: "search", query: "camera" },
			{ action: "inspect", assetId: "A", startFrame: 30, endFrame: 42, sampleCount: 2, adjacentFrames: 1 },
			{
				action: "propose",
				batch: [{ type: "gain", clipId: "music", gainDb: -12 }],
				selections: [],
				explanation: "Adjust indexed music",
			},
		],
		importer,
	);
	const result = await f.agent.run(
		f.request,
		fixture(),
		{ id: "job", workerId: "worker", fence: "1" },
		new AbortController().signal,
	);
	expect(result).toMatchObject({
		kind: "candidate",
		batch: [{ type: "gain", clipId: "music", gainDb: -12 }],
	});
	expect(f.thumbnails()).toBe(2);
});
