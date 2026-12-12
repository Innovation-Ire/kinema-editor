// scripts/setup/config.ts: the deployment's names and wrangler.deploy.jsonc
// settings, from a wrangler.jsonc shaped like the repo's. Run: bun test scripts
import { describe, expect, test } from "bun:test";
import type { Unstable_RawConfig } from "wrangler";
import { deployConfig, NAME_PATTERN, type Plan, resourceNames, SetupError } from "./config.ts";

const BASE = {
	name: "kinema",
	d1_databases: [
		{ binding: "DB", database_name: "kinema", database_id: "local", migrations_dir: "migrations" },
	],
	r2_buckets: [{ binding: "BUCKET", bucket_name: "kinema" }],
	queues: {
		producers: [
			{ binding: "WEBHOOK_QUEUE", queue: "kinema-webhooks" },
			{ binding: "INDEX_QUEUE", queue: "kinema-index" },
		],
		consumers: [
			{ queue: "kinema-webhooks", max_retries: 30, dead_letter_queue: "kinema-webhooks-dlq" },
			{ queue: "kinema-index", max_retries: 10 },
		],
	},
	vectorize: [{ binding: "MEDIA_INDEX", index_name: "kinema-media", remote: true }],
	durable_objects: {
		bindings: [
			{ name: "VIDEO_ROOM", class_name: "VideoRoom" },
			{ name: "QC_CONTAINER", class_name: "QcContainer" },
		],
	},
	containers: [
		{
			class_name: "QcContainer",
			image: "./apps/qc-runner/Dockerfile",
			image_build_context: ".",
			instance_type: "standard-4",
		},
	],
} as unknown as Unstable_RawConfig;

function planFor(name: string, overrides: Partial<Plan> = {}): Plan {
	const url = `https://${name}.acct.workers.dev`;
	return {
		name,
		...resourceNames(BASE, name),
		workersDevUrl: url,
		domain: null,
		appOrigin: url,
		qc: "off",
		qcImage: null,
		teamName: null,
		teamSlug: null,
		...overrides,
	};
}

describe("NAME_PATTERN", () => {
	test("takes 3 to 40 lowercase letters, digits and inner dashes", () => {
		for (const ok of ["abc", "kinema", "acme-video-2", "a".repeat(40)])
			expect(NAME_PATTERN.test(ok)).toBe(true);
		for (const bad of ["ab", "a".repeat(41), "-acme", "acme-", "Acme", "ac_me"]) {
			expect(NAME_PATTERN.test(bad)).toBe(false);
		}
	});
});

describe("resourceNames", () => {
	test("renames every kinema-prefixed resource after the deployment", () => {
		expect(resourceNames(BASE, "acme")).toEqual({
			databaseName: "acme",
			bucket: "acme",
			queues: ["acme-webhooks", "acme-index", "acme-webhooks-dlq"],
			indexes: ["acme-media"],
		});
	});

	test("keeps the names as they are for a deployment called kinema", () => {
		expect(resourceNames(BASE, "kinema")).toEqual({
			databaseName: "kinema",
			bucket: "kinema",
			queues: ["kinema-webhooks", "kinema-index", "kinema-webhooks-dlq"],
			indexes: ["kinema-media"],
		});
	});

	test("stops when wrangler.jsonc has no DB or BUCKET binding", () => {
		const noBucket = { ...BASE, r2_buckets: [] } as Unstable_RawConfig;
		expect(() => resourceNames(noBucket, "acme")).toThrow(SetupError);
		expect(() => resourceNames(noBucket, "acme")).toThrow("wrangler.jsonc has no DB or BUCKET binding.");
	});
});

