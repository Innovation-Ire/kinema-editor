import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { Hono } from "hono";
import type { MediaRouteEnv } from "../media/routes.ts";
import { type ArtifactRepository, createArtifactRoutes } from "./routes.ts";

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
async function fixture() {
	const root = await mkdtemp(join(tmpdir(), "artifact-http-"));
	const directory = join(root, "portable");
	await mkdir(join(directory, "media"), { recursive: true });
	const original = "full original including unused footage";
	const timeline = '{"OTIO_SCHEMA":"Timeline.1"}';
	await writeFile(join(directory, "timeline.otio"), timeline);
	await writeFile(join(directory, "media", "original.mov"), original);
	const manifest = {
		media: [{ path: "media/original.mov", checksum: hash(original), bytes: Buffer.byteLength(original) }],
	};
	await writeFile(join(directory, "manifest.json"), JSON.stringify(manifest));
	await writeFile(join(root, "cut.mp4"), "0123456789");
	const rows: Record<string, Record<string, unknown>> = {
		portable: {
			project_id: "project",
			profile: { format: "portable" },
			local_path: join(directory, "timeline.otio"),
			sha256: hash(timeline),
		},
		preview: {
			project_id: "project",
			profile: { format: "mp4" },
			local_path: join(root, "cut.mp4"),
			sha256: hash("0123456789"),
		},
	};
	const repository: ArtifactRepository = {
		pool: {
			async query<T extends Record<string, unknown>>(_sql: string, values?: unknown[]) {
				const row = rows[String(values?.[0])];
				return { rows: row ? [row as T] : [], rowCount: row ? 1 : 0 };
			},
		},
	};
	const calls: string[] = [];
	let revoked = false;
	const app = new Hono<MediaRouteEnv>();
	app.use("*", async (c, next) => {
		const userId = c.req.header("x-test-user");
		if (userId) c.set("session", { userId });
		await next();
	});
	app.route(
		"/api/editor",
		createArtifactRoutes({
			root,
			repository,
			assertProjectAccess: async (_db, user, project, action) => {
				calls.push(action);
				assert.equal(project, "project");
				if (revoked || user === "outsider" || (action === "download" && user !== "owner"))
					throw Object.assign(new Error("denied"), { status: 403 });
			},
		}),
	);
	return {
		app,
		root,
		directory,
		original,
		manifest,
		rows,
		calls,
		revoke: () => {
			revoked = true;
		},
		cleanup: () => rm(root, { recursive: true, force: true }),
	};
}
const owner = { "x-test-user": "owner" };
test("artifact HTTP authorizes preview ranges and portable download on every request", async () => {
	const f = await fixture();
	try {
		assert.equal((await f.app.request("/api/editor/artifacts/preview")).status, 401);
		assert.equal(
			(await f.app.request("/api/editor/artifacts/preview", { headers: { "x-test-user": "outsider" } }))
				.status,
			403,
		);
		const range = await f.app.request("/api/editor/artifacts/preview", {
			headers: { "x-test-user": "viewer", range: "bytes=2-5" },
		});
		assert.equal(range.status, 206);
		assert.equal(await range.text(), "2345");
		assert.equal(
			(await f.app.request("/api/editor/artifacts/portable", { headers: { "x-test-user": "viewer" } }))
				.status,
			403,
		);
		const head = await f.app.request("/api/editor/artifacts/portable", { method: "HEAD", headers: owner });
		assert.equal(head.status, 200);
		assert.equal(head.body, null);
		const individual = await f.app.request("/api/editor/artifacts/portable/files/media/original.mov", {
			headers: owner,
		});
		assert.equal(individual.status, 200);
		assert.equal(await individual.text(), f.original);
		f.revoke();
		assert.equal(
			(await f.app.request("/api/editor/artifacts/portable/files/media/original.mov", { headers: owner }))
				.status,
			403,
		);
	} finally {
		await f.cleanup();
	}
});
test("portable streamed tar is independently readable and includes full originals once", async () => {
	const f = await fixture();
	try {
		f.manifest.media.push({ ...f.manifest.media[0] } as (typeof f.manifest.media)[number]);
		await writeFile(join(f.directory, "manifest.json"), JSON.stringify(f.manifest));
		const response = await f.app.request("/api/editor/artifacts/portable", { headers: owner });
		assert.equal(response.status, 200);
		assert.equal(response.headers.get("content-type"), "application/x-tar");
		const archive = join(f.root, "download.tar");
		await writeFile(archive, Buffer.from(await response.arrayBuffer()));
		const result = await promisify(execFile)("python3", [
			"-c",
			"import tarfile,json,sys; t=tarfile.open(sys.argv[1]); print(json.dumps({'names':t.getnames(),'original':t.extractfile('media/original.mov').read().decode()}))",
			archive,
		]);
		const decoded = JSON.parse(result.stdout);
		assert.deepEqual(decoded.names, ["timeline.otio", "manifest.json", "media/original.mov"]);
		assert.equal(decoded.original, f.original);
		assert.ok(f.calls.filter((action) => action === "download").length >= 7);
	} finally {
		await f.cleanup();
	}
});
test("artifact downloads reject changed originals and symlink or manifest escapes", async () => {
	const f = await fixture();
	try {
		await writeFile(join(f.directory, "media", "original.mov"), "corrupt");
		assert.equal((await f.app.request("/api/editor/artifacts/portable", { headers: owner })).status, 500);
		await rm(join(f.directory, "media", "original.mov"));
		await symlink(join(f.root, "cut.mp4"), join(f.directory, "media", "original.mov"));
		assert.equal((await f.app.request("/api/editor/artifacts/portable", { headers: owner })).status, 500);
		await writeFile(
			join(f.directory, "manifest.json"),
			JSON.stringify({ media: [{ path: "media/../../cut.mp4", checksum: hash("0123456789"), bytes: 10 }] }),
		);
		const response = await f.app.request("/api/editor/artifacts/portable", { headers: owner });
		assert.equal(response.status, 500);
		assert.ok(!(await response.text()).includes(f.root));
	} finally {
		await f.cleanup();
	}
});
test("revocation during portable streaming stops later files", async () => {
	const f = await fixture();
	try {
		const response = await f.app.request("/api/editor/artifacts/portable", { headers: owner });
		assert.equal(response.status, 200);
		f.revoke();
		await assert.rejects(response.arrayBuffer(), /denied/);
	} finally {
		await f.cleanup();
	}
});
