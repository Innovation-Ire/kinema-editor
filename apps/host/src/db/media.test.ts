import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { MediaRecord, UploadRecord } from "../media/contracts.ts";
import { MediaService } from "../media/service.ts";
import { audioFixture, musicFixture } from "../music/fixtures.ts";
import { OpenverseMusic } from "../music/openverse.ts";
import { createMusicService } from "../music/service.ts";
import { PostgresMediaRepository } from "./media.ts";
import { migrate } from "./migrate.ts";
import { createPool, type Pool } from "./pool.ts";

const connectionString = process.env.HOST_TEST_DATABASE_URL;
test("PostgreSQL media identity, scoped uploads, concurrent offsets, rollback and restart", {
	skip: !connectionString,
}, async () => {
	if (!connectionString) throw new Error("PostgreSQL fixture not configured");
	const admin = createPool(connectionString);
	const schema = `media_test_${randomUUID().replaceAll("-", "")}`;
	let pool: Pool | undefined;
	try {
		await admin.query(`CREATE SCHEMA ${schema}`);
		const url = new URL(connectionString);
		url.searchParams.set("options", `-c search_path=${schema}`);
		pool = createPool(url.toString(), 4);
		await migrate(pool);
		await pool.query(
			"INSERT INTO users(id,email,name,created_at) VALUES('owner','owner@example.test','Owner',0)",
		);
		await pool.query("INSERT INTO host_owner(user_id,password_hash) VALUES('owner','test-only')");
		await pool.query("INSERT INTO teams(id,name,slug,created_at) VALUES('team','Team','team',0)");
		await pool.query(
			"INSERT INTO projects(id,team_id,name,created_at,updated_at) VALUES('project','team','Project',0,0),('other','team','Other',0,0)",
		);
		let repo = new PostgresMediaRepository(pool);
		const media: MediaRecord = {
			id: "media",
			projectId: "project",
			filename: "clip.mp4",
			contentType: "video/mp4",
			size: 100,
			path: "/private/original",
			fingerprint: "a".repeat(64),
			descriptor: {
				id: "media",
				fingerprint: "a".repeat(64),
				filename: "clip.mp4",
				frameRate: { numerator: 24, denominator: 1 },
				durationFrames: 24,
				hasVideo: true,
				hasAudio: false,
				variableFrameRate: false,
			},
			probe: {
				duration: 1,
				streams: [{ index: 0, kind: "video", codec: "h264", width: 1920, height: 1080 }],
				variableFrameRate: false,
			},
		};
		const [one, two] = await Promise.all([
			repo.put(media),
			repo.put({ ...media, id: "retry", descriptor: { ...media.descriptor, id: "retry" } }),
		]);
		assert.equal(one.id, two.id);
		assert.equal(one.descriptor.id, one.id);
		assert.equal(await repo.get("other", one.id), null);
		const firstProvenance = { first: { license: "cc0", sourceUrl: "https://example.org/first" } };
		await repo.put({ ...media, musicProvenance: firstProvenance });
		assert.deepEqual((await repo.get("project", one.id))?.musicProvenance, firstProvenance);
		await repo.put({ ...media, musicProvenance: { second: { license: "cc0" } } });
		const merged = { ...firstProvenance, second: { license: "cc0" } };
		assert.deepEqual((await repo.get("project", one.id))?.musicProvenance, merged);
		for (const fresh of [false, true]) {
			let checks = 0;
			const record = fresh
				? {
						...media,
						id: "new-failed",
						fingerprint: "b".repeat(64),
						descriptor: { ...media.descriptor, id: "new-failed", fingerprint: "b".repeat(64) },
					}
				: media;
			await assert.rejects(
				repo.put({ ...record, musicProvenance: { rejected: { license: "cc0" } } }, async () => {
					if (++checks === 2) throw new Error("late authorization revoked");
				}),
				/late authorization/,
			);
			assert.equal(checks, 2);
		}
		assert.equal(await repo.get("project", "new-failed"), null);
		assert.deepEqual((await repo.get("project", one.id))?.musicProvenance, merged);

		const root = await mkdtemp(join(tmpdir(), "music-atomic-pg-"));
		try {
			const service = new MediaService({
				root: join(root, "media"),
				importRoots: [],
				repository: repo,
				authorize: async () => {},
				run: async () =>
					JSON.stringify({
						format: { duration: "60" },
						streams: [{ index: 0, codec_type: "audio", codec_name: "mp3", sample_rate: "48000" }],
					}),
			});
			await service.initialize();
			let bytes = audioFixture;
			const music = createMusicService({
				media: service,
				database: pool,
				catalog: new OpenverseMusic(async () => Response.json(musicFixture)),
				request: async () => ({
					status: 200,
					headers: new Headers(),
					body: (async function* () {
						yield bytes;
					})(),
					cancel() {},
				}),
			});
			const existing = await music.importer.import({}, "project", musicFixture.id);
			const original = await repo.get("project", existing.record.id);
			assert.equal(original?.musicProvenance?.[musicFixture.id]?.licenseUrl, musicFixture.license_url);
			const db = pool;
			const count = async () =>
				(await db.query("SELECT count(*)::int AS n FROM host_media WHERE kind='original'")).rows[0]?.n;
			const initial = await count();
			await pool.query(
				`CREATE FUNCTION reject_music_provenance() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.metadata ? 'musicProvenance' THEN RAISE EXCEPTION 'injected provenance persistence failure'; END IF; RETURN NEW; END $$`,
			);
			await pool.query(
				"CREATE TRIGGER reject_music BEFORE INSERT OR UPDATE ON host_media FOR EACH ROW EXECUTE FUNCTION reject_music_provenance()",
			);
			for (const fresh of [false, true]) {
				bytes = fresh ? Buffer.concat([audioFixture, Buffer.from("new-content")]) : audioFixture;
				await assert.rejects(
					music.importer.import({}, "project", musicFixture.id),
					/provenance persistence failure/,
				);
				assert.equal(await count(), initial);
				assert.deepEqual(await repo.get("project", existing.record.id), original);
				assert.deepEqual(await readFile(existing.record.path), audioFixture);
			}
			await pool.query("DROP TRIGGER reject_music ON host_media");
			await pool.query("DROP FUNCTION reject_music_provenance()");
		} finally {
			await rm(root, { recursive: true, force: true });
		}
		await repo.relink("project", one.id, "/private/relinked");
		assert.equal((await repo.get("project", one.id))?.path, "/private/relinked");
		await assert.rejects(repo.relink("other", one.id, "/bad"), /not found/);
		const upload: UploadRecord = {
			id: "upload",
			projectId: "project",
			filename: "clip.mp4",
			contentType: "video/mp4",
			size: 100,
			checksum: media.fingerprint,
			offset: 0,
			expiresAt: Date.now() + 60000,
		};
		await repo.createUpload(upload);
		await assert.rejects(
			repo.withUpload("other", "upload", async () => {}),
			/not found/,
		);
		await Promise.all(
			[1, 2].map(() =>
				repo.withUpload("project", "upload", async (record, save) => {
					await new Promise((resolve) => setTimeout(resolve, 20));
					await save({ ...record, offset: record.offset + 25 });
				}),
			),
		);
		assert.equal(await repo.withUpload("project", "upload", async (record) => record.offset), 50);
		await assert.rejects(
			repo.withUpload("project", "upload", async (record, save) => {
				await save({ ...record, offset: 75 });
				throw new Error("failed disk operation");
			}),
			/failed disk/,
		);
		assert.equal(await repo.withUpload("project", "upload", async (record) => record.offset), 50);
		await assert.rejects(
			repo.withUpload("project", "upload", async (record, save) =>
				save({ ...record, checksum: "b".repeat(64) }),
			),
			/cannot change/,
		);
		await assert.rejects(
			repo.withUpload("project", "upload", async () => repo.get("other", one.id)),
			/another project/,
		);
		const atomic: MediaRecord = {
			...media,
			id: "atomic",
			fingerprint: "b".repeat(64),
			descriptor: { ...media.descriptor, id: "atomic", fingerprint: "b".repeat(64) },
		};
		await assert.rejects(
			repo.withUpload("project", "upload", async () => {
				await repo.put(atomic);
				throw new Error("metadata rollback");
			}),
			/metadata rollback/,
		);
		assert.equal(await repo.get("project", "atomic"), null);
		await repo.withUpload("project", "upload", async (record, save) =>
			save({ ...record, offset: 100, mediaId: one.id }),
		);
		await repo.putTranscript("project", one.id, [{ start: 0, end: 1, text: "Speech" }]);
		assert.deepEqual(await repo.transcript("project", one.id), [{ start: 0, end: 1, text: "Speech" }]);
		assert.equal(await repo.transcript("other", one.id), null);
		await assert.rejects(repo.putTranscript("other", one.id, []), /not found/);
		await pool.end();
		pool = createPool(url.toString());
		repo = new PostgresMediaRepository(pool);
		assert.equal((await repo.get("project", one.id))?.path, "/private/relinked");
		assert.equal(await repo.withUpload("project", "upload", async (record) => record.mediaId), one.id);
	} finally {
		await pool?.end();
		await admin.query(`DROP SCHEMA ${schema} CASCADE`);
		await admin.end();
	}
});