describe("deployConfig", () => {
	test("renames the bindings, sets the account, D1 and origins, and keeps unmanaged keys", () => {
		const existing = {
			$schema: "./node_modules/wrangler/config-schema.json",
			name: "acme",
			observability: { enabled: true },
			routes: [{ pattern: "old.example.com", custom_domain: true }],
			vars: { EXTRA: "kept", AUTH_MODE: "access" },
		} as unknown as Unstable_RawConfig;
		const plan = planFor("acme", { teamName: "Acme", teamSlug: "acme" });
		const config = deployConfig(BASE, existing, plan, "d1-uuid", "acct-1");
		expect(config.$schema).toBeUndefined();
		expect(config.observability).toEqual({ enabled: true });
		expect(config.name).toBe("acme");
		expect(config.account_id).toBe("acct-1");
		expect(config.routes).toBeUndefined();
		expect(config.d1_databases).toEqual([
			{ binding: "DB", database_name: "acme", database_id: "d1-uuid", migrations_dir: "migrations" },
		]);
		expect(config.r2_buckets).toEqual([{ binding: "BUCKET", bucket_name: "acme" }]);
		expect(config.queues).toEqual({
			producers: [
				{ binding: "WEBHOOK_QUEUE", queue: "acme-webhooks" },
				{ binding: "INDEX_QUEUE", queue: "acme-index" },
			],
			consumers: [
				{ queue: "acme-webhooks", max_retries: 30, dead_letter_queue: "acme-webhooks-dlq" },
				{ queue: "acme-index", max_retries: 10 },
			],
		});
		expect(config.vectorize).toEqual([{ binding: "MEDIA_INDEX", index_name: "acme-media", remote: true }]);
		expect(config.vars).toEqual({
			EXTRA: "kept",
			AUTH_MODE: "builtin",
			APP_ORIGIN: "https://acme.acct.workers.dev",
			API_ORIGIN: "https://acme.acct.workers.dev",
			DEFAULT_TEAM_NAME: "Acme",
			DEFAULT_TEAM_SLUG: "acme",
		});
	});

	test("a custom domain becomes the route", () => {
		const plan = planFor("acme", { domain: "video.example.com", appOrigin: "https://video.example.com" });
		const config = deployConfig(BASE, {} as Unstable_RawConfig, plan, "d1-uuid", "acct-1");
		expect(config.routes).toEqual([{ pattern: "video.example.com", custom_domain: true }]);
		expect((config.vars as Record<string, unknown>).APP_ORIGIN).toBe("https://video.example.com");
	});

	test("a deployment called kinema inherits wrangler.jsonc's names", () => {
		const existing = { r2_buckets: [], queues: {}, vectorize: [] } as unknown as Unstable_RawConfig;
		const config = deployConfig(BASE, existing, planFor("kinema"), "d1-uuid", "acct-1");
		expect("r2_buckets" in config).toBe(false);
		expect("queues" in config).toBe(false);
		expect("vectorize" in config).toBe(false);
	});

	test("qc off drops the container and its Durable Object binding", () => {
		const config = deployConfig(BASE, {} as Unstable_RawConfig, planFor("acme"), "d1-uuid", "acct-1");
		expect(config.containers).toEqual([]);
		expect(config.durable_objects).toEqual({ bindings: [{ name: "VIDEO_ROOM", class_name: "VideoRoom" }] });
	});

	test("qc image points the container at the image and builds nothing", () => {
		const plan = planFor("acme", { qc: "image", qcImage: "docker.io/acme/qc:1" });
		const config = deployConfig(BASE, {} as Unstable_RawConfig, plan, "d1-uuid", "acct-1");
		expect(config.containers).toEqual([
			{ class_name: "QcContainer", image: "docker.io/acme/qc:1", instance_type: "standard-4" },
		]);
		expect("durable_objects" in config).toBe(false);
	});

	test("qc dockerfile inherits wrangler.jsonc's containers and Durable Objects", () => {
		const existing = { containers: [], durable_objects: { bindings: [] } } as unknown as Unstable_RawConfig;
		const config = deployConfig(BASE, existing, planFor("acme", { qc: "dockerfile" }), "d1-uuid", "acct-1");
		expect("containers" in config).toBe(false);
		expect("durable_objects" in config).toBe(false);
	});
});
