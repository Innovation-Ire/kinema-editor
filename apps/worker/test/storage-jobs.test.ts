// Storage jobs against a recording fake of R2's S3 API (CopyObject,
// CreateMultipartUpload, UploadPartCopy, Complete, Abort) and the local R2
// binding: class moves (single copy, resumable multipart, failures and
// retries), checksum verification (DigestStream single pass, checkpointed
// segments, match / mismatch / recorded), the lifecycle class sync, and the
// lifecycle rules a policy becomes. The live R2 check of the same S3 calls is
// described in apps/worker/storage/tiering.ts.
import { env } from "cloudflare:test";
import { and, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_STORAGE_POLICY } from "#shared/schemas/storage.ts";
import { getDb } from "../db/client.ts";
import { storageJobs } from "../db/schema/storage.ts";
import { events, videoFiles } from "../db/schema.ts";
import { digestStream, hashNextSegment, type SegmentedHashState } from "../storage/checksum.ts";
import { handleStorageBatch, runStorageHourly, runStorageJob } from "../storage/jobs.ts";
import { Sha256 } from "../storage/sha256.ts";
import {
	buildLifecycleRules,
	copyPartSize,
	DEFAULT_ABORT_RULE,
	type S3Fetch,
	syncStorageClasses,
	wranglerCommands,
} from "../storage/tiering.ts";
import { resetTables, seedFolder, seedVideo, setup } from "./api-helpers.ts";
import { makeEnv } from "./media-fixtures.ts";

type S3Call = { method: string; url: URL; headers: Headers; body: string };

/** Records S3 calls and answers like R2. `failWith` makes the next matching call fail. */
class FakeS3 {
	calls: S3Call[] = [];
	failWith: { match: (c: S3Call) => boolean; status: number; body: string } | null = null;
	nextUpload = 0;

	fetch: S3Fetch = async (url, init) => {
		const call: S3Call = {
			method: init.method ?? "GET",
			url: new URL(url),
			headers: new Headers(init.headers),
			body: typeof init.body === "string" ? init.body : "",
		};
		this.calls.push(call);
		if (this.failWith?.match(call)) {
			const { status, body } = this.failWith;
			this.failWith = null;
			return new Response(body, { status });
		}
		const q = call.url.searchParams;
		if (call.method === "POST" && q.has("uploads")) {
			return xml(
				`<InitiateMultipartUploadResult><UploadId>up-${++this.nextUpload}</UploadId></InitiateMultipartUploadResult>`,
			);
		}
		if (call.method === "PUT" && q.has("partNumber")) {
			return xml(`<CopyPartResult><ETag>"etag-${q.get("partNumber")}"</ETag></CopyPartResult>`);
		}
		if (call.method === "PUT") return xml(`<CopyObjectResult><ETag>"copied"</ETag></CopyObjectResult>`);
		if (call.method === "POST" && q.has("uploadId")) return xml("<CompleteMultipartUploadResult/>");
		if (call.method === "DELETE") return new Response(null, { status: 204 });
		return new Response("unexpected", { status: 500 });
	};
}

const xml = (body: string) =>
	new Response(`<?xml version="1.0" encoding="UTF-8"?>${body}`, {
		headers: { "content-type": "application/xml" },
	});

class FakeQueue {
	sent: { body: unknown; options?: QueueSendOptions }[] = [];
	async send(body: unknown, options?: QueueSendOptions) {
		this.sent.push({ body, options });
	}
}

function message(body: unknown) {
	return {
		body,
		ack: vi.fn(),
		retry: vi.fn(),
		id: "m",
		timestamp: new Date(),
		attempts: 1,
	} as unknown as Message<unknown> & {
		ack: ReturnType<typeof vi.fn>;
		retry: ReturnType<typeof vi.fn>;
	};
}

const db = () => getDb(env);
let queue: FakeQueue;
let testEnv: Env;

beforeEach(async () => {
	await resetTables();
	await db().delete(storageJobs);
	queue = new FakeQueue();
	testEnv = makeEnv({ WEBHOOK_QUEUE: queue as unknown as Queue });
});

