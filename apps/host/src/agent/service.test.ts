import { expect, it } from "vitest";
import { media as descriptors, fixture } from "../../../../shared/editor/test-fixtures.ts";
import type { AgentModel, ModelInput } from "../connectors/model.ts";
import type { ConnectionService } from "../connectors/service.ts";
import type { HostRepository } from "../db/repository.ts";
import type { MediaRecord } from "../media/contracts.ts";
import type { MediaService } from "../media/service.ts";
import { musicFixture } from "../music/fixtures.ts";
import { MUSIC_NOTICE, parseMusicTrack } from "../music/openverse.ts";
import type { MusicService } from "../music/service.ts";
import { type AgentContext, createAgentService } from "./service.ts";

function setup(
	action: "ask" | "edit",
	actions: unknown[],
	importer?: MediaService<AgentContext>,
	music?: MusicService<AgentContext>,
) {
	const request = {
		id: "request",
		project_id: "project",
		requester_id: "owner",
		original_revision_id: "revision",
		instructions: "Inspect and explain",
		action,
	};
	const mutations: boolean[] = [];
	const usage: number[] = [];
	const inputs: readonly ModelInput[][] = [];
	const seen = inputs as ModelInput[][];
	let thumbnails = 0;
	let remoteSearch = false;
	const progress: Record<string, unknown>[] = [];
	const pool = {
		async query(sql: string, values: unknown[] = []) {
			if (sql.includes("INSERT INTO host_events")) {
				progress.push(JSON.parse(String(values[2])));
				return { rows: [], rowCount: 1 };
			}
			if (sql.includes("FROM host_jobs")) return { rows: [{ request_id: request.id }], rowCount: 1 };
			if (sql.includes("FROM host_requests")) return { rows: [request], rowCount: 1 };
			return { rows: [{ id: "authorized" }], rowCount: 1 };
		},
		async connect() {
			return { query: pool.query, release() {} };
		},
	};
	const repository = {
		pool,
		async authorizeTool(_lease: unknown, mutation: boolean) {
			mutations.push(mutation);
			if (action === "ask" && mutation) throw new Error("Ask is read-only");
			return request;
		},
	} as unknown as HostRepository;
	const media = {
		options: { authorize: async () => {} },
		async resolve(_context: unknown, _projectId: string, id: string) {
			const descriptor = descriptors.find((item) => item.id === id);
			if (!descriptor) throw new Error("Missing media");
			return {
				id,
				projectId: "project",
				fingerprint: descriptor.fingerprint,
				descriptor,
				filename: descriptor.filename,
				probe: {
					duration:
						(descriptor.durationFrames * descriptor.frameRate.denominator) / descriptor.frameRate.numerator,
					streams: [{ kind: descriptor.hasVideo ? "video" : "audio", index: 0 }],
				},
			};
		},
		async thumbnail() {
			return new Response(new Uint8Array([255, 216, 255]), { headers: { "content-type": "image/jpeg" } });
		},
		async waveform() {
			return new Response(new Uint8Array([255, 216, 255]), { headers: { "content-type": "image/jpeg" } });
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
			async recordUsage(requester: string, project: string, tokens: number) {
				expect([requester, project]).toEqual(["owner", "project"]);
				usage.push(tokens);
			},
		},
	} as unknown as ConnectionService;
	const model: AgentModel = {
		async turn(input) {
			seen.push(structuredClone(input) as ModelInput[]);
			return { text: JSON.stringify(actions.shift()), inputTokens: 120000, outputTokens: 10 };
		},
	};
	const agent = createAgentService({
		repository,
		media,
		importer,
		music,
		connections,
		driveStagingDirectory: "/unused-fixture",
		model,
	});
	return {
		agent,
		model,
		progress,
		media,
		repository,
		connections,
		request,
		mutations,
		seen,
		usage,
		thumbnails: () => thumbnails,
		remoteSearch: () => remoteSearch,
	};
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
	const prompt = JSON.parse(String(f.seen[0]?.[0]?.content));
	expect(JSON.parse(prompt.context).editBatchSchema).toMatchObject({
		type: "array",
		minItems: 1,
		maxItems: 100,
	});
	expect(f.mutations).toContain(true);
});
it("reads all picture shots in one overview turn and omits the owner-only restore schema", async () => {
	const f = setup("edit", [{ action: "overview" }, { action: "reply", text: "Inspected the cut." }]);
	await f.agent.run(
		f.request,
		fixture(),
		{ id: "job", workerId: "worker", fence: "1" },
		new AbortController().signal,
	);
	expect(f.seen).toHaveLength(2);
	expect(JSON.stringify(f.seen[1]).match(/data:image\/jpeg;base64/g)).toHaveLength(3);
	expect(JSON.stringify(f.seen[0])).not.toContain("restore");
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

it("lets the agent choose a first cut, correct an unseen range and mix verified local sources", async () => {
	const graphics = [
		{
			startFrame: 0,
			endFrame: 32,
			motion: "rise",
			elements: [{ kind: "line", x: 0.2, y: 0.75, x2: 0.8, y2: 0.75, color: "#eeff00", stroke: 0.005 }],
		},
	];
	const audio = [{ source: 3, track: "music", at: 0, gainDb: -6, end: 4, reason: "Score under picture" }];
	const f = setup("edit", [
		{ picture: [{ source: 1, start: 1, end: 5, reason: "Unseen" }], audio, explanation: "First draft" },
		{
			picture: [
				{ source: 2, start: 49, end: 51, reason: "Wide" },
				{ source: 1, start: 48, end: 50.5, reason: "Close" },
			],
			audio,
			graphics,
			explanation: "Wide to close",
		},
	]);
	const result = await f.agent.run(
		{ ...f.request, original_revision_id: null, firstCutMedia: ["A", "B", "music"] },
		{
			...fixture(),
			clips: [],
			tracks: [
				{ id: "picture", kind: "video", role: "picture" },
				{ id: "music", kind: "audio", role: "independent" },
			],
		},
		{ id: "job", workerId: "worker", fence: "1" },
		new AbortController().signal,
	);
	expect(f.seen).toHaveLength(2);
	expect(JSON.stringify(f.seen[1])).toContain("included still timestamp");
	expect(result).toMatchObject({
		kind: "candidate",
		batch: [
			{
				type: "insert",
				clips: [
					{ mediaId: "B", timelineStart: 0, duration: 48, sourceIn: 1470 },
					{ mediaId: "A", timelineStart: 48, duration: 60, sourceIn: 1152 },
					{ mediaId: "music", timelineStart: 0, duration: 96, sourceOut: 192000, gainDb: -6 },
				],
			},
			{ type: "graphics", layers: graphics },
		],
		explanation: "Wide to close",
	});
});
it("refuses a first cut from Ask or a populated sequence before inspecting media", async () => {
	for (const action of ["ask", "edit"] as const) {
		const f = setup(action, []);
		await expect(
			f.agent.run(
				{ ...f.request, original_revision_id: null, firstCutMedia: ["A"] },
				action === "ask" ? { ...fixture(), clips: [] } : fixture(),
				{ id: "job", workerId: "worker", fence: "1" },
				new AbortController().signal,
			),
		).rejects.toThrow("empty sequence");
		expect(f.seen).toHaveLength(0);
	}
});

it("checks authored scenes and meters each first-cut correction without a turn or token quota", async () => {
	const draft = { picture: [{ source: 1, reason: "Launch" }], audio: [], explanation: "Follow the arc" };
	const program = 'return [["circle", 100 + t * 300, 240, 40, "#ff9900"]]';
	const layer = { startFrame: 0, endFrame: 31, motion: "still", elements: [], program };
	const f = setup("edit", [
		...[0, 0.5, 1].map((at) => ({
			...draft,
			graphics: [{ ...layer, program: `if (t === ${at}) throw Error("Bad orbit"); ${program}` }],
		})),
		{ ...draft, graphics: [layer] },
	]);
	const result = await f.agent.run(
		{ ...f.request, original_revision_id: null, firstCutMedia: ["A"] },
		{ ...fixture(), clips: [], tracks: [{ id: "picture", kind: "video", role: "picture" }] },
		{ id: "job", workerId: "worker", fence: "1" },
		new AbortController().signal,
	);
	expect(result).toMatchObject({
		kind: "candidate",
		batch: [{ type: "insert" }, { type: "graphics", layers: [layer] }],
	});
	expect(f.usage).toEqual([120010, 120010, 120010, 120010]);
	for (const [index, frame] of [0, 15, 30].entries()) {
		const history = f.seen[index + 1];
		expect(history).toHaveLength(3);
		expect(history?.at(-1)?.content).toContain(`local frame ${frame}`);
	}
});
it("stops a first cut repeating the same invalid plan", async () => {
	const f = setup("edit", [{}, {}]);
	await expect(
		f.agent.run(
			{ ...f.request, original_revision_id: null, firstCutMedia: ["A"] },
			{ ...fixture(), clips: [] },
			{ id: "job", workerId: "worker", fence: "1" },
			new AbortController().signal,
		),
	).rejects.toMatchObject({ code: "invalid_cut" });
	expect(f.seen).toHaveLength(2);
});

it("previews valid picture gaps on the export's black background without reading missing media", async () => {
	const f = setup("ask", [
		{ action: "frame", frame: 1 },
		{ action: "reply", text: "Gap inspected" },
	]);
	const document = fixture();
	document.clips = document.clips.filter((clip) => clip.timelineStart > 1);
	const outcome = await f.agent.run(
		f.request,
		document,
		{ id: "job", workerId: "worker", fence: "1" },
		new AbortController().signal,
	);
	expect(outcome.kind).toBe("answer");
	expect(JSON.stringify(f.seen[1])).toContain("timeline-gap");
	expect(JSON.stringify(f.seen[1])).toContain("data:image/jpeg;base64,");
});

const searchMusic = { action: "music_search", query: "piano" };
const importMusic = { action: "music_import", id: musicFixture.id };
const musicLease = { id: "job", workerId: "worker", fence: "1" };
function setupMusic(action: "ask" | "edit", actions: unknown[]) {
	const calls: string[] = [];
	const metadata = parseMusicTrack(musicFixture);
	const provenance = {
		...metadata,
		catalog: "openverse" as const,
		metadataCheckedAt: "2026-01-01T00:00:00Z",
		notice: MUSIC_NOTICE,
	};
	const music: MusicService<AgentContext> = {
		catalog: {
			async search() {
				calls.push("search");
				return { tracks: [metadata], page: 1, nextPage: null, notice: MUSIC_NOTICE };
			},
		},
		importer: {
			async import(context, project, id, signal, authorize) {
				expect([context.userId, context.lease, project, id]).toEqual([
					"owner",
					musicLease,
					"project",
					musicFixture.id,
				]);
				await authorize?.();
				signal?.throwIfAborted();
				calls.push("import");
				return { record: (await f.media.resolve(context, project, "music")) as MediaRecord, provenance };
			},
		},
	};
	const f = setup(action, actions, undefined, music);
	f.request.instructions = "Find and add CC0 music under dialogue";
	return { ...f, calls, music };
}
it("music discovery in Ask is read-only and exposes source/license/quality metadata to the model", async () => {
	const f = setupMusic("ask", [searchMusic, { action: "reply", text: "Candidate metadata only" }]);
	await f.agent.run(f.request, fixture(), musicLease, new AbortController().signal);
	expect(f.calls).toEqual(["search"]);
	expect(f.mutations.every((mutation) => !mutation)).toBe(true);
	expect(JSON.stringify(f.seen[1])).toContain("sourceUrl");
	expect(JSON.stringify(f.seen[1])).toContain("licenseUrl");
	expect(JSON.stringify(f.seen[1])).toContain("qualityNotice");
});
it("Ask music import is denied before catalog/download even if the model requests it", async () => {
	const f = setupMusic("ask", [importMusic]);
	await expect(f.agent.run(f.request, fixture(), musicLease, new AbortController().signal)).rejects.toThrow(
		"Ask cannot import music",
	);
	expect(f.calls).toEqual([]);
	expect(f.mutations).not.toContain(true);
});
it("authorized music edit imports selected media with durable and project checks, then proposes audio placement only", async () => {
	const document = fixture();
	document.clips = document.clips.filter((clip) => clip.id !== "music");
	const clip = fixture().clips.find((item) => item.id === "music");
	if (!clip) throw new Error("Missing fixture");
	const selected = {
		assetId: clip.mediaId,
		fingerprint: clip.fingerprint,
		startFrame: clip.sourceIn,
		endFrame: clip.sourceOut,
		reason: "Selected CC0 candidate; quality unverified",
	};
	const f = setupMusic("edit", [
		searchMusic,
		importMusic,
		{
			action: "propose",
			batch: [{ type: "insert", mode: "preserve", clips: [clip] }],
			selections: [selected],
			explanation: "Preview-quality music, verify source terms; not legal clearance",
		},
	]);
	const projectActions: string[] = [];
	f.media.options.authorize = async (_context, _project, action) => {
		projectActions.push(action);
	};
	const before = structuredClone(document);
	const result = await f.agent.run(f.request, document, musicLease, new AbortController().signal);
	expect(result).toMatchObject({
		kind: "candidate",
		batch: [{ type: "insert", mode: "preserve", clips: [clip] }],
		selections: [selected],
	});
	expect(f.calls).toEqual(["search", "import"]);
	for (const tool of ["music.search", "music.import"])
		expect(lifecycle(f, tool).map((event) => event.state)).toEqual(["running", "success"]);
	expect(f.mutations).toContain(true);
	expect(projectActions).toEqual(["read", "import"]);
	expect(document).toEqual(before);
	expect(JSON.stringify(f.seen[2])).toContain("verifiedMusicImport");
	expect(JSON.stringify(f.seen[2])).not.toContain("untrustedEvidence");
});
it("durable mutation denial or revoked background consent prevents the selected import", async () => {
	for (const mode of ["durable", "background", "project"] as const) {
		const f = setupMusic("edit", [searchMusic, importMusic]);
		const authorize = f.repository.authorizeTool.bind(f.repository);
		f.repository.authorizeTool = async (lease, mutation) => {
			if (mutation && mode === "durable") throw new Error("durable revoked");
			if (mutation && mode === "background")
				f.connections.assertBackground = async () => {
					throw new Error("background revoked");
				};
			return authorize(lease, mutation);
		};
		f.media.options.authorize = async (_context, _project, action) => {
			if (action === "import" && mode === "project") throw new Error("project revoked");
		};
		await expect(f.agent.run(f.request, fixture(), musicLease, new AbortController().signal)).rejects.toThrow(
			"revoked",
		);
		expect(f.calls).toEqual(["search"]);
	}
});
it("cancelled music discovery cannot proceed to import", async () => {
	const f = setupMusic("edit", [searchMusic, importMusic]);
	const controller = new AbortController();
	const search = f.music.catalog.search;
	f.music.catalog.search = async (...args) => {
		const result = await search(...args);
		controller.abort();
		return result;
	};
	await expect(f.agent.run(f.request, fixture(), musicLease, controller.signal)).rejects.toThrow();
	expect(f.calls).toEqual(["search"]);
});
it("selected music cannot be proposed as picture", async () => {
	const clip = fixture().clips.find((item) => item.id === "music");
	if (!clip) throw new Error("Missing fixture");
	const f = setupMusic("edit", [
		searchMusic,
		importMusic,
		{
			action: "propose",
			batch: [
				{ type: "insert", mode: "preserve", clips: [{ ...clip, id: "invalid-picture", trackId: "V1" }] },
			],
			selections: [],
			explanation: "Wrong placement",
		},
		{ action: "clarify", text: "Use audio only" },
	]);
	expect((await f.agent.run(f.request, fixture(), musicLease, new AbortController().signal)).kind).toBe(
		"clarification",
	);
	expect(JSON.stringify(f.seen.at(-1))).toContain("only be placed as audio");
});

function lifecycle(f: ReturnType<typeof setup>, tool: string) {
	return f.progress.filter((event) => event.callId && event.tool === tool);
}

it("persists paired real model, search and inspection activity without exposing model or media data", async () => {
	const f = setup("ask", [
		{ action: "search", query: "private-search-value" },
		{ action: "inspect", assetId: "A" },
		{ action: "reply", text: "private-model-output" },
	]);
	const original = f.model.turn;
	f.model.turn = async (...args) => {
		expect(args[3]).toBeUndefined();
		return original(...args);
	};
	await f.agent.run(f.request, fixture(), musicLease, new AbortController().signal);
	for (const [tool, count] of [
		["model.turn", 3],
		["media.search", 1],
		["media.inspect", 1],
	] as const) {
		const events = lifecycle(f, tool);
		expect(events).toHaveLength(count * 2);
		for (let i = 0; i < events.length; i += 2) {
			expect(events[i]).toMatchObject({ state: "running", requestId: "request", jobId: "job", fence: "1" });
			expect(events[i + 1]).toMatchObject({ state: "success", callId: events[i]?.callId });
		}
	}
	const publicData = JSON.stringify(f.progress);
	for (const secret of [
		"private-search-value",
		"private-model-output",
		"A local transcript",
		"base64",
		"Writing animation code",
	])
		expect(publicData).not.toContain(secret);
});

it("persists frame and selected-original activity and validates a reviewable proposal", async () => {
	const f = setup("edit", [
		{ action: "frame", frame: 1 },
		{ action: "search", query: "camera" },
		{ action: "inspect", assetId: "A" },
		{
			action: "import",
			selection: {
				assetId: "A",
				fingerprint: "hash-a",
				startFrame: 0,
				endFrame: 24,
				reason: "Visible evidence",
			},
		},
		{
			action: "propose",
			batch: [{ type: "gain", clipId: "music", gainDb: -12 }],
			selections: [],
			explanation: "Lower music",
		},
	]);
	expect((await f.agent.run(f.request, fixture(), musicLease, new AbortController().signal)).kind).toBe(
		"candidate",
	);
	for (const tool of ["timeline.frame", "media.import", "timeline.validate"])
		expect(lifecycle(f, tool).map((event) => event.state)).toEqual(["running", "success"]);
});

it("records failed operations with a safe label, never arbitrary error details", async () => {
	const f = setup("ask", [{ action: "search", query: "camera" }]);
	f.connections.repository.candidates = async () => {
		throw new Error("private-token file:///sensitive/path");
	};
	await expect(f.agent.run(f.request, fixture(), musicLease, new AbortController().signal)).rejects.toThrow(
		"private-token",
	);
	expect(lifecycle(f, "media.search").map((event) => event.state)).toEqual(["running", "error"]);
	expect(JSON.stringify(f.progress)).not.toContain("private-token");
	expect(JSON.stringify(f.progress)).not.toContain("sensitive/path");
});

it("records cancellation instead of success when a provider returns after abort", async () => {
	const f = setup("ask", []);
	const controller = new AbortController();
	f.model.turn = async () => {
		controller.abort();
		return { text: '{"action":"reply","text":"Late answer"}', inputTokens: 1, outputTokens: 1 };
	};
	await expect(f.agent.run(f.request, fixture(), musicLease, controller.signal)).rejects.toThrow();
	expect(lifecycle(f, "model.turn").map((event) => event.state)).toEqual(["running", "cancelled"]);
	expect(JSON.stringify(f.progress)).not.toContain("Late answer");
});

it("observes first-cut model turns, including clarification without a timeline change", async () => {
	const f = setup("edit", [{ clarify: "Choose a subject" }]);
	const outcome = await f.agent.run(
		{ ...f.request, original_revision_id: null, firstCutMedia: ["A"] },
		{ ...fixture(), clips: [] },
		musicLease,
		new AbortController().signal,
	);
	expect(outcome.kind).toBe("clarification");
	expect(lifecycle(f, "model.turn").map((event) => event.state)).toEqual(["running", "success"]);
});

it("keeps simultaneous request and lease identities isolated", async () => {
	const left = setup("ask", [{ action: "reply", text: "Left answer" }]);
	const right = setup("ask", [{ action: "reply", text: "Right answer" }]);
	right.request.id = "other-request";
	await Promise.all([
		left.agent.run(left.request, fixture(), musicLease, new AbortController().signal),
		right.agent.run(
			right.request,
			fixture(),
			{ ...musicLease, id: "other-job", fence: "2" },
			new AbortController().signal,
		),
	]);
	for (const event of left.progress)
		expect(event).toMatchObject({ requestId: "request", jobId: "job", fence: "1" });
	for (const event of right.progress)
		expect(event).toMatchObject({ requestId: "other-request", jobId: "other-job", fence: "2" });
	const leftIds = new Set(lifecycle(left, "model.turn").map((event) => event.callId));
	for (const event of lifecycle(right, "model.turn")) expect(leftIds.has(event.callId)).toBe(false);
});
