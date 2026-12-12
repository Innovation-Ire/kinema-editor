// Registry entries: who is calling, the team, its members and invite links.
import { z } from "zod";
import { whoAmISchema } from "../api.ts";
import { createdInviteSchema, createInviteBody, inviteSchema } from "../auth.ts";
import {
	listOf,
	memberRemovalSchema,
	ROLES,
	teamSchema,
	updateMemberBody,
	updateTeamBody,
	userSchema,
} from "../contract.ts";
import { lazySchema } from "../lazy.ts";
import type { Operation } from "../operations.ts";
import { dryRunQuery, enumListParam, pageQuery } from "../query.ts";
import { EX_ADMIN, EX_KEY, EX_TEAM, EX_USER, exError, T0 } from "./examples.ts";

const teamResponse = lazySchema(() => z.object({ team: teamSchema }));
const memberResponse = lazySchema(() => z.object({ member: userSchema }));
const memberParams = lazySchema(() =>
	z.object({
		userId: z.string().describe("The member's user id (from GET /team/members)."),
	}),
);

const EX_VIEWER = {
	...EX_USER,
	id: "u_alan",
	name: "Alan Turing",
	email: "alan@example.com",
	role: "viewer" as const,
};
const EX_TEAM_REF = { id: EX_TEAM.id, name: EX_TEAM.name, slug: EX_TEAM.slug };

const DAY = 24 * 60 * 60 * 1000;
const EX_INVITE = {
	id: "inv_8f2c",
	email: "alan@example.com",
	role: "viewer" as const,
	createdBy: { id: EX_ADMIN.id, name: EX_ADMIN.name, email: EX_ADMIN.email },
	createdAt: T0,
	expiresAt: T0 + 7 * DAY,
	acceptedAt: null,
	revokedAt: null,
};
const inviteResponse = lazySchema(() => z.object({ invite: inviteSchema }));
const BUILTIN_OFF = exError(
	"builtin_auth_off",
	"Invites are for built-in sign-in; this deployment uses Cloudflare Access.",
);