async function seedFile(bytes: Uint8Array, fileOverrides: Partial<typeof videoFiles.$inferInsert> = {}) {
	const { team } = await setup();
	const folderId = await seedFolder(team.id, "Shoot");
	const videoId = await seedVideo(folderId, { kind: "raw" });
	const key = `raw/${videoId}/source/C0013.MP4`;
	await env.BUCKET.put(key, bytes, {
		httpMetadata: { contentType: "video/mp4", contentDisposition: 'attachment; filename="C0013.MP4"' },
		customMetadata: { origin: "card-a" },
	});
	await db()
		.update(videoFiles)
		.set({ status: "ready", key, sizeBytes: bytes.byteLength, filename: "C0013.MP4", ...fileOverrides })
		.where(and(eq(videoFiles.videoId, videoId), eq(videoFiles.role, "source")));
	return { videoId, key, teamId: team.id };
}

async function seedJob(
	videoId: string,
	key: string,
	values: Partial<typeof storageJobs.$inferInsert> & Pick<typeof storageJobs.$inferInsert, "kind">,
) {
	const now = Date.now();
	const id = `sj_${crypto.randomUUID()}`;
	await db()
		.insert(storageJobs)
		.values({
			id,
			videoId,
			role: "source",
			status: "queued",
			key,
			createdAt: now,
			updatedAt: now,
			...values,
		});
	return id;
}

const job = async (id: string) => await db().select().from(storageJobs).where(eq(storageJobs.id, id)).get();
const file = async (videoId: string) =>
	await db()
		.select()
		.from(videoFiles)
		.where(and(eq(videoFiles.videoId, videoId), eq(videoFiles.role, "source")))
		.get();
const eventTypes = async () => (await db().select().from(events)).map((e) => e.type);

const bytes = (n: number) => {
	const out = new Uint8Array(n);
	for (let i = 0; i < n; i++) out[i] = (i * 31 + 7) % 251;
	return out;
};

async function sha256Hex(data: Uint8Array): Promise<string> {
	const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", data));
	return [...digest].map((b) => b.toString(16).padStart(2, "0")).join("");
}

