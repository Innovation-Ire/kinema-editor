// Lifecycle policy routes: which video kinds move to Infrequent Access after
// how many days, saved per team and written to the bucket as R2 lifecycle
// rules (apps/worker/storage/tiering.ts). Registry: shared/operations/storage.ts.
//
// Key constraints: refused to constrained keys; admins only.
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import type { z } from "zod";
import {
	DEFAULT_STORAGE_POLICY,
	type LifecycleRule,
	type policyResultSchema,
	type StoragePolicy,
	storagePolicySchema,
} from "#shared/schemas/storage.ts";
import { currentTeam } from "../bootstrap.ts";
import type { Db } from "../db/client.ts";
import { storagePolicies } from "../db/schema/storage.ts";
import { type AppEnv, apiError } from "../http.ts";
import {
	buildLifecycleRules,
	DEFAULT_ABORT_RULE,
	getLifecycleRules,
	lifecycleApi,
	putLifecycleRules,
	wranglerCommands,
} from "../storage/tiering.ts";
import { parseBody, requireAdmin } from "./access.ts";
import { isDryRun, operationQuery, parseQuery } from "./conventions.ts";

export const storagePolicyRoutes = new Hono<AppEnv>();

async function loadPolicy(db: Db, teamId: string) {
	const row = await db.select().from(storagePolicies).where(eq(storagePolicies.teamId, teamId)).get();
	const parsed = row ? storagePolicySchema.safeParse(row.policy) : null;
	return { row, policy: parsed?.success ? parsed.data : { rules: [] } };
}

/** The bucket's lifecycle rules (the default abort rule when there is no token). A failed read is a 502 with `failure`. */
async function existingRules(env: Env, failure: string): Promise<{ rules: LifecycleRule[]; read: boolean }> {
	const api = lifecycleApi(env);
	if (!api) return { rules: [DEFAULT_ABORT_RULE], read: false };
	try {
		return { rules: await getLifecycleRules(api), read: true };
	} catch (error) {
		console.error("lifecycle read failed", error);
		apiError(502, "storage_error", failure);
	}
}

type PolicyResult = z.infer<typeof policyResultSchema>;

function policyResult(
	env: Env,
	policy: StoragePolicy,
	row: { updatedAt: number; appliedAt: number | null } | undefined,
	existing: LifecycleRule[],
	applied: boolean,
	note: string,
): PolicyResult {
	return {
		policy,
		updatedAt: row?.updatedAt ?? null,
		appliedAt: row?.appliedAt ?? null,
		lifecycle: {
			bucket: env.R2_BUCKET_NAME,
			rules: buildLifecycleRules(policy, existing),
			applied,
			note,
			commands: wranglerCommands(policy, env.R2_BUCKET_NAME, existing),
		},
		suggested: DEFAULT_STORAGE_POLICY,
	};
}

const NO_TOKEN_NOTE =
	"Not written to the bucket: this Worker has no R2_LIFECYCLE_API_TOKEN secret (a Cloudflare API token with Workers R2 Storage Write), so the bucket's current rules weren't read either (the default multipart-abort rule is assumed). Apply with the commands, or save lifecycle.rules as {\"rules\": [...]} and run wrangler r2 bucket lifecycle set <bucket> --file rules.json.";

// GET /storage/policy
storagePolicyRoutes.get("/storage/policy", async (c) => {
	requireAdmin(c.var.user);
	const team = await currentTeam(c.var.db);
	const { row, policy } = await loadPolicy(c.var.db, team.id);
	const existing = await existingRules(c.env, "Couldn't read the bucket's lifecycle rules.");
	const note = existing.read
		? row?.appliedAt
			? "The rules as they are in the bucket."
			: "The policy hasn't been applied yet; PUT /storage/policy writes it."
		: NO_TOKEN_NOTE;
	return c.json(policyResult(c.env, policy, row, existing.rules, false, note));
});

// PUT /storage/policy
storagePolicyRoutes.put("/storage/policy", async (c) => {
	const { db, user } = c.var;
	requireAdmin(user);
	const dryRun = isDryRun(c);
	parseQuery(c, operationQuery("storage.set_policy"));
	const policy = await parseBody(c, storagePolicySchema);
	const kinds = policy.rules.map((r) => r.kind);
	if (new Set(kinds).size !== kinds.length)
		apiError(400, "invalid_body", "rules: at most one rule per kind.");
	if (new Set(policy.rules.map((r) => r.id)).size !== policy.rules.length) {
		apiError(400, "invalid_body", "rules: ids must be unique.");
	}
	const team = await currentTeam(db);
	const existing = await existingRules(
		c.env,
		"Couldn't read the bucket's lifecycle rules, so nothing was changed.",
	);
	if (dryRun) {
		const { row } = await loadPolicy(db, team.id);
		return c.json(
			policyResult(
				c.env,
				policy,
				row,
				existing.rules,
				false,
				"Dry run: nothing was saved or written to the bucket.",
			),
		);
	}
	const now = Date.now();
	await db
		.insert(storagePolicies)
		.values({ teamId: team.id, policy, updatedAt: now, updatedByUserId: user.id, appliedAt: null })
		.onConflictDoUpdate({
			target: storagePolicies.teamId,
			set: { policy, updatedAt: now, updatedByUserId: user.id },
		})
		.run();
	const api = lifecycleApi(c.env);
	let applied = false;
	if (api) {
		try {
			await putLifecycleRules(api, buildLifecycleRules(policy, existing.rules));
			applied = true;
			await db
				.update(storagePolicies)
				.set({ appliedAt: now })
				.where(eq(storagePolicies.teamId, team.id))
				.run();
		} catch (error) {
			console.error("lifecycle write failed", error);
			apiError(502, "storage_error", "The policy was saved but the bucket's rules couldn't be written.", {
				hint: "Retry PUT /storage/policy, or apply the rules with wrangler (GET /storage/policy lists the commands).",
			});
		}
	}
	const { row } = await loadPolicy(db, team.id);
	return c.json(
		policyResult(
			c.env,
			policy,
			row,
			existing.rules,
			applied,
			applied ? "Saved and written to the bucket." : NO_TOKEN_NOTE,
		),
	);
});
