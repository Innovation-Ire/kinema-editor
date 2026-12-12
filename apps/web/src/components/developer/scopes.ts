import { SCOPE_PRESETS, SCOPES, type Scope, type ScopePreset } from "#shared/api.ts";
import type { Role } from "#shared/contract.ts";
import { OPERATIONS } from "#shared/operations.ts";

/* What each scope lets a key do, in the words the create dialog shows.
   Taken from the comments on SCOPES in shared/api.ts. */

export type ScopeArea =
	| "team"
	| "folders"
	| "videos"
	| "uploads"
	| "media"
	| "comments"
	| "events"
	| "webhooks"
	| "keys"
	| "audit"
	| "selects"
	| "notifications"
	| "storage"
	| "qc"
	| "other";

export const SCOPE_AREAS: { area: ScopeArea; label: string }[] = [
	{ area: "team", label: "Team" },
	{ area: "folders", label: "Folders" },
	{ area: "videos", label: "Videos" },
	{ area: "uploads", label: "Uploads" },
	{ area: "media", label: "Media" },
	{ area: "comments", label: "Comments" },
	{ area: "events", label: "Events" },
	{ area: "webhooks", label: "Webhooks" },
	{ area: "keys", label: "API keys" },
	{ area: "audit", label: "Audit log" },
	{ area: "selects", label: "Selects & collections" },
	{ area: "notifications", label: "Notifications" },
	{ area: "storage", label: "Storage" },
	{ area: "qc", label: "Quality checks" },
	{ area: "other", label: "Other" },
];

/* Partial: scopes are added to shared/api.ts as features land; one without
   words here still shows (scopeInfo), under Other, by its name. */
const SCOPE_INFO: Partial<Record<Scope, { area: ScopeArea; description: string }>> = {
	"team:read": { area: "team", description: "See who it is, the team and its members" },
	"team:write": { area: "team", description: "Rename the team (admins only)" },
	"members:write": { area: "team", description: "Change members’ roles and remove members (admins only)" },
	"folders:read": { area: "folders", description: "List, read and search folders and raw clips" },
	"folders:write": { area: "folders", description: "Create, rename and move folders" },
	"folders:delete": { area: "folders", description: "Delete folders and everything in them" },
	"videos:read": {
		area: "videos",
		description: "Read videos, versions, variants, linked footage and upload progress",
	},
	"videos:write": {
		area: "videos",
		description: "Create videos, versions and variants, rename, pick, set review status, move and link",
	},
	"videos:delete": { area: "videos", description: "Delete videos and whole stacks" },
	"uploads:write": {
		area: "uploads",
		description: "Upload files: multipart, single PUT or import from a URL",
	},
	"media:read": { area: "media", description: "Play videos, and read frames, storyboards and transcripts" },
	"media:download": { area: "media", description: "Download the original and review-copy files" },
	"media:process": { area: "media", description: "Re-encode in 4K and retry processing (costs money)" },
	"comments:read": { area: "comments", description: "Read comments" },
	"comments:write": { area: "comments", description: "Post, reply to and edit its own comments" },
	"comments:resolve": { area: "comments", description: "Resolve and reopen comments" },
	"comments:delete": {
		area: "comments",
		description: "Delete its own comments (any comment if the owner is an admin)",
	},
	"events:read": { area: "events", description: "Poll the event log and stream live events" },
	"webhooks:manage": { area: "webhooks", description: "Manage webhook subscriptions and their deliveries" },
	"keys:manage": {
		area: "keys",
		description: "Create, edit, rotate and revoke keys, never beyond its own scopes",
	},
	"audit:read": { area: "audit", description: "Read the audit log (admins only)" },
	"views:write": { area: "videos", description: "Record watch progress and mark videos reviewed" },
	"notifications:read": {
		area: "notifications",
		description: "Read its notifications and notification settings",
	},
	"notifications:write": {
		area: "notifications",
		description: "Mark notifications read and change notification settings",
	},
	"selects:read": { area: "selects", description: "Read selects, stringouts and their timeline exports" },
	"selects:write": {
		area: "selects",
		description: "Mark and edit selects; create, edit and reorder stringouts",
	},
	"selects:delete": { area: "selects", description: "Delete selects and stringouts" },
	"collections:read": { area: "selects", description: "Read collections and their videos" },
	"collections:write": {
		area: "selects",
		description: "Create, edit and delete collections; add and remove videos",
	},
	"media:export": { area: "media", description: "Export clips of a range of a video" },
	"timeline:write": {
		area: "videos",
		description: "Import an OTIO or EDL timeline to set a cut’s linked footage",
	},
	"storage:manage": {
		area: "storage",
		description: "Change storage classes, verify checksums and set the lifecycle policy (admins only)",
	},
	"qc:run": { area: "qc", description: "Re-run a video’s quality checks (costs container time)" },
	"qc:manage": { area: "qc", description: "Change the team’s QC thresholds (admins only)" },
};

export function scopeInfo(scope: Scope): { area: ScopeArea; description: string } {
	return SCOPE_INFO[scope] ?? { area: "other", description: scope };
}

export const PRESET_LABEL: Record<ScopePreset, string> = {
	"read-only": "Read-only",
	reviewer: "Reviewer",
	uploader: "Uploader",
	editor: "Editor",
	full: "Full access",
};

export const PRESET_HINT: Record<ScopePreset, string> = {
	"read-only": "Reads everything, changes nothing",
	reviewer: "Reads, comments and resolves",
	uploader: "Reads, uploads and organises folders",
	editor: "Everything a member does, except deleting",
	full: "Everything you can do",
};

export const PRESETS = Object.keys(SCOPE_PRESETS) as ScopePreset[];

const ROLE_RANK: Record<Role, number> = { viewer: 0, member: 1, admin: 2 };

export const ROLE_LABEL: Record<Role, string> = { admin: "Admin", member: "Member", viewer: "Viewer" };

/* The lowest role that can use a scope at all: the most lenient of the
   operations that need it (shared/operations.ts minRole). */
export function scopeMinRole(scope: Scope): Role {
	let best: Role = "admin";
	let found = false;
	for (const operation of OPERATIONS) {
		if (operation.scope !== scope) continue;
		found = true;
		const needed: Role = "minRole" in operation ? operation.minRole : "viewer";
		if (ROLE_RANK[needed] < ROLE_RANK[best]) best = needed;
	}
	return found ? best : "viewer";
}

export function roleAllows(role: Role, scope: Scope) {
	return ROLE_RANK[role] >= ROLE_RANK[scopeMinRole(scope)];
}

/* Scopes in SCOPES order, so lists and request bodies are stable. */
export function sortScopes(scopes: Iterable<Scope>) {
	const set = new Set(scopes);
	return SCOPES.filter((scope) => set.has(scope));
}

export function presetScopes(preset: ScopePreset, allowed: ReadonlySet<Scope>) {
	return sortScopes(SCOPE_PRESETS[preset].filter((scope) => allowed.has(scope)));
}

function sameSet(a: readonly Scope[], b: readonly Scope[]) {
	if (a.length !== b.length) return false;
	const set = new Set(a);
	return b.every((scope) => set.has(scope));
}

/* The preset a scope list is exactly, if any. */
export function matchingPreset(scopes: readonly Scope[]): ScopePreset | null {
	return PRESETS.find((preset) => sameSet(SCOPE_PRESETS[preset], scopes)) ?? null;
}

export function scopesSummary(scopes: readonly Scope[]) {
	const preset = matchingPreset(scopes);
	if (preset) return PRESET_LABEL[preset];
	return scopes.length === 1 ? "1 scope" : `${scopes.length} scopes`;
}
