import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fixture } from "../../../../shared/editor/test-fixtures.ts";
import { DEFAULT_WORKSPACE_CONFIG } from "../../../desktop/src/host/watcher/config.ts";
import type { AgentContext } from "../agent/service.ts";
import type { HostConfig } from "../config.ts";
import { PostgresMediaRepository } from "../db/media.ts";
import { migrate } from "../db/migrate.ts";
import { createPool } from "../db/pool.ts";
import { HostRepository } from "../db/repository.ts";
import { IndexedMediaService, LegacyLifecycle } from "../legacy/lifecycle.ts";
import { createToolRunner } from "../media/process.ts";
import { MediaService } from "../media/service.ts";
import { createConnectorRuntime } from "./connector-runtime.ts";
import type { ModelInput } from "./model.ts";
import { PlanModel } from "./model.ts";

const url = process.env.HOST_TEST_DATABASE_URL;
test("agent inspects and validates watched originals independently of staging importer; forged outside originals fail", {
	skip: !url,
}, async (t) => {
	const admin = createPool(url!),
		schema = `agent_indexed_${randomUUID().replaceAll("-", "")}`;
	const directory = await mkdtemp(join(tmpdir(), "agent-indexed-"));
	let pool: ReturnType<typeof createPool> | undefined;
	let watcher: LegacyLifecycle<AgentContext> | undefined;
	try {
		await admin.query(`CREATE SCHEMA ${schema}`);
		const scoped = new URL(url!);
		scoped.searchParams.set("options", `-c search_path=${schema}`);
		pool = createPool(scoped.toString(), 4);
		await migrate(pool);
		await pool.query(
			"INSERT INTO users(id,email,name,role,created_at) VALUES('owner','owner@example.test','Owner','admin',0)",
		);
		await pool.query("INSERT INTO host_owner(user_id,password_hash) VALUES('owner','unused-test-hash')");
		await pool.query("INSERT INTO teams(id,name,slug,created_at) VALUES('team','Team','team',0)");
		await pool.query(
			"INSERT INTO projects(id,team_id,name,created_at,updated_at) VALUES('project','team','Project',0,0)",
		);
		const source = join(directory, "watched"),
			staging = join(directory, "staging"),
			outside = join(directory, "outside"),
			root = join(directory, "managed");
		await Promise.all([source, staging, outside].map((p) => mkdir(p)));
		const run = createToolRunner({
			ffmpeg: process.env.KINEMA_TEST_FFMPEG ?? "ffmpeg",
			ffprobe: process.env.KINEMA_TEST_FFPROBE ?? "ffprobe",
		});
		const filename = join(source, `${randomUUID()}.mp4`);
		await run("ffmpeg", [
			"-hide_banner",
			"-loglevel",
			"error",
			"-f",
			"lavfi",
			"-i",
			"color=c=blue:s=160x90:r=24",
			"-t",
			"1",
			"-c:v",
			"libx264",
			"-threads",
			"1",
			"-pix_fmt",
			"yuv420p",
			filename,
		]);
		const mediaRepository = new PostgresMediaRepository(pool);
		const authorize = async (context: AgentContext, project: string) => {
			assert.equal(context.userId, "owner");
			assert.equal(project, "project");
		};
		const media = new IndexedMediaService({
			root,
			importRoots: [source],
			repository: mediaRepository,
			authorize,
			run,
		});
		const importer = new MediaService({
			root,
			importRoots: [staging],
			repository: mediaRepository,
			authorize,
			run,
		});
		await media.initialize();
		await importer.initialize();
		watcher = new LegacyLifecycle({
			pool,
			media,
			context: { userId: "owner" },
			roots: [
				{
					id: "watch",
					projectId: "project",
					path: source,
					config: { ...DEFAULT_WORKSPACE_CONFIG, folders: [{ path: "", kind: "raw" }], stabilityMs: 0 },
				},
			],
		});
		assert.deepEqual(await watcher.scan(), { indexed: 1, missing: 0, errors: 0, busy: false });
		const record = (await mediaRepository.list("project"))[0]!;
		assert.equal(record.path, filename);
		await assert.rejects(
			importer.resolve({ userId: "owner" }, "project", record.id),
			/outside approved roots/,
		);
		const document = {
			...fixture(),
			tracks: [{ id: "V1", kind: "video" as const, role: "picture" as const }],
			clips: [
				{
					id: "shot",
					mediaId: record.id,
					fingerprint: record.fingerprint,
					streamIndex: 0,
					sourceIn: 0,
					sourceOut: 24,
					timelineStart: 0,
					duration: 24,
					trackId: "V1",
					linkedGroupId: null,
					gainDb: 0,
				},
			],
		};
		const repository = new HostRepository(pool);
		const batch = [{ type: "trim", clipId: "shot", sourceIn: 0, sourceOut: 12, mode: "preserve" }];
		const invoke = async (
			assetId: string,
			inspect: boolean,
			selectedDocument = document,
			agentMedia: MediaService<AgentContext> = media,
		) => {
			const sequence = await repository.createSequence("owner", {
				projectId: "project",
				name: "Indexed-media security fixture",
				width: selectedDocument.width,
				height: selectedDocument.height,
				rateNum: selectedDocument.frameRate.numerator,
				rateDen: selectedDocument.frameRate.denominator,
				startTimecode: selectedDocument.startTimecode,
				dropFrame: selectedDocument.dropFrame,
				audioSampleRate: selectedDocument.sampleRate,
			});
			const request = await repository.submit({
				projectId: "project",
				sequenceId: String(sequence.id),
				requesterId: "owner",
				action: "edit",
				idempotencyKey: randomUUID(),
				instructions: "Inspect the watched shot; trim it to twelve frames only if its image is blue.",
				expectedRevisionId: null,
			});
			const job = await repository.claim("indexed-media-test", 300);
			assert.ok(job, "The integration request must acquire a real job lease");
			assert.equal(job.request_id, request.id);
			const actions: unknown[] = [
				{ action: "search", query: "watched" },
				...(inspect ? [{ action: "inspect", assetId }] : []),
				{ action: "propose", batch, selections: [], explanation: "Trimmed the inspected shot" },
			];
			const seen: ModelInput[][] = [];
			const runtime = await createConnectorRuntime({
				config: { dataDir: directory } as HostConfig,
				repository,
				media: agentMedia,
				credentials: { read: async () => null, write: async () => {}, remove: async () => {} },
			});
			t.mock.method(runtime.connections, "assertBackground", async () => {});
			t.mock.method(runtime.connections.repository, "remoteAsset", async () => null);
			t.mock.method(runtime.connections.repository, "getDrive", async () => null);
			t.mock.method(runtime.connections.repository, "candidates", async () => ({
				items: [{ assetId: record.id, description: "Watched shot" }],
			}));
			t.mock.method(runtime.connections.repository, "recordUsage", async () => {});
			const modelMock = t.mock.method(PlanModel.prototype, "turn", async (input: readonly ModelInput[]) => {
				seen.push(structuredClone(input) as ModelInput[]);
				assert.ok(actions.length);
				const action = actions.shift() as { action: string };
				// Scripted visual evaluator, not live model inference: the decision uses returned JPEG pixels.
				if (action.action === "propose" && inspect) {
					const images = input
						.flatMap((message) => (typeof message.content === "string" ? [] : message.content))
						.filter((part) => part.type === "input_image");
					assert.ok(images.length > 0, "The model must receive actual source stills");
					const image = images[0]!;
					assert.equal(image.type, "input_image");
					if (image.type !== "input_image") throw new Error("Missing image evidence");
					const jpeg = join(directory, `${randomUUID()}.jpg`),
						pixel = join(directory, `${randomUUID()}.rgb`);
					await writeFile(jpeg, Buffer.from(image.image_url.split(",")[1]!, "base64"));
					await run("ffmpeg", [
						"-hide_banner",
						"-loglevel",
						"error",
						"-i",
						jpeg,
						"-vf",
						"scale=1:1",
						"-frames:v",
						"1",
						"-pix_fmt",
						"rgb24",
						"-f",
						"rawvideo",
						pixel,
					]);
					const rgb = await readFile(pixel);
					await Promise.all([rm(jpeg), rm(pixel)]);
					if (!(rgb[2]! > rgb[0]! + 100 && rgb[2]! > rgb[1]! + 100))
						return {
							text: JSON.stringify({
								action: "clarify",
								text: "The returned image is not blue; leave the shot unchanged.",
							}),
							inputTokens: 1,
							outputTokens: 1,
						};
				}
				return { text: JSON.stringify(action), inputTokens: 1, outputTokens: 1 };
			});
			try {
				const result = await runtime.agent(
					request,
					selectedDocument,
					job.lease,
					new AbortController().signal,
				);
				const activity = (await repository.events("owner", "project", "0", 1000)).filter(
					(event) =>
						event.type === "request.progress" &&
						(event.data as { requestId?: string }).requestId === request.id,
				);
				assert.ok(activity.length > 0, "The real lease must persist observable agent activity");
				for (const event of activity) {
					assert.equal((event.data as { jobId: string }).jobId, job.lease.id);
					assert.equal((event.data as { fence: string }).fence, job.lease.fence);
				}
				return { result, seen };
			} finally {
				await runtime.close();
				modelMock.mock.restore();
			}
		};
		const success = await invoke(record.id, true);
		assert.equal(success.result.kind, "candidate");
		assert.match(JSON.stringify(success.seen), /data:image\/jpeg;base64/);
		// The record has valid bytes and fingerprint, but no approved path: both tool paths must refuse it.
		await assert.rejects(invoke(record.id, true, document, importer), /outside approved roots/);
		const forbidden = join(outside, "forged.mp4");
		await copyFile(filename, forbidden);
		await pool.query("UPDATE host_media SET local_path=$2 WHERE id=$1", [record.id, forbidden]);
		await assert.rejects(invoke(record.id, true), /outside approved roots/);
		await assert.rejects(invoke(record.id, false), /outside approved roots/);
	} finally {
		await watcher?.stop();
		await pool?.end();
		await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
		await admin.end();
		await rm(directory, { recursive: true, force: true });
	}
});
