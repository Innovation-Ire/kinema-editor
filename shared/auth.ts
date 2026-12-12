// Built-in sign-in: the shapes of Kinema's own /auth/* glue (config, setup,
// invite accept; apps/worker/signin/routes.ts) and of the invite resource managed
// through the API registry (/api/team/invites, shared/operations/identity.ts).
// Sign-in, sign-out, sessions and passwords are Better Auth's endpoints under
// /auth/* (apps/worker/signin/better-auth.ts). /auth/* sits outside the API
// registry on purpose; apps/worker/signin/routes.ts says why.
import { z } from "zod";
import { ROLES, userSchema } from "./contract.ts";
import { lazySchema } from "./lazy.ts";

export const AUTH_MODES = ["access", "builtin"] as const;
export type AuthMode = (typeof AUTH_MODES)[number];

export const PASSWORD_MIN_LENGTH = 8;
/** Better Auth's default maximum. */
export const PASSWORD_MAX_LENGTH = 128;
/** Invite links work for this long. */
export const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const email = lazySchema(() =>
	z.string().trim().toLowerCase().max(254).pipe(z.email("Enter an email address.")),
);
const password = lazySchema(() =>
	z
		.string()
		.min(PASSWORD_MIN_LENGTH, `Use at least ${PASSWORD_MIN_LENGTH} characters.`)
		.max(PASSWORD_MAX_LENGTH, `Use at most ${PASSWORD_MAX_LENGTH} characters.`),
);
const name = lazySchema(() => z.string().trim().min(1, "Enter your name.").max(120));

/** GET /auth/config: unauthenticated, so the web app and the CLI know how to sign in. */
export const authConfigSchema = lazySchema(() =>
	z.object({
		mode: z.enum(AUTH_MODES),
		/** Builtin only: nobody has claimed this instance yet. */
		setupRequired: z.boolean(),
		/** Builtin only, while setupRequired: whether the operator has set SETUP_TOKEN. */
		setupTokenConfigured: z.boolean(),
	}),
);
export type AuthConfig = z.infer<typeof authConfigSchema>;

export const setupBody = lazySchema(() =>
	z.object({ token: z.string().min(1).max(500), email, name, password }),
);
export type SetupInput = z.infer<typeof setupBody>;

export const acceptInviteBody = lazySchema(() =>
	z.object({
		/** Required unless the invite is pinned to an email (then it must match, or be left out). */
		email: email.optional(),
		name,
		password,
	}),
);
export type AcceptInviteInput = z.infer<typeof acceptInviteBody>;

/** A signed-in response: who you are now. */
export const signedInSchema = lazySchema(() => z.object({ user: userSchema }));
export type SignedInResponse = z.infer<typeof signedInSchema>;

/** GET /auth/invites/:token: what the accept page shows. */
export const invitePreviewSchema = lazySchema(() =>
	z.object({
		teamName: z.string(),
		email: z.string().nullable(),
		role: z.enum(ROLES),
		expiresAt: z.number().int(),
	}),
);
export type InvitePreview = z.infer<typeof invitePreviewSchema>;

// ---------------------------------------------------------------------------
// The invite resource (/api/team/invites)

export const inviteSchema = lazySchema(() =>
	z
		.object({
			id: z.string(),
			email: z.string().nullable().describe("Only this address can accept; null means anyone with the link."),
			role: z.enum(ROLES).describe("The role the person joins with."),
			createdBy: z.object({ id: z.string(), name: z.string(), email: z.string() }).nullable(),
			createdAt: z.number().int(),
			expiresAt: z.number().int().describe("Epoch ms; the link stops working then (7 days after creation)."),
			acceptedAt: z.number().int().nullable(),
			revokedAt: z.number().int().nullable(),
		})
		.meta({ id: "Invite" }),
);
export type Invite = z.infer<typeof inviteSchema>;

export const createInviteBody = lazySchema(() =>
	z.object({
		role: z.enum(ROLES).default("member").describe("admin, member or viewer. Default member."),
		email: email
			.optional()
			.describe("Pin the invite to this address: nobody else can accept it. Leave out for an open link."),
	}),
);
export type CreateInviteInput = z.input<typeof createInviteBody>;

export const createdInviteSchema = lazySchema(() =>
	z.object({
		invite: inviteSchema,
		url: z
			.string()
			.describe("The invite link. Shown once (only a hash is stored): copy it now and send it yourself."),
	}),
);
export type CreatedInvite = z.infer<typeof createdInviteSchema>;
