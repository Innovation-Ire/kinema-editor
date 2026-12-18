import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import type { Client, Pool, Queryable, Row } from "../db/pool.ts";
import type { MediaService } from "../media/service.ts";
import { PostgresDownloadSink } from "./download.ts";
import type { DriveCatalogEntry } from "./drive.ts";

it("persists resumable offsets and verifies checksums before promoting through the media service", async () => {
	const directory = await mkdtemp(join(tmpdir(), "drive-sink-"));
	const bytes = Buffer.from("fixture media bytes");
	const sha256 = createHash("sha256").update(bytes).digest("hex");
	const entry: DriveCatalogEntry = {
		projectId: "p",
		connectionId: "c",
		fileId: "f",
		version: "1",
		name: "clip.mov",
		parentIds: ["root"],
		bytes: bytes.length,
		sha256,
	};
	let download: Row | undefined;
	let promoted = 0;
	let released = 0;
	const query: Queryable["query"] = async <T extends Row>(sql: string, values: unknown[] = []) => {
		let rows: Row[] = [];
		if (
			sql.startsWith("SELECT * FROM host_drive_downloads") ||
			sql.startsWith("SELECT media_id FROM host_drive_downloads")
		)
			rows = download ? [download] : [];
		if (sql.includes("AS bytes")) rows = [{ bytes: "0" }];
		if (sql.startsWith("INSERT INTO host_drive_downloads"))
			download = { temporary_path: values[5], received_bytes: 0 };
		if (sql.includes("SET received_bytes")) {
			if (download) download.received_bytes = values[3];
		}
		if (sql.startsWith("UPDATE host_drive_downloads SET media_id")) {
			if (download) download.media_id = values[3];
		}
		return { rows: rows as T[], rowCount: 1 };
	};
	const client: Client = {
		query,
		release() {
			released++;
		},
	};
	const pool: Pool = {
		query,
		async connect() {
			return client;
		},
		async end() {},
	};
	const media = {
		async importFile(_context: unknown, _project: string, path: string) {
			expect(await readFile(path)).toEqual(bytes);
			promoted++;
			return { id: "media", fingerprint: sha256 };
		},
		async resolve() {
			return { id: "media", fingerprint: sha256 };
		},
	} as unknown as MediaService<object>;
	const options = {
		pool,
		media,
		context: {},
		directory,
		contentType: "video/quicktime",
		maxCacheBytes: 1000,
		async authorize() {},
	};
	try {
		const first = new PostgresDownloadSink(options);
		expect(await first.begin(entry)).toMatchObject({ offset: 0 });
		await first.append(bytes.subarray(0, 5), 0);
		await first.release();
		expect(download?.received_bytes).toBe(5);
		const resumed = new PostgresDownloadSink(options);
		expect(await resumed.begin(entry)).toMatchObject({ offset: 5 });
		await resumed.append(bytes.subarray(5), 5);
		expect(await resumed.verifyAndPromote(entry, new AbortController().signal)).toEqual({
			mediaId: "media",
			sha256,
		});
		await resumed.release();
		expect(promoted).toBe(1);
		expect(released).toBe(2);
		expect(download?.media_id).toBe("media");
		await expect(stat(String(download?.temporary_path))).rejects.toThrow();
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});
