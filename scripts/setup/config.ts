// The pure half of self-host setup (scripts/setup.ts): the deployment's
// resource names and the wrangler.deploy.jsonc settings, both derived from
// wrangler.jsonc's bindings. No I/O and no prompts, so it's tested on its own
// (config.test.ts); setup.ts reads the configs, writes the file and talks to
// Cloudflare and Mux.
import type { Unstable_RawConfig } from "wrangler";

/** The resource names in wrangler.jsonc start with this; a deployment's names start with its own name. */
export const BASE_NAME = "kinema";

export type QcMode = "off" | "image" | "dockerfile";

/** What setup stops with: the message is shown without a stack. */
export class SetupError extends Error {}
export const fail = (message: string): never => {
	throw new SetupError(message);
};

export type Plan = {
	name: string;
	databaseName: string;
	bucket: string;
	queues: string[];
	indexes: string[];
	workersDevUrl: string;
	domain: string | null;
	appOrigin: string;
	qc: QcMode;
	qcImage: string | null;
	teamName: string | null;
	teamSlug: string | null;
};

export const NAME_PATTERN = /^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$/;

function renamed(resource: string, name: string): string {
	if (resource === BASE_NAME) return name;
	if (resource.startsWith(`${BASE_NAME}-`)) return `${name}${resource.slice(BASE_NAME.length)}`;
	return resource;
}

/** The deployment's names, derived from wrangler.jsonc's bindings so nothing is listed twice. */
export function resourceNames(base: Unstable_RawConfig, name: string) {
	const db = base.d1_databases?.find((d) => d.binding === "DB");
	const bucket = base.r2_buckets?.find((b) => b.binding === "BUCKET");
	if (!db?.database_name || !bucket?.bucket_name) fail("wrangler.jsonc has no DB or BUCKET binding.");
	const queues = new Set<string>();
	for (const p of base.queues?.producers ?? []) queues.add(renamed(p.queue ?? "", name));
	for (const c of base.queues?.consumers ?? []) {
		queues.add(renamed(c.queue, name));
		if (c.dead_letter_queue) queues.add(renamed(c.dead_letter_queue, name));
	}
	const indexes = (base.vectorize ?? []).flatMap((v) => (v.index_name ? [renamed(v.index_name, name)] : []));
	return {
		databaseName: renamed(db?.database_name ?? "", name),
		bucket: renamed(bucket?.bucket_name ?? "", name),
		queues: [...queues],
		indexes,
	};
}

/** The deployment's wrangler.deploy.jsonc settings: `existing` with the keys setup manages rewritten from `base` and the plan. */
export function deployConfig(
	base: Unstable_RawConfig,
	existing: Unstable_RawConfig,
	plan: Plan,
	databaseId: string,
	accountId: string,
) {
	const { name } = plan;
	const config: Record<string, unknown> = { ...existing };
	delete config.$schema;
	config.name = name;
	config.account_id = accountId;
	if (plan.domain) config.routes = [{ pattern: plan.domain, custom_domain: true }];
	else delete config.routes;
	config.d1_databases = [
		{
			binding: "DB",
			database_name: plan.databaseName,
			database_id: databaseId,
			migrations_dir: "migrations",
		},
	];
	if (name !== BASE_NAME) {
		config.r2_buckets = (base.r2_buckets ?? []).map((b) => ({
			...b,
			bucket_name: renamed(b.bucket_name ?? "", name),
		}));
		config.queues = {
			producers: (base.queues?.producers ?? []).map((p) => ({ ...p, queue: renamed(p.queue ?? "", name) })),
			consumers: (base.queues?.consumers ?? []).map((c) => ({
				...c,
				queue: renamed(c.queue, name),
				...(c.dead_letter_queue ? { dead_letter_queue: renamed(c.dead_letter_queue, name) } : {}),
			})),
		};
		config.vectorize = (base.vectorize ?? []).map((v) => ({
			...v,
			index_name: renamed(v.index_name ?? "", name),
		}));
	} else {
		delete config.r2_buckets;
		delete config.queues;
		delete config.vectorize;
	}
	const containerClasses = new Set((base.containers ?? []).map((c) => c.class_name));
	if (plan.qc === "off") {
		// Without the binding the Worker skips automatic QC. Keep the class
		// exported and in migrations so a later setup can enable it.
		config.durable_objects = {
			...base.durable_objects,
			bindings: (base.durable_objects?.bindings ?? []).filter((b) => !containerClasses.has(b.class_name)),
		};
		config.containers = [];
	} else if (plan.qc === "image") {
		delete config.durable_objects;
		config.containers = (base.containers ?? []).map(({ image_build_context: _, ...c }) => ({
			...c,
			image: plan.qcImage,
		}));
	} else {
		delete config.durable_objects;
		delete config.containers;
	}
	const vars: Record<string, unknown> = { ...(existing.vars ?? {}) };
	vars.APP_ORIGIN = plan.appOrigin;
	vars.API_ORIGIN = plan.appOrigin;
	vars.AUTH_MODE = "builtin";
	if (plan.teamName) vars.DEFAULT_TEAM_NAME = plan.teamName;
	if (plan.teamSlug) vars.DEFAULT_TEAM_SLUG = plan.teamSlug;
	config.vars = vars;
	return config;
}
