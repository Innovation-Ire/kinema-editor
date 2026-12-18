import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Hono } from "hono";
import type { MediaRecord } from "./contracts.ts";
import { createLegacyMedia } from "./legacy.ts";
import { ApprovedMediaRoots } from "./roots.ts";
import { createMediaRoutes, type MediaRouteEnv } from "./routes.ts";
import { MediaService } from "./service.ts";

test("approved root HTTP imports, bounded listing, verified relink and review callbacks", async () => {
	const root = await mkdtemp(join(tmpdir(), "root-routes-"));
	try {
		const imports = join(root, "private-imports");
		await mkdir(imports);
		const bytes = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from("ftypisom"), Buffer.alloc(100, 1)]);
		await writeFile(join(imports, "take.mp4"), bytes);
		await writeFile(join(root, "outside.mp4"), bytes);
		await symlink(join(root, "outside.mp4"), join(imports, "escape.mp4"));
		const records = new Map<string, MediaRecord>();
		const media = new MediaService<{ userId: string }>({
			root: join(root, "storage"),
			importRoots: [imports],
			authorize: async (context, project) => {
				if (context.userId === "revoked" || project !== "project")
					throw Object.assign(new Error("denied"), { status: 403 });
			},
			repository: {
				async get(project, id) {
					const value = records.get(id);
					return value?.projectId === project ? value : null;
				},
				async put(record) {
					const existing = [...records.values()].find((entry) => entry.fingerprint === record.fingerprint);
					if (existing) return existing;
					records.set(record.id, record);
					return record;
				},
				async relink(_project, id, path) {
					const existing = records.get(id);
					assert.ok(existing);
					records.set(id, { ...existing, path });
				},
				async createUpload() {},
				async withUpload() {
					throw new Error("unused");
				},
				async transcript() {
					return null;
				},
			},
			run: async () =>
				JSON.stringify({
					format: { duration: "2" },
					streams: [
						{
							index: 0,
							codec_type: "video",
							codec_name: "h264",
							width: 320,
							height: 180,
							avg_frame_rate: "24/1",
							r_frame_rate: "24/1",
						},
					],
				}),
		});
		await media.initialize();
		const roots = new ApprovedMediaRoots({
			media,
			roots: [imports],
			identityKey: "k".repeat(32),
			assertOwner: async (context) => {
				if (context.userId !== "owner") throw Object.assign(new Error("owner required"), { status: 403 });
			},
		});
		const app = new Hono<MediaRouteEnv>();
		app.use("*", async (c, next) => {
			c.set("session", { userId: c.req.header("x-user") ?? "viewer" });
			await next();
		});
		app.route("/api/editor", createMediaRoutes({ media, roots, list: async () => [...records.values()] }));
		const base = "/api/editor/projects/project";
		const headers = { "x-user": "owner", "content-type": "application/json" };
		assert.equal((await app.request(`${base}/roots`)).status, 403);
		const response = await app.request(`${base}/roots`, { headers });
		const raw = await response.text();
		assert.ok(!raw.includes(imports));
		const id = (JSON.parse(raw) as { roots: { id: string }[] }).roots[0]?.id;
		assert.ok(id);
		const listing = await app.request(`${base}/roots/${id}/entries`, { headers });
		const listed = await listing.text();
		assert.ok(listed.includes("take.mp4"));
		assert.ok(!listed.includes("escape.mp4"));
		const submit = (relativePath: string, suffix = "imports", user = "owner") =>
			app.request(`${base}/${suffix}`, {
				method: "POST",
				headers: { ...headers, "x-user": user },
				body: JSON.stringify({ rootId: id, relativePath, idempotencyKey: "retry" }),
			});
		assert.equal((await submit("../outside.mp4")).status, 400);
		assert.equal((await submit("escape.mp4")).status, 400);
		assert.equal((await submit("take.mp4", "imports", "viewer")).status, 403);
		const imported = await submit("take.mp4");
		assert.equal(imported.status, 201);
		const original = (await imported.json()) as { id: string };
		assert.equal(((await (await submit("take.mp4")).json()) as { id: string }).id, original.id);
		await writeFile(join(imports, "wrong.mp4"), Buffer.alloc(bytes.length));
		assert.equal((await submit("wrong.mp4", `media/${original.id}/relink`)).status, 409);
		assert.equal((await submit("take.mp4", `media/${original.id}/relink`)).status, 200);
		const legacy = createLegacyMedia({
			media,
			resolve: async () => ({ projectId: "project", mediaId: original.id }),
		});
		const download = await legacy.download(
			{ userId: "owner" },
			"video",
			"original",
			new Request("http://host", { headers: { range: "bytes=4-7" } }),
		);
		assert.equal(await download.text(), "ftyp");
		await assert.rejects(
			legacy.download({ userId: "owner" }, "video", "../../secret", new Request("http://host")),
		);
		await assert.rejects(legacy.playback({ userId: "revoked" }, "video", new Request("http://host")));
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