describe("storage class jobs", () => {
	it("moves a small object with one CopyObject onto itself", async () => {
		const { videoId, key } = await seedFile(bytes(10));
		const id = await seedJob(videoId, key, {
			kind: "storage_class",
			targetClass: "InfrequentAccess",
			bytesTotal: 10,
		});
		const s3 = new FakeS3();
		expect(await runStorageJob(testEnv, db(), id, Date.now() + 60_000, { fetchS3: s3.fetch })).toBe("done");

		expect(s3.calls).toHaveLength(1);
		const [copy] = s3.calls;
		expect(copy?.method).toBe("PUT");
		expect(copy?.url.pathname).toBe(`/kinema-test/${key}`);
		expect(copy?.headers.get("x-amz-copy-source")).toBe(`/kinema-test/${key}`);
		expect(copy?.headers.get("x-amz-storage-class")).toBe("STANDARD_IA");
		expect(copy?.headers.get("x-amz-metadata-directive")).toBe("COPY");
		expect(await job(id)).toMatchObject({ status: "succeeded", bytesDone: 10 });
		expect((await file(videoId))?.storageClass).toBe("InfrequentAccess");
		const [event] = await db().select().from(events);
		expect(event).toMatchObject({ type: "file.storage_class.changed", videoId });
		expect(event?.data).toMatchObject({
			role: "source",
			previous: { storageClass: "Standard" },
			file: { storageClass: "InfrequentAccess" },
		});
	});

	it("copies a large object in parts, resuming from its checkpoint", async () => {
		const { videoId, key } = await seedFile(bytes(25));
		const id = await seedJob(videoId, key, {
			kind: "storage_class",
			targetClass: "InfrequentAccess",
			bytesTotal: 25,
		});
		const s3 = new FakeS3();
		let clock = 1_000;
		const deps = { fetchS3: s3.fetch, singleCopyMaxBytes: 10, partSize: 10, now: () => clock };
		// Every S3 call advances the clock past the deadline after one part.
		const slow: S3Fetch = async (url, init) => {
			clock += 10;
			return await s3.fetch(url, init);
		};

		expect(await runStorageJob(testEnv, db(), id, 1_015, { ...deps, fetchS3: slow })).toBe("continue");
		const first = await job(id);
		expect(first).toMatchObject({ status: "running", bytesDone: 10 });
		expect(first?.state).toMatchObject({ uploadId: "up-1", partSize: 10, parts: { 1: '"etag-1"' } });
		const create = s3.calls[0];
		// CreateMultipartUpload restates the class, headers and metadata (it doesn't copy them).
		expect(create?.headers.get("x-amz-storage-class")).toBe("STANDARD_IA");
		expect(create?.headers.get("content-type")).toBe("video/mp4");
		expect(create?.headers.get("content-disposition")).toBe('attachment; filename="C0013.MP4"');
		expect(create?.headers.get("x-amz-meta-origin")).toBe("card-a");

		expect(await runStorageJob(testEnv, db(), id, clock + 60_000, deps)).toBe("done");
		const ranges = s3.calls
			.filter((c) => c.url.searchParams.has("partNumber"))
			.map((c) => [c.url.searchParams.get("partNumber"), c.headers.get("x-amz-copy-source-range")]);
		expect(ranges).toEqual([
			["1", "bytes=0-9"],
			["2", "bytes=10-19"],
			["3", "bytes=20-24"],
		]);
		expect(s3.calls.filter((c) => c.method === "POST" && c.url.searchParams.has("uploads"))).toHaveLength(1);
		const complete = s3.calls.at(-1);
		expect(complete?.body).toContain(
			'<Part><PartNumber>1</PartNumber><ETag>"etag-1"</ETag></Part><Part><PartNumber>2</PartNumber>',
		);
		expect(await job(id)).toMatchObject({ status: "succeeded", state: null });
		expect((await file(videoId))?.storageClass).toBe("InfrequentAccess");
	});

	it("retries R2 errors through the queue, then fails and aborts the upload", async () => {
		const { videoId, key } = await seedFile(bytes(25));
		const id = await seedJob(videoId, key, {
			kind: "storage_class",
			targetClass: "InfrequentAccess",
			bytesTotal: 25,
		});
		const s3 = new FakeS3();
		const deps = { fetchS3: s3.fetch, singleCopyMaxBytes: 10, partSize: 10, maxAttempts: 2 };
		// A 200 carrying an <Error> body is a failure (UploadPartCopy can do that).
		s3.failWith = {
			match: (c) => c.url.searchParams.get("partNumber") === "2",
			status: 200,
			body: "<Error><Code>InternalError</Code><Message>try again</Message></Error>",
		};
		const m1 = message({ kind: "storage", jobId: id });
		await handleStorageBatch([m1], testEnv, deps);
		expect(m1.retry).toHaveBeenCalledWith({ delaySeconds: 30 });
		expect(await job(id)).toMatchObject({ status: "queued", attempts: 1, error: "try again" });

		s3.failWith = { match: (c) => c.url.searchParams.get("partNumber") === "2", status: 503, body: "" };
		const m2 = message({ kind: "storage", jobId: id });
		await handleStorageBatch([m2], testEnv, deps);
		expect(m2.ack).toHaveBeenCalled();
		expect(await job(id)).toMatchObject({ status: "failed", attempts: 2, state: null });
		// Part 1 was kept from the first attempt; the upload was aborted on failure.
		expect(s3.calls.filter((c) => c.url.searchParams.get("partNumber") === "1")).toHaveLength(1);
		expect(s3.calls.at(-1)).toMatchObject({ method: "DELETE" });
		expect(s3.calls.at(-1)?.url.searchParams.get("uploadId")).toBe("up-1");
		expect((await file(videoId))?.storageClass).toBe("Standard");
		expect(await eventTypes()).toEqual([]);
	});

	it("fails without touching storage when the file was replaced", async () => {
		const { videoId, key } = await seedFile(bytes(10));
		const id = await seedJob(videoId, `${key}.old`, {
			kind: "storage_class",
			targetClass: "InfrequentAccess",
		});
		const s3 = new FakeS3();
		expect(await runStorageJob(testEnv, db(), id, Date.now() + 60_000, { fetchS3: s3.fetch })).toBe("done");
		expect(s3.calls).toEqual([]);
		expect(await job(id)).toMatchObject({ status: "failed" });
	});

	it("re-queues itself when the batch runs out of time", async () => {
		const { videoId, key } = await seedFile(bytes(25));
		const id = await seedJob(videoId, key, {
			kind: "storage_class",
			targetClass: "InfrequentAccess",
			bytesTotal: 25,
		});
		let clock = 0;
		const s3 = new FakeS3();
		const slow: S3Fetch = async (u, i) => {
			clock += 100;
			return await s3.fetch(u, i);
		};
		const m = message({ kind: "storage", jobId: id });
		await handleStorageBatch([m], testEnv, {
			fetchS3: slow,
			singleCopyMaxBytes: 10,
			partSize: 10,
			now: () => clock,
			budgetMs: 150,
		});
		expect(m.ack).toHaveBeenCalled();
		expect(queue.sent).toEqual([{ body: { kind: "storage", jobId: id }, options: undefined }]);
	});
});

