import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { expect, it } from "vitest";
import type { HostEnv } from "../app.ts";
import type { HostConfig } from "../config.ts";
import type { HostRepository } from "../db/repository.ts";
import type { JobContext } from "../jobs/runner.ts";
import type { MediaService } from "../media/service.ts";
import { createConnectorRuntime } from "./connector-runtime.ts";
import type { CredentialStore } from "./credentials.ts";

it("composes without claiming live access, mounts owner routes once, and closes without deleting credentials", async () => {
	const dataDir = await mkdtemp(join(tmpdir(), "connector-runtime-"));
	let credentialReads = 0;
	let removed = 0;
	const credentials: CredentialStore = {
		async read() {
			credentialReads++;
			return null;
		},
		async write() {},
		async remove() {
			removed++;
		},
	};
	const repository = {
		pool: {
			async query(sql: string) {
				if (sql.includes("FROM host_owner")) return { rows: [{ user_id: "owner" }], rowCount: 1 };
				if (sql.includes("FROM host_model_connection"))
					return { rows: [{ state: "disconnected", background_authorized: false }], rowCount: 1 };
				throw new Error(`Unexpected startup query: ${sql}`);
			},
		},
	} as unknown as HostRepository;
	const importRoots = ["/owner-approved-root"];
	const media = {
		options: { root: join(dataDir, "media"), importRoots },
	} as unknown as MediaService<JobContext>;
	try {
		const runtime = await createConnectorRuntime({
			config: { dataDir } as HostConfig,
			repository,
			media,
			credentials,
		});
		expect(credentialReads).toBe(1);
		expect(media.options.importRoots).toEqual(importRoots);
		const app = new Hono<HostEnv>();
		app.use("*", async (c, next) => {
			c.set("session", { userId: "owner" } as HostEnv["Variables"]["session"]);
			await next();
		});
		runtime.register(app);
		const response = await app.request("/api/editor/model");
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({ status: "disconnected", model: null, verifiedAt: null });
		expect(() => runtime.register(app)).toThrow("already registered");
		await runtime.close();
		await runtime.close();
		expect(removed).toBe(0);
	} finally {
		await rm(dataDir, { recursive: true, force: true });
	}
});
