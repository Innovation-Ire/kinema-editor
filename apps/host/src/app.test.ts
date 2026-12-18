import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { createHostApp } from "./app.ts";
import type { HostConfig } from "./config.ts";
import { migrate } from "./db/migrate.ts";
import { createPool } from "./db/pool.ts";
import { HostRepository } from "./db/repository.ts";
import { SessionService } from "./security/sessions.ts";

const database = process.env.HOST_TEST_DATABASE_URL;
test("HTTP sessions, discussion isolation, idempotency and per-device live revocation", {
	skip: !database,
}, async () => {
	const admin = createPool(database!);
	const schema = `routes_${randomUUID().replaceAll("-", "")}`;
	await admin.query(`CREATE SCHEMA ${schema}`);
	const url = new URL(database!);
	url.searchParams.set("options", `-c search_path=${schema}`);
	const pool = createPool(url.toString());
	const origin = "http://127.0.0.1:5297";
	const config: HostConfig = {
		hostId: randomUUID(),
		dataDir: "/tmp/unused",
		databaseUrl: url.toString(),
		origin,
		bind: "127.0.0.1",
		port: 5297,
		setupToken: "s".repeat(32),
		assetsDir: "/tmp/unused",
		mediaRoots: [],
		ffmpeg: "ffmpeg",
		ffprobe: "ffprobe",
	};
	let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
	try {
		await migrate(pool);
		const repository = new HostRepository(pool);
		const sessions = new SessionService(pool, {
			origin,
			setupToken: config.setupToken,
			allowLoopbackHttp: true,
		});
		const app = createHostApp({ config, repository, sessions });
		const call = (path: string, method = "GET", body?: unknown, cookie?: string, csrf?: string) =>
			app.request(`${origin}/api/editor${path}`, {
				method,
				headers: {
					origin,
					...(cookie ? { cookie } : {}),
					...(csrf ? { "x-csrf-token": csrf } : {}),
					...(body ? { "content-type": "application/json" } : {}),
				},
				...(body ? { body: JSON.stringify(body) } : {}),
			});
		const setup = await call("/setup", "POST", {
			email: "owner@example.test",
			password: "synthetic test password",
			name: "Test owner",
			deviceName: "Device A",
			setupToken: config.setupToken,
		});
		assert.equal(setup.status, 201);
		const cookieA = setup.headers.get("set-cookie")!.split(";")[0]!;
		const login = await call("/sign-in", "POST", {
			email: "owner@example.test",
			password: "synthetic test password",
			deviceName: "Device B",
		});
		assert.equal(login.status, 200);
		const cookieB = login.headers.get("set-cookie")!.split(";")[0]!;
		const sessionA = (await (await call("/session", "GET", undefined, cookieA)).json()) as {
			csrfToken: string;
			devices: { id: string; current: boolean }[];
		};
		const sessionB = (await (await call("/session", "GET", undefined, cookieB)).json()) as {
			csrfToken: string;
		};
		assert.equal((await call("/projects", "POST", { name: "Denied" }, cookieA)).status, 403);
		const projectResponse = await call(
			"/projects",
			"POST",
			{ name: "Synthetic project" },
			cookieA,
			sessionA.csrfToken,
		);
		assert.equal(projectResponse.status, 201);
		const project = (await projectResponse.json()) as { id: string };
		const sequenceResponse = await call(
			`/projects/${project.id}/sequences`,
			"POST",
			{ name: "Test cut" },
			cookieA,
			sessionA.csrfToken,
		);
		assert.equal(sequenceResponse.status, 201);
		const sequence = (await sequenceResponse.json()) as { id: string };
		const discussion = {
			action: "discussion",
			text: "An ordinary note",
			expectedRevisionId: null,
			idempotencyKey: "same-note",
		};
		const first = await call(
			`/sequences/${sequence.id}/requests`,
			"POST",
			discussion,
			cookieA,
			sessionA.csrfToken,
		);
		assert.equal(first.status, 201);
		const retry = await call(
			`/sequences/${sequence.id}/requests`,
			"POST",
			discussion,
			cookieA,
			sessionA.csrfToken,
		);
		assert.deepEqual(await retry.json(), await first.json());
		assert.equal((await pool.query("SELECT count(*) AS count FROM host_jobs")).rows[0]?.count, "0");
		assert.equal((await pool.query("SELECT count(*) AS count FROM host_requests")).rows[0]?.count, "0");
		const live = await call(`/projects/${project.id}/events`, "GET", undefined, cookieA);
		assert.equal(live.status, 200);
		reader = live.body!.getReader();
		assert.equal((await reader.read()).done, false);
		const deviceA = sessionA.devices.find((d) => d.current)!;
		assert.equal(
			(await call(`/devices/${deviceA.id}/revoke`, "POST", {}, cookieB, sessionB.csrfToken)).status,
			200,
		);
		assert.equal((await call("/projects", "GET", undefined, cookieA)).status, 401);
		assert.equal((await call("/projects", "GET", undefined, cookieB)).status, 200);
		const closed = (async () => {
			while (!(await reader!.read()).done) {}
			return true;
		})();
		let timeout: ReturnType<typeof setTimeout> | undefined;
		try {
			assert.equal(
				await Promise.race([
					closed,
					new Promise<boolean>((resolve) => {
						timeout = setTimeout(() => resolve(false), 3000);
					}),
				]),
				true,
			);
		} finally {
			clearTimeout(timeout);
		}
	} finally {
		await reader?.cancel();
		await pool.end();
		await admin.query(`DROP SCHEMA ${schema} CASCADE`);
		await admin.end();
	}
});
