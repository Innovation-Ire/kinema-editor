import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { createPool, requiredRow } from "./db/pool.ts";
import type { HostRepository } from "./db/repository.ts";

const database = process.env.HOST_TEST_DATABASE_URL;
const run = promisify(execFile);
// Override only to exercise the coordinator's integrated checkout from a delegated worktree.
const runtimeUrl = process.env.HOST_TEST_RUNTIME_ROOT
	? pathToFileURL(join(process.env.HOST_TEST_RUNTIME_ROOT, "apps/host/src/runtime.ts"))
	: new URL("./runtime.ts", import.meta.url);
type Runtime = {
	repository: HostRepository;
	sessions: import("./security/sessions.ts").SessionService;
	app: { request(url: string, init?: RequestInit): Promise<Response> };
	media: unknown;
	renderer: unknown;
	close(): Promise<void>;
};

test("integrated host: real PostgreSQL, verified upload, native render, edits, restore, export, Ask and cancellation", {
	skip: !database,
	timeout: 180000,
}, async (t) => {
	const { createRuntime } = await import(runtimeUrl.href);
	const { JobRunner } = await import(new URL("./jobs/runner.ts", runtimeUrl).href);
	const directory = await mkdtemp(join(tmpdir(), "kinema-runtime-"));
	const ffmpeg = process.env.KINEMA_FFMPEG ?? "ffmpeg";
	const ffprobe = process.env.KINEMA_FFPROBE ?? "ffprobe";
	const admin = createPool(database!);
	const schema = `runtime_${randomUUID().replaceAll("-", "")}`;
	let runtime: Runtime | undefined;
	try {
		await admin.query(`CREATE SCHEMA ${schema}`);
		const url = new URL(database!);
		url.searchParams.set("options", `-c search_path=${schema}`);
		const origin = "http://127.0.0.1:5297";
		runtime = (await createRuntime({
			hostId: randomUUID(),
			dataDir: directory,
			databaseUrl: url.toString(),
			origin,
			bind: "127.0.0.1",
			port: 5297,
			setupToken: "s".repeat(32),
			assetsDir: directory,
			mediaRoots: [],
			ffmpeg,
			ffprobe,
		})) as Runtime;
		const host = runtime;
		let cookie = "",
			csrf = "";
		const call = (
			path: string,
			method = "GET",
			body?: unknown,
			authenticated = true,
			extra: Record<string, string> = {},
		) =>
			host.app.request(`${origin}/api/editor${path}`, {
				method,
				headers: {
					origin,
					...(authenticated ? { cookie, "x-csrf-token": csrf } : {}),
					...(body === undefined ? {} : { "content-type": "application/json" }),
					...extra,
				},
				...(body === undefined
					? {}
					: { body: body instanceof Uint8Array ? new Uint8Array(body).buffer : JSON.stringify(body) }),
			});
		const json = async (
			path: string,
			method = "GET",
			body?: unknown,
			status = 200,
		): Promise<Record<string, unknown>> => {
			const response = await call(path, method, body);
			const text = await response.text();
			assert.equal(response.status, status, `${method} ${path}: ${text}`);
			return JSON.parse(text) as Record<string, unknown>;
		};
		const setup = await call(
			"/setup",
			"POST",
			{
				name: "Runtime Owner",
				email: "runtime@example.com",
				password: "correct horse runtime password",
				deviceName: "Integration",
				setupToken: "s".repeat(32),
			},
			false,
		);
		assert.equal(setup.status, 201, await setup.clone().text());
		cookie = setup.headers.get("set-cookie")?.split(";")[0] ?? "";
		assert.ok(cookie);
		const session = await json("/session");
		csrf = String(session.csrfToken);
		assert.ok(csrf);
		assert.equal((await json("/session")).csrfToken, csrf);
		const userId = String((session.user as { id: string }).id);
		await t.test("local control stays private, scoped to editing and revocable", async () => {
			const { listenControl } = await import(new URL("./server.ts", runtimeUrl).href);
			const close = await listenControl(host.app, { dataDir: directory }, host.sessions);
			const control = (...args: string[]) =>
				run(process.execPath, ["scripts/editor/control.ts", ...args], {
					env: { ...process.env, KINEMA_DATA_DIR: directory },
				});
			try {
				assert.equal((await stat(join(directory, "control.sock"))).mode & 0o777, 0o600);
				assert.ok(JSON.parse((await control("GET", "/projects")).stdout).projects.length);
				await assert.rejects(control("GET", "/session"), /403/);
				const devices = (await json("/session")).devices as { id: string; name: string }[];
				const agent = devices.find((device) => device.name === "Local agent API");
				assert.ok(agent);
				await json(`/devices/${agent.id}/revoke`, "POST", {});
				await assert.rejects(control("GET", "/projects"), /401/);
			} finally {
				await close();
			}
		});
		assert.equal((await call("/storage", "GET", undefined, false)).status, 401);
		assert.deepEqual(await json("/storage"), { usage: [] });
		const project = await json("/projects", "POST", { name: "Native runtime fixture" }, 201);
		const projectId = String(project.id);
		const drivePath = `/projects/${projectId}/drive`;
		assert.equal((await call(drivePath, "GET", undefined, false)).status, 401);
		const drive = await json(drivePath);
		assert.equal(drive.status, "disconnected");
		assert.equal(drive.scope, "https://www.googleapis.com/auth/drive.readonly");
		assert.equal(drive.configured, false);
		assert.equal(drive.signedIn, false);
		assert.equal((await call(`${drivePath}/folders`, "GET", undefined, false)).status, 401);
		await json(`${drivePath}/folders`, "GET", undefined, 409);
		await json(`${drivePath}/authorize`, "POST", { scopeConsent: false }, 400);
		await json(`${drivePath}/authorize`, "POST", { scopeConsent: true }, 409);
		await json(
			`${drivePath}/connect`,
			"POST",
			{
				folderId: "empty-project",
				includeDescendants: false,
				autonomousSourcing: false,
				maxDownloadBytes: 1024,
				maxCacheBytes: 2048,
				scopeConsent: true,
			},
			409,
		);
		assert.deepEqual(await json(drivePath), drive);
		await t.test("Drive files show only completed scans for active links", async () => {
			assert.equal((await call(`${drivePath}/files`, "GET", undefined, false)).status, 401);
			assert.deepEqual(await json(`${drivePath}/files`), { linked: false, files: [] });
			const pool = host.repository.pool;
			await pool.query(
				"INSERT INTO host_drive_connections(id,project_id,credential_ref,root_folder_id,state,limits) VALUES('test-drive',$1,'test','root','active','{}')",
				[projectId],
			);
			const assetId = `drive:${randomUUID()}`;
			await pool.query(
				`INSERT INTO host_drive_catalog(connection_id,file_id,version,original_name,parent_id,size_bytes,can_download,discovery,seen_scan_id)
			VALUES('test-drive','file','1','Photo.jpg','nested',123,true,$1,'scan'),('test-drive','removed','1','Missing.jpg','nested',123,false,$1,'old')`,
				[JSON.stringify({ assetId, folderName: "Shoot", mimeType: "image/jpeg" })],
			);
			assert.deepEqual((await json(`${drivePath}/files`)).files, []);
			await pool.query("UPDATE host_drive_connections SET last_complete_scan_at=now() WHERE id='test-drive'");
			assert.deepEqual(await json(`${drivePath}/files`), {
				linked: true,
				scanned: true,
				folderName: "Shoot",
				files: [
					{
						id: assetId,
						bytes: 123,
						createdAt: 0,
						name: "Photo.jpg",
						mimeType: "image/jpeg",
						url: "https://drive.google.com/file/d/file/view",
					},
				],
			});
			await json(`${drivePath}/pause`, "POST", {});
			assert.deepEqual((await json(`${drivePath}/files`)).files, []);
			assert.equal((await call(`${drivePath}/files/${encodeURIComponent(assetId)}/thumbnail`)).status, 404);
		});
		assert.equal((await call(`/projects/${projectId}/uploads`, "POST", {}, false)).status, 401);
		const source = join(directory, "fixture.mp4");
		await run(ffmpeg, [
			"-nostdin",
			"-hide_banner",
			"-loglevel",
			"error",
			"-f",
			"lavfi",
			"-i",
			"testsrc2=size=160x90:rate=24:duration=2",
			"-c:v",
			"libx264",
			"-threads",
			"1",
			"-pix_fmt",
			"yuv420p",
			"-an",
			"-movflags",
			"+faststart",
			source,
		]);
		const bytes = await readFile(source);
		const fingerprint = createHash("sha256").update(bytes).digest("hex");
		const upload = await json(
			`/projects/${projectId}/uploads`,
			"POST",
			{ filename: "fixture.mp4", contentType: "video/mp4", size: bytes.length, checksum: fingerprint },
			201,
		);
		const uploadPath = `/projects/${projectId}/uploads/${String(upload.id)}`;
		const sent = await call(uploadPath, "PUT", bytes, true, {
			"content-type": "application/octet-stream",
			"upload-offset": "0",
		});
		assert.equal(sent.status, 200, await sent.clone().text());
		assert.equal(sent.headers.get("upload-offset"), String(bytes.length));
		const media = await json(`${uploadPath}/complete`, "POST");
		assert.equal(media.fingerprint, fingerprint);
		assert.deepEqual(await json("/storage"), { usage: [{ kind: "media", files: 1, bytes: bytes.length }] });
		assert.equal("path" in media, false);
		const original = await call(`/projects/${projectId}/media/${String(media.id)}/original`);
		assert.equal(original.status, 200);
		assert.equal(
			createHash("sha256")
				.update(Buffer.from(await original.arrayBuffer()))
				.digest("hex"),
			fingerprint,
		);
		const brief = { name: "First cut", brief: "Use the strongest shot", idempotencyKey: "brief" };
		const blocked = await call(`/projects/${projectId}/sequences`, "POST", brief);
		assert.equal(blocked.status, 409, await blocked.clone().text());
		const ambiguous = await call(`/projects/${projectId}/sequences`, "POST", {
			...brief,
			sourceRanges: [{ mediaId: media.id, sourceInFrame: 0, sourceOutFrame: 48 }],
		});
		assert.equal(ambiguous.status, 400, await ambiguous.clone().text());
		const sequence = await json(
			`/projects/${projectId}/sequences`,
			"POST",
			{
				name: "Fixture sequence",
				sourceRanges: [{ mediaId: media.id, sourceInFrame: 0, sourceOutFrame: 48 }],
				idempotencyKey: "initialize",
			},
			201,
		);
		const sequenceId = String(sequence.id);
		let modelCalls = 0;
		// Deterministic agent only: persistence, HTTP, media and renderer are the real runtime instances.
		const runner = new JobRunner({
			repository: host.repository,
			media: host.media,
			renderer: host.renderer,
			agent: async () => {
				modelCalls++;
				return { kind: "answer", text: "This cut contains the verified fixture." };
			},
		});
		const execute = async (expectedState = "published") => {
			const job = await host.repository.claim("runtime-integration");
			assert.ok(job, "Expected a queued job");
			await runner.execute(job);
			const request = requiredRow(
				await host.repository.pool.query("SELECT * FROM host_requests WHERE id=$1", [job.request_id]),
			);
			assert.equal(
				request.state,
				expectedState,
				JSON.stringify(await host.repository.getRequest(userId, String(request.id))),
			);
			return { job, request };
		};
		const initial = await execute();
		assert.equal(modelCalls, 0);
		const first = String(initial.request.target_revision_id);
		const timeline = await json(`/sequences/${sequenceId}/timeline`);
		assert.equal(timeline.revisionId, first);
		assert.ok((timeline.document as { clips: unknown[] }).clips.length);
		const firstRevision = requiredRow(
			await host.repository.pool.query("SELECT snapshot FROM host_revisions WHERE id=$1", [first]),
		);
		const snapshot = firstRevision.snapshot as { clips: { id: string; duration: number }[] };
		const clip = snapshot.clips[0];
		assert.ok(clip);
		assert.equal(clip.duration, 48);
		const initialPublication = requiredRow(
			await host.repository.pool.query("SELECT * FROM host_publications WHERE revision_id=$1", [first]),
		);
		const artifact = requiredRow(
			await host.repository.pool.query("SELECT * FROM host_artifacts WHERE id=$1", [
				initialPublication.artifact_id,
			]),
		);
		const probe = JSON.parse(
			(
				await run(ffprobe, [
					"-v",
					"error",
					"-show_entries",
					"format=duration:stream=codec_type,width,height",
					"-of",
					"json",
					String(artifact.local_path),
				])
			).stdout,
		) as { format: { duration: string }; streams: { width?: number; height?: number }[] };
		assert.ok(Math.abs(Number(probe.format.duration) - 2) < 0.1);
		assert.equal(probe.streams[0]?.width, 160);
		const trim = {
			expectedRevisionId: first,
			idempotencyKey: "manual-trim",
			operations: [{ type: "trim", clipId: clip.id, sourceIn: 0, sourceOut: 24, mode: "ripple" }],
		};
		await json(`/sequences/${sequenceId}/edits`, "POST", trim, 202);
		const trimmed = await execute();
		const second = String(trimmed.request.target_revision_id);
		assert.notEqual(second, first);
		const trimmedSnapshot = requiredRow(
			await host.repository.pool.query("SELECT snapshot FROM host_revisions WHERE id=$1", [second]),
		).snapshot as { clips: { duration: number }[] };
		assert.equal(trimmedSnapshot.clips[0]?.duration, 24);
		assert.equal(modelCalls, 0);
		await json(
			`/sequences/${sequenceId}/restore`,
			"POST",
			{ revisionId: first, expectedRevisionId: second, idempotencyKey: "restore" },
			202,
		);
		const restored = await execute();
		const third = String(restored.request.target_revision_id);
		assert.notEqual(third, first);
		assert.deepEqual(
			requiredRow(
				await host.repository.pool.query("SELECT snapshot FROM host_revisions WHERE id=$1", [third]),
			).snapshot,
			firstRevision.snapshot,
		);
		const preflight = await json(`/sequences/${sequenceId}/exports/preflight`, "POST", {
			revisionId: third,
			format: "mp4",
		});
		assert.deepEqual(preflight.blockers, []);
		await json(
			`/sequences/${sequenceId}/exports`,
			"POST",
			{
				revisionId: third,
				format: "mp4",
				preflightId: preflight.id,
				fullOriginalConsent: false,
				acceptedWarnings: [],
				idempotencyKey: "export",
			},
			202,
		);
		await t.test("MP4 export of an already-rendered revision completes", async () => {
			const exported = await execute("completed");
			assert.ok((exported.request.result as { artifactId: string }).artifactId);
			const completedId = (exported.request.result as { artifactId: string }).artifactId;
			assert.equal(
				(await json(`/jobs/${exported.job.id}`)).artifactUrl,
				`/api/editor/artifacts/${completedId}`,
			);
			const completed = requiredRow(
				await host.repository.pool.query("SELECT * FROM host_artifacts WHERE id=$1", [completedId]),
			);
			const queueExport = (key: string) =>
				json(
					`/sequences/${sequenceId}/exports`,
					"POST",
					{
						revisionId: third,
						format: "mp4",
						preflightId: preflight.id,
						fullOriginalConsent: false,
						acceptedWarnings: [],
						idempotencyKey: key,
					},
					202,
				);
			await queueExport("duplicate-export");
			const storage = await json("/storage");
			const duplicate = await execute("completed");
			assert.deepEqual(await json("/storage"), storage);
			const duplicateId = (duplicate.request.result as { artifactId: string }).artifactId;
			const duplicateArtifact = requiredRow(
				await host.repository.pool.query("SELECT * FROM host_artifacts WHERE id=$1", [duplicateId]),
			);
			assert.notEqual(duplicateId, completedId);
			assert.equal(duplicateArtifact.local_path, completed.local_path);
			assert.equal(duplicateArtifact.sha256, completed.sha256);
			const published = requiredRow(
				await host.repository.pool.query(
					"SELECT a.* FROM host_publications p JOIN host_artifacts a ON a.id=p.artifact_id WHERE p.revision_id=$1",
					[third],
				),
			);
			assert.equal(published.local_path, completed.local_path);
			const assertCompletedBytes = async () => {
				for (const id of [completedId, duplicateId, String(published.id)]) {
					const response = await call(`/artifacts/${id}`);
					assert.equal(response.status, 200);
					assert.equal(
						createHash("sha256")
							.update(Buffer.from(await response.arrayBuffer()))
							.digest("hex"),
						completed.sha256,
					);
				}
				assert.equal(
					createHash("sha256")
						.update(await readFile(String(completed.local_path)))
						.digest("hex"),
					completed.sha256,
				);
			};
			await assertCompletedBytes();
			for (const running of [false, true]) {
				const pending = await queueExport(`shared-cancel-${running}`);
				let referenceId: string | undefined;
				if (running) {
					const claimed = await host.repository.claim("shared-export-cancel");
					assert.ok(claimed);
					assert.equal(claimed.id, pending.id);
					// Model an interruption after recording cached bytes but before finishing the export.
					const reference = await host.repository.recordArtifact(claimed.lease, {
						revisionId: third,
						profile: { format: "mp4" },
						localPath: String(completed.local_path),
						sha256: String(completed.sha256),
						sizeBytes: String(completed.size_bytes),
						validation: { valid: true },
					});
					referenceId = String(reference.id);
				}
				await json(`/jobs/${String(pending.id)}/cancel`, "POST");
				await assertCompletedBytes();
				// No public delete API exists: exercise only permitted relational reference/job deletion.
				// FK integrity prevents deleting a job until its own artifact references are removed.
				if (referenceId) {
					await assert.rejects(
						host.repository.pool.query("DELETE FROM host_jobs WHERE id=$1", [pending.id]),
						(error: unknown) => (error as { code?: string }).code === "23503",
					);
					const deleted = await host.repository.pool.query(
						"DELETE FROM host_artifacts WHERE id=$1 AND job_id=$2",
						[referenceId, pending.id],
					);
					assert.equal(deleted.rowCount, 1);
				}
				assert.equal(
					(
						await host.repository.pool.query("DELETE FROM host_jobs WHERE id=$1 AND state='cancelled'", [
							pending.id,
						])
					).rowCount,
					1,
				);
				await assertCompletedBytes();
			}
		});
		const otioPreflight = await json(`/sequences/${sequenceId}/exports/preflight`, "POST", {
			revisionId: third,
			format: "otio",
		});
		assert.deepEqual(otioPreflight.blockers, []);
		await json(
			`/sequences/${sequenceId}/exports`,
			"POST",
			{
				revisionId: third,
				format: "otio",
				preflightId: otioPreflight.id,
				fullOriginalConsent: false,
				acceptedWarnings: (otioPreflight.warnings as { id: string }[]).map((w) => w.id),
				idempotencyKey: "otio-export",
			},
			202,
		);
		const otioExport = await execute("completed");
		assert.ok((otioExport.request.result as { artifactId: string }).artifactId);
		const head = async () =>
			requiredRow(
				await host.repository.pool.query("SELECT head_revision_id FROM host_sequences WHERE id=$1", [
					sequenceId,
				]),
			).head_revision_id;
		assert.equal(await head(), third);
		const cancelled = await json(
			`/sequences/${sequenceId}/edits`,
			"POST",
			{ ...trim, expectedRevisionId: third, idempotencyKey: "cancel" },
			202,
		);
		await json(`/jobs/${String(cancelled.id)}/cancel`, "POST");
		assert.equal(await host.repository.claim("after-cancel"), null);
		assert.equal(await head(), third);
		const runningCancel = await json(
			`/sequences/${sequenceId}/edits`,
			"POST",
			{ ...trim, expectedRevisionId: third, idempotencyKey: "cancel-running" },
			202,
		);
		const cancelledLease = await host.repository.claim("cancel-running-worker");
		assert.ok(cancelledLease);
		await json(`/jobs/${String(runningCancel.id)}/cancel`, "POST");
		await runner.execute(cancelledLease);
		assert.equal(
			requiredRow(
				await host.repository.pool.query("SELECT state FROM host_jobs WHERE id=$1", [cancelledLease.id]),
			).state,
			"cancelled",
		);
		assert.equal(await head(), third);
		const revisionsBefore = requiredRow(
			await host.repository.pool.query("SELECT count(*) AS count FROM host_revisions WHERE sequence_id=$1", [
				sequenceId,
			]),
		).count;
		const publicationsBefore = requiredRow(
			await host.repository.pool.query("SELECT count(*) AS count FROM host_publications"),
		).count;
		// The composed runtime intentionally reports no connected model. Test that gate, then enqueue
		// an authorized Ask directly to exercise the real runner's read-only branch without OAuth.
		const blockedAsk = await call(`/sequences/${sequenceId}/requests`, "POST", {
			action: "ask",
			text: "What is in the cut?",
			expectedRevisionId: third,
			idempotencyKey: "blocked-ask",
		});
		assert.equal(blockedAsk.status, 409, await blockedAsk.clone().text());
		await host.repository.submit({
			projectId,
			sequenceId,
			requesterId: userId,
			action: "ask",
			instructions: "What is in the cut?",
			expectedRevisionId: third,
			idempotencyKey: "ask",
		});
		await execute("completed");
		assert.equal(modelCalls, 1);
		assert.equal(await head(), third);
		assert.equal(
			requiredRow(
				await host.repository.pool.query(
					"SELECT count(*) AS count FROM host_revisions WHERE sequence_id=$1",
					[sequenceId],
				),
			).count,
			revisionsBefore,
		);
		assert.equal(
			requiredRow(await host.repository.pool.query("SELECT count(*) AS count FROM host_publications")).count,
			publicationsBefore,
		);
		await t.test(
			"video comments queue one timecoded request and publish the replacement title in the same stack",
			async (t) => {
				const { ConnectionService } = await import(new URL("./connectors/service.ts", runtimeUrl).href);
				const { createAgentService } = await import(new URL("./agent/service.ts", runtimeUrl).href);
				t.mock.method(ConnectionService.prototype, "modelStatus", async () => ({
					status: "connected",
					verifiedAt: new Date().toISOString(),
					backgroundAuthorized: true,
					model: "fixture",
					reasoning: "high",
				}));
				const videoId = String(
					requiredRow(
						await host.repository.pool.query("SELECT video_id FROM host_publications WHERE revision_id=$1", [
							third,
						]),
					).video_id,
				);
				const path = `/projects/${projectId}/review?video=${videoId}`;
				const review = await json(path);
				assert.equal(review.currentVideoId, videoId);
				assert.equal(review.revisionId, third);
				assert.equal(review.durationFrames, 48);
				assert.equal((await call(path, "GET", undefined, false)).status, 401);
				const body = {
					action: "edit",
					text: "Redesign the opening title",
					reviewVideoId: videoId,
					expectedRevisionId: third,
					range: { startFrame: 12, endFrame: 13 },
					idempotencyKey: "review-title",
				};
				const requests = `/sequences/${sequenceId}/requests`;
				assert.equal(
					(await call(requests, "POST", { ...body, reviewVideoId: initialPublication.video_id })).status,
					400,
				);
				const queued = await json(requests, "POST", body, 202);
				assert.equal((await json(requests, "POST", body, 202)).id, queued.id);
				let turns = 0;
				const agent = createAgentService({
					repository: host.repository,
					media: host.media,
					driveStagingDirectory: directory,
					connections: {
						async assertBackground() {},
						repository: {
							async reserveUsage() {
								return { async settle() {} };
							},
						},
					},
					model: {
						async turn(input: unknown) {
							assert.match(JSON.stringify(input), /data:image\/jpeg;base64/);
							if (!turns++)
								return {
									text: JSON.stringify({
										action: "frame",
										frame: 18,
										layers: [
											{
												startFrame: 0,
												endFrame: 48,
												motion: "fade",
												elements: [
													{ kind: "ellipse", x: 0.25, y: 0.25, width: 0.5, height: 0.5, color: "#ff9900" },
												],
											},
										],
									}),
									inputTokens: 10,
									outputTokens: 20,
								};
							assert.equal(JSON.stringify(input).match(/data:image\/jpeg;base64/g)?.length, 2);
							return {
								text: JSON.stringify({
									action: "propose",
									selections: [],
									batch: [
										{
											type: "graphics",
											layers: [
												{
													startFrame: 0,
													endFrame: 48,
													motion: "rise",
													elements: [
														{ kind: "rect", x: 0, y: 0, width: 1, height: 1, color: "#141414" },
														{
															kind: "text",
															x: 0.1,
															y: 0.5,
															text: "Ebb & Flow < B",
															font: "serif",
															align: "left",
															bold: true,
															size: 0.12,
															color: "#eeeeee",
														},
													],
												},
											],
										},
									],
									explanation: "Replaced the opening title.",
								}),
								inputTokens: 10,
								outputTokens: 20,
							};
						},
					},
				});
				const titleRunner = new JobRunner({
					repository: host.repository,
					media: host.media,
					renderer: host.renderer,
					agent: agent.run,
				});
				const job = await host.repository.claim("review");
				assert.ok(job);
				await titleRunner.execute(job);
				const updated = await json(path);
				assert.equal((updated.job as { state: string }).state, "published", JSON.stringify(updated));
				assert.notEqual(updated.currentVideoId, videoId);
				const newest = await json(`/projects/${projectId}/review?video=${updated.currentVideoId}`);
				assert.deepEqual(newest.job, updated.job);
				const activity = await json(`/jobs/${queued.id}/activity`);
				const events = activity.events as { label: string; tool: string | null }[];
				assert.equal(events[0]?.label, "Queued");
				assert.equal(events.at(-1)?.label, "Published");
				for (const tool of [
					"timeline.frame",
					"model",
					"graphics.preview",
					"graphics.render",
					"timeline.graphics",
					"ffmpeg",
					"video.publish",
				])
					assert.ok(
						events.some((e) => e.tool === tool),
						tool,
					);
				assert.doesNotMatch(JSON.stringify(activity), /base64|opening title|Ebb|mp4/);
				const comments = (
					await host.repository.pool.query(
						"SELECT id,text,parent_id,timestamp_seconds FROM comments WHERE video_id=$1 ORDER BY created_at",
						[videoId],
					)
				).rows;
				assert.equal(comments.length, 2);
				assert.equal(comments[0]?.timestamp_seconds, 0.5);
				assert.equal(comments[1]?.parent_id, comments[0]?.id);
				assert.equal(comments[1]?.text, "Replaced the opening title.");
				const revised = await json(`/sequences/${sequenceId}/timeline`);
				const placements = (revised.document as { clips: { duration: number; id: string }[] }).clips;
				assert.equal(placements.length, 1);
				assert.equal(placements[0]?.duration, 48);
				assert.equal(placements[0]?.id, clip.id);
				assert.equal((revised.document as { graphics: unknown[] }).graphics.length, 1);
				const note = comments[0]?.id;
				const follow = {
					action: "ask",
					text: "What did you change?",
					origin: { commentId: note, parentId: note, videoId, revisionId: third },
					expectedRevisionId: third,
					range: { startFrame: 12, endFrame: 13 },
					idempotencyKey: "review-ask",
				};
				assert.equal(
					(
						await call(requests, "POST", {
							...follow,
							origin: { ...follow.origin, videoId: initialPublication.video_id },
						})
					).status,
					400,
				);
				await json(requests, "POST", follow, 202);
				await execute("completed");
				const thread = (
					await host.repository.pool.query(
						"SELECT parent_id FROM comments WHERE video_id=$1 AND parent_id=$2",
						[videoId, note],
					)
				).rows;
				assert.equal(thread.length, 2);
				assert.equal((await json(path)).currentVideoId, updated.currentVideoId);
			},
		);
		await t.test("published artifact is authenticated and byte-identical", async () => {
			const path = `/artifacts/${String(artifact.id)}`;
			assert.equal((await call(path, "GET", undefined, false)).status, 401);
			const response = await call(path);
			assert.equal(response.status, 200, await response.clone().text());
			assert.equal(
				createHash("sha256")
					.update(Buffer.from(await response.arrayBuffer()))
					.digest("hex"),
				artifact.sha256,
			);
		});
	} finally {
		await runtime?.close();
		await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
		await admin.end();
		await rm(directory, { recursive: true, force: true });
	}
});