describe("checksums", () => {
	it("the resumable SHA-256 matches the standard vectors and survives save/restore", async () => {
		const hex = (s: string) => {
			const h = new Sha256();
			h.update(new TextEncoder().encode(s));
			return h.digestHex();
		};
		expect(hex("")).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
		expect(hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
		expect(hex("abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq")).toBe(
			"248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1",
		);
		const data = bytes(200_003);
		const whole = new Sha256();
		whole.update(data);
		let h = new Sha256();
		for (let offset = 0; offset < data.length; offset += 7_777) {
			h.update(data.subarray(offset, Math.min(data.length, offset + 7_777)));
			h = new Sha256(JSON.parse(JSON.stringify(h.save())));
		}
		const resumed = h.digestHex();
		expect(resumed).toBe(whole.digestHex());
		expect(resumed).toBe(await sha256Hex(data));
	});

	it("DigestStream and the segmented hash agree with crypto.subtle", async () => {
		const data = bytes(1_000_000);
		const expected = await sha256Hex(data);
		const progress: number[] = [];
		const streamed = await digestStream(
			new Blob([data]).stream(),
			async (n) => {
				progress.push(n);
			},
			300_000,
		);
		expect(streamed).toEqual({ sha256: expected, bytes: 1_000_000 });
		expect(progress.length).toBeGreaterThanOrEqual(3);

		await env.BUCKET.put("test/hash.bin", data);
		let state: SegmentedHashState = { offset: 0, sha: null };
		let digest: string | null = null;
		let steps = 0;
		while (digest === null) {
			const step = await hashNextSegment(env.BUCKET, "test/hash.bin", data.length, state, 262_144);
			state = JSON.parse(JSON.stringify(step.state));
			digest = step.sha256;
			steps++;
		}
		expect(steps).toBe(4);
		expect(digest).toBe(expected);
	});

	it("verify records match, mismatch (with an event) and a first hash", async () => {
		const data = bytes(4_096);
		const actual = await sha256Hex(data);
		const { videoId, key } = await seedFile(data, { sha256: actual.toUpperCase() });
		const run = async () => {
			const id = await seedJob(videoId, key, { kind: "verify", bytesTotal: data.length });
			expect(await runStorageJob(testEnv, db(), id, Date.now() + 60_000)).toBe("done");
			return await job(id);
		};

		expect(await run()).toMatchObject({ status: "succeeded", result: { sha256: actual, match: true } });
		expect(await file(videoId)).toMatchObject({ sha256VerifyResult: "match", sha256Actual: actual });
		expect(await eventTypes()).toEqual([]);

		await db()
			.update(videoFiles)
			.set({ sha256: "0".repeat(64) })
			.where(eq(videoFiles.videoId, videoId));
		expect(await run()).toMatchObject({ result: { expected: "0".repeat(64), match: false } });
		expect(await file(videoId)).toMatchObject({ sha256VerifyResult: "mismatch", sha256: "0".repeat(64) });
		const [mismatch] = await db().select().from(events);
		expect(mismatch).toMatchObject({ type: "file.checksum.mismatch", videoId });
		expect(mismatch?.data).toMatchObject({ expected: "0".repeat(64), actual });

		await db().update(videoFiles).set({ sha256: null }).where(eq(videoFiles.videoId, videoId));
		expect(await run()).toMatchObject({ result: { expected: null, match: null } });
		expect(await file(videoId)).toMatchObject({ sha256VerifyResult: "recorded", sha256: actual });
	});

	it("verify hashes large objects a segment per message", async () => {
		const data = bytes(50_000);
		const { videoId, key } = await seedFile(data, { sha256: await sha256Hex(data) });
		const id = await seedJob(videoId, key, { kind: "verify", bytesTotal: data.length });
		const deps = { singlePassMaxBytes: 10_000, segmentBytes: 16_384, segmentsPerRun: 1 };
		const outcomes: string[] = [];
		for (let i = 0; i < 4; i++)
			outcomes.push(await runStorageJob(testEnv, db(), id, Date.now() + 60_000, deps));
		expect(outcomes).toEqual(["continue", "continue", "continue", "done"]);
		expect(await job(id)).toMatchObject({ status: "succeeded", bytesDone: 50_000, result: { match: true } });
	});
});

describe("lifecycle", () => {
	it("turns the default policy into R2 rules, keeping rules Kinema didn't make", () => {
		const other = { id: "logs-expire", enabled: true, conditions: { prefix: "logs/" } };
		const rules = buildLifecycleRules(DEFAULT_STORAGE_POLICY, [
			DEFAULT_ABORT_RULE,
			other,
			{
				id: "kinema-old",
				enabled: true,
				conditions: { prefix: "raw/" },
			},
		]);
		expect(rules).toEqual([
			DEFAULT_ABORT_RULE,
			other,
			{
				id: "kinema-raw-to-ia",
				enabled: true,
				conditions: { prefix: "raw/" },
				storageClassTransitions: [
					{ condition: { type: "Age", maxAge: 30 * 86_400 }, storageClass: "InfrequentAccess" },
				],
			},
			{
				id: "kinema-cuts-to-ia",
				enabled: true,
				conditions: { prefix: "cuts/" },
				storageClassTransitions: [
					{ condition: { type: "Age", maxAge: 90 * 86_400 }, storageClass: "InfrequentAccess" },
				],
			},
		]);
		expect(
			wranglerCommands(DEFAULT_STORAGE_POLICY, "kinema", [
				{ id: "kinema-old", enabled: true, conditions: {} },
			]),
		).toEqual([
			"wrangler r2 bucket lifecycle remove kinema --name kinema-old",
			"wrangler r2 bucket lifecycle add kinema kinema-raw-to-ia raw/ --ia-transition-days 30 --force",
			"wrangler r2 bucket lifecycle add kinema kinema-cuts-to-ia cuts/ --ia-transition-days 90 --force",
		]);
	});

	it("sizes multipart copies to stay under 10,000 parts", () => {
		const MiB = 1024 ** 2;
		expect(copyPartSize(90e9)).toBe(512 * MiB);
		expect(copyPartSize(10_000 * 512 * MiB + 1)).toBe(1024 * MiB);
	});

	it("the hourly sync records classes lifecycle rules changed, with an event", async () => {
		const { videoId } = await seedFile(bytes(10));
		// Local R2 doesn't keep storage classes, so head() reports what a lifecycle rule did.
		const bucket = {
			head: async (k: string) => {
				const head = await env.BUCKET.head(k);
				return head ? { size: head.size, storageClass: "InfrequentAccess" } : null;
			},
		} as unknown as R2Bucket;
		testEnv = { ...testEnv, BUCKET: bucket };
		await runStorageHourly(testEnv, db());
		expect((await file(videoId))?.storageClass).toBe("InfrequentAccess");
		const [event] = await db().select().from(events);
		expect(event).toMatchObject({ type: "file.storage_class.changed" });
		expect(event?.data).toMatchObject({ via: "lifecycle", previous: { storageClass: "Standard" } });
		// Checked recently: not looked at again within the day.
		expect(await syncStorageClasses(testEnv, db())).toEqual([]);
	});
});