export const IDENTITY_OPERATIONS = [
	{
		id: "whoami.get",
		method: "GET",
		path: "/whoami",
		scope: null,
		access: "self",
		summary: "Show who is calling, with the key's effective scopes and limits",
		description:
			"Returns the signed-in user (or the API key's user), the team, the key itself, its effective scopes (the key's scopes narrowed by its user's current role) and its constraints (folders, video kinds, IPs, rate limit). Needs no scope, so any valid key can call it. Call it first to plan work: an operation whose scope is missing from effectiveScopes is refused with 403 insufficient_scope.",
		response: whoAmISchema,
		status: 200,
		events: [],
		examples: [
			{
				title: "An API key limited to one folder",
				headers: { authorization: "Bearer knm_Ab3dQ8pL…" },
				response: {
					status: 200,
					body: {
						user: EX_USER,
						team: EX_TEAM_REF,
						via: "api_key",
						key: EX_KEY,
						effectiveScopes: EX_KEY.scopes,
						constraints: EX_KEY.constraints,
					},
				},
			},
			{
				title: "A person signed in to the web app",
				response: {
					status: 200,
					body: {
						user: EX_ADMIN,
						team: EX_TEAM_REF,
						via: "access",
						key: null,
						effectiveScopes: ["team:read", "team:write", "members:write", "folders:read"],
						constraints: null,
					},
				},
			},
		],
	},
	{
		id: "team.get",
		method: "GET",
		path: "/team",
		scope: "team:read",
		access: "filtered",
		summary: "Get the team with its counts and storage totals",
		description:
			"Returns the caller's team (each caller has exactly one; no id needed) with counts of members, folders, videos, cut stacks, raw clips and comments, and storage in bytes. For a key limited to some folders or video kinds, the counts and storage cover only what the key can see (members are always the whole team). The response carries an etag; send it as If-Match to PATCH /team. Use GET /team/members for the people and GET /folders for the top-level folders.",
		response: teamResponse,
		status: 200,
		events: [],
		examples: [{ response: { status: 200, body: { team: EX_TEAM } } }],
	},
	{
		id: "team.update",
		method: "PATCH",
		path: "/team",
		scope: "team:write",
		access: "refused",
		minRole: "admin",
		summary: "Rename the team",
		description:
			"Changes the team's name (1 to 120 characters). Admins only; keys limited to folders or video kinds are refused. Send If-Match with the etag from GET /team so a concurrent rename isn't overwritten (412 precondition_failed when stale). Emits team.updated with the team and previous.name.",
		body: updateTeamBody,
		response: teamResponse,
		status: 200,
		ifMatch: true,
		events: ["team.updated"],
		errors: ["forbidden", "precondition_failed"],
		examples: [
			{
				headers: { "if-match": EX_TEAM.etag },
				body: { name: "Acme Films" },
				response: {
					status: 200,
					body: { team: { ...EX_TEAM, name: "Acme Films", updatedAt: T0, etag: String(T0) } },
				},
			},
			{
				title: "Stale etag",
				headers: { "if-match": "1" },
				body: { name: "Acme Films" },
				response: {
					status: 412,
					body: exError("precondition_failed", "The resource changed since you read it."),
				},
			},
		],
	},
	{
		id: "members.list",
		method: "GET",
		path: "/team/members",
		scope: "team:read",
		access: "filtered",
		summary: "List the team's members",
		description:
			"Lists the people in the team, sorted by name then email. Filter by `role` (comma list of admin, member, viewer) or `q` (case-insensitive substring of the name or email). Removed members are left out. Paged: pass nextCursor back as cursor. Change a role with PATCH /team/members/:userId and remove someone with DELETE /team/members/:userId (admins only).",
		query: lazySchema(() =>
			z.object({
				role: enumListParam(ROLES, "Only these roles"),
				q: z
					.string()
					.trim()
					.min(1)
					.max(200)
					.optional()
					.describe("Substring of the name or email, case-insensitive."),
				...pageQuery,
			}),
		),
		response: lazySchema(() => listOf(userSchema)),
		status: 200,
		events: [],
		examples: [
			{
				response: { status: 200, body: { data: [EX_USER, EX_ADMIN, EX_VIEWER], nextCursor: null } },
			},
			{
				title: "Admins only",
				query: { role: "admin" },
				response: { status: 200, body: { data: [EX_ADMIN], nextCursor: null } },
			},
		],
	},
	{
		id: "members.update",
		method: "PATCH",
		path: "/team/members/:userId",
		scope: "members:write",
		access: "refused",
		minRole: "admin",
		summary: "Change a member's role",
		description:
			"Sets a member's role: admin, member (can upload and edit) or viewer (can watch and comment). Admins only. The team always keeps one admin (409 last_admin), and people listed in the ADMIN_EMAILS setting can't be demoted (409 admin_email). A demoted member's API keys shrink with them at once. Emits member.updated with previous.role when the role changes.",
		params: memberParams,
		body: updateMemberBody,
		response: memberResponse,
		status: 200,
		events: ["member.updated"],
		errors: ["forbidden", "not_found", "last_admin", "admin_email"],
		examples: [
			{
				params: { userId: EX_USER.id },
				body: { role: "admin" },
				response: { status: 200, body: { member: { ...EX_USER, role: "admin" } } },
			},
			{
				title: "Demoting the only admin",
				params: { userId: EX_ADMIN.id },
				body: { role: "member" },
				response: { status: 409, body: exError("last_admin", "Kinema needs at least one admin.") },
			},
		],
	},
	{
		id: "members.remove",
		method: "DELETE",
		path: "/team/members/:userId",
		scope: "members:write",
		access: "refused",
		minRole: "admin",
		summary: "Remove a member from the team",
		description:
			"Removes a member: they can no longer sign in (with built-in sign-in, their browser sessions end), their API keys are revoked and their webhook subscriptions are disabled. Their videos and comments stay. Admins only. You can't remove yourself (409 conflict), the last admin (409 last_admin) or someone listed in ADMIN_EMAILS (409 admin_email). With dryRun=true nothing changes and the response lists the keys and webhooks the removal would affect. Emits member.removed.",
		params: memberParams,
		query: lazySchema(() => z.object({ ...dryRunQuery })),
		response: memberRemovalSchema,
		status: 200,
		dryRun: true,
		events: ["member.removed"],
		errors: ["forbidden", "not_found", "conflict", "last_admin", "admin_email"],
		examples: [
			{
				params: { userId: EX_USER.id },
				response: {
					status: 200,
					body: {
						member: EX_USER,
						dryRun: false,
						removed: true,
						revokedKeyIds: [EX_KEY.id],
						disabledWebhookIds: ["wh_ci"],
					},
				},
			},
			{
				title: "Dry run",
				params: { userId: EX_USER.id },
				query: { dryRun: true },
				response: {
					status: 200,
					body: {
						member: EX_USER,
						dryRun: true,
						removed: false,
						revokedKeyIds: [EX_KEY.id],
						disabledWebhookIds: ["wh_ci"],
					},
				},
			},
			{
				title: "Removing yourself",
				params: { userId: EX_ADMIN.id },
				response: { status: 409, body: exError("conflict", "You can't remove yourself from the team.") },
			},
		],
	},
	{
		id: "invites.list",
		method: "GET",
		path: "/team/invites",
		scope: "team:read",
		access: "refused",
		minRole: "admin",
		summary: "List pending invite links",
		description:
			"Lists invite links nobody has used yet, newest first, with the role each one grants, the email it is pinned to (if any) and when it expires. Used, revoked and expired invites are left out. The links themselves are never shown again after creation (only a hash is stored). Admins only, and only with built-in sign-in (AUTH_MODE=builtin; 409 builtin_auth_off under Cloudflare Access). Paged: pass nextCursor back as cursor.",
		query: lazySchema(() => z.object({ ...pageQuery })),
		response: lazySchema(() => listOf(inviteSchema)),
		status: 200,
		events: [],
		errors: ["forbidden", "builtin_auth_off"],
		examples: [{ response: { status: 200, body: { data: [EX_INVITE], nextCursor: null } } }],
	},
	{
		id: "invites.create",
		method: "POST",
		path: "/team/invites",
		scope: "members:write",
		access: "refused",
		minRole: "admin",
		summary: "Create an invite link",
		description:
			"Creates a single-use invite link that works for 7 days. The person who opens it sets their name and password and joins with `role` (default member). Pin it to an address with `email` and nobody else can accept it. Kinema sends no email: the response's `url` is the only copy of the link (only a hash is stored), so hand it over yourself. Admins only, built-in sign-in only (409 builtin_auth_off under Cloudflare Access). Revoke with DELETE /team/invites/:inviteId. Emits member.invite.created (without the link); member.joined follows when it is accepted.",
		body: createInviteBody,
		response: createdInviteSchema,
		status: 201,
		events: ["member.invite.created"],
		errors: ["forbidden", "builtin_auth_off"],
		examples: [
			{
				body: { role: "viewer", email: "alan@example.com" },
				response: {
					status: 201,
					body: {
						invite: EX_INVITE,
						url: "https://kinema.example.com/invite/4kQ9xVb2LmT7rN1pZs8eWc3yHd6fJa0uGo5iKt2RqXe",
					},
				},
			},
			{
				title: "Under Cloudflare Access",
				body: { role: "member" },
				response: { status: 409, body: BUILTIN_OFF },
			},
		],
	},
	{
		id: "invites.revoke",
		method: "DELETE",
		path: "/team/invites/:inviteId",
		scope: "members:write",
		access: "refused",
		minRole: "admin",
		summary: "Revoke an invite link",
		description:
			"Stops an unused invite link from working. Revoking one that is already revoked changes nothing; one that was already used is 409 conflict (remove the member instead, with DELETE /team/members/:userId). Admins only, built-in sign-in only. Emits member.invite.revoked.",
		params: lazySchema(() =>
			z.object({ inviteId: z.string().describe("The invite's id (from GET /team/invites).") }),
		),
		response: inviteResponse,
		status: 200,
		events: ["member.invite.revoked"],
		errors: ["forbidden", "not_found", "conflict", "builtin_auth_off"],
		examples: [
			{
				params: { inviteId: EX_INVITE.id },
				response: { status: 200, body: { invite: { ...EX_INVITE, revokedAt: T0 + DAY } } },
			},
			{
				title: "Already used",
				params: { inviteId: EX_INVITE.id },
				response: { status: 409, body: exError("conflict", "This invite was already used.") },
			},
		],
	},
] as const satisfies readonly Operation[];
