import { useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { toast } from "sonner";

import {
	ArrowsClockwiseIcon,
	KeyIcon,
	ListBulletsIcon,
	PencilSimpleIcon,
	PlusIcon,
	ProhibitIcon,
} from "#/components/icons/icons.tsx";
import { CardList } from "#/components/kit/card-list.tsx";
import { ConfirmDialog, ConfirmSubject } from "#/components/kit/confirm-dialog.tsx";
import { StatusPill } from "#/components/kit/status.tsx";
import type { MenuItem } from "#/components/molecules/menu-items.tsx";
import { SettingsListRow } from "#/components/settings/settings-list-row.tsx";
import { SettingsPage } from "#/components/settings/settings-page.tsx";
import { Section } from "#/components/settings/settings-section.tsx";
import { settingsSectionPath } from "#/components/settings/settings-sections.tsx";
import { PageError } from "#/components/shell/route-states.tsx";
import { Button } from "#/components/ui/button.tsx";
import { Skeleton } from "#/components/ui/skeleton.tsx";
import { KeyTooltip } from "#/components/ui/tooltip.tsx";
import { toastApiError } from "#/lib/api-errors.ts";
import { useApiKeys, useRevokeApiKey, useRotateApiKey } from "#/lib/queries/keys.ts";
import { useShortcuts } from "#/lib/shortcuts.ts";
import type { ApiKey, ApiKeySecretResponse } from "#shared/api.ts";
import type { User } from "#shared/contract.ts";
import { constraintParts, fullDateTime, keyHint, keyStatus, relativeTime, shortDate } from "./format.ts";
import { KeyDialog } from "./key-dialog.tsx";
import { scopesSummary } from "./scopes.ts";
import { SecretRevealDialog } from "./secret-reveal.tsx";
import { keySnippets } from "./snippets.ts";

/* Settings → API keys: the keys that work, newest first, and below them
   (folded away) the revoked and expired ones. Create is the header's key;
   each row's ⋯ edits, rotates, shows its activity or revokes. */

const WEEK = 7 * 24 * 60 * 60 * 1000;

export function ApiKeysPage({ teamSlug, me }: { teamSlug: string; me: User }) {
	const isAdmin = me.role === "admin";
	const keys = useApiKeys();
	const [dialog, setDialog] = useState<{ open: boolean; editing: ApiKey | null }>({
		open: false,
		editing: null,
	});
	const [rotated, setRotated] = useState<ApiKeySecretResponse | null>(null);
	const [showInactive, setShowInactive] = useState(false);
	const openCreate = () => setDialog({ open: true, editing: null });
	const now = keys.dataUpdatedAt || Date.now();
	const all = [...(keys.data?.data ?? [])].sort((a, b) => b.createdAt - a.createdAt);
	const active = all.filter((key) => keyStatus(key, now) === "active");
	const inactive = all.filter((key) => keyStatus(key, now) !== "active");

	useShortcuts([{ id: "keys.create", label: "Create key", keys: "C", group: "Page", run: openCreate }]);

	return (
		<SettingsPage
			section="api-keys"
			teamSlug={teamSlug}
			actions={
				<KeyTooltip label="Create key" shortcut="C">
					<Button variant="secondary" size="sm" onClick={openCreate}>
						<PlusIcon />
						Create key
					</Button>
				</KeyTooltip>
			}
			description={
				isAdmin
					? "Keys let scripts and agents use Kinema as the person who made them. As an admin you see everyone’s."
					: "Keys let scripts and agents use Kinema as you, limited to the scopes and folders you choose."
			}
		>
			{keys.isPending ? (
				<Section title="Active">
					<KeysSkeleton />
				</Section>
			) : keys.isError ? (
				<PageError error={keys.error} retrying={keys.isFetching} onRetry={() => void keys.refetch()} />
			) : (
				<>
					<Section title="Active" action={active.length > 0 ? <Count n={active.length} /> : undefined}>
						<CardList
							aria-label="Active keys"
							empty="No active keys. Create one for a script, the CLI or an agent."
						>
							{active.map((apiKey) => (
								<KeyRow
									key={apiKey.id}
									apiKey={apiKey}
									teamSlug={teamSlug}
									me={me}
									now={now}
									onEdit={() => setDialog({ open: true, editing: apiKey })}
									onRotated={setRotated}
								/>
							))}
						</CardList>
					</Section>
					{inactive.length > 0 ? (
						<Section
							title="Revoked and expired"
							description={showInactive ? "Kept for the audit trail. They no longer work." : undefined}
							action={
								<Button
									variant="ghost"
									size="xs"
									aria-expanded={showInactive}
									className="-mr-2.5 text-muted-foreground max-md:h-10"
									onClick={() => setShowInactive(!showInactive)}
								>
									{showInactive ? "Hide" : `Show (${inactive.length})`}
								</Button>
							}
						>
							{showInactive ? (
								<CardList aria-label="Revoked and expired keys">
									{inactive.map((apiKey) => (
										<KeyRow
											key={apiKey.id}
											apiKey={apiKey}
											teamSlug={teamSlug}
											me={me}
											now={now}
											onEdit={() => {}}
											onRotated={setRotated}
										/>
									))}
								</CardList>
							) : null}
						</Section>
					) : null}
				</>
			)}
			<KeyDialog
				open={dialog.open}
				onOpenChange={(open) => setDialog((current) => ({ ...current, open }))}
				me={me}
				editing={dialog.editing}
			/>
			<SecretRevealDialog
				secret={rotated?.secret ?? null}
				title="New secret for your key"
				description={rotated ? `${rotated.key.name} · ${scopesSummary(rotated.key.scopes)}` : undefined}
				label="API key"
				warning="Copy the new secret now. This is the only time it’s shown, and the old one no longer works."
				snippets={rotated ? keySnippets(rotated.secret) : undefined}
				onDone={() => setRotated(null)}
			/>
		</SettingsPage>
	);
}

function Count({ n }: { n: number }) {
	return (
		<span className="text-mini text-muted-foreground tabular-nums">{n === 1 ? "1 key" : `${n} keys`}</span>
	);
}

function KeysSkeleton() {
	return (
		<CardList aria-busy="true" aria-label="Loading API keys">
			{[0, 1, 2].map((row) => (
				<div key={row} className="flex h-13 items-center gap-4 px-4 max-md:px-3.5">
					<div className="flex min-w-0 flex-1 flex-col gap-2">
						<Skeleton className="h-3.5 w-40" />
						<Skeleton className="h-3 w-64 max-w-full" />
					</div>
					<Skeleton className="h-3 w-16" />
				</div>
			))}
		</CardList>
	);
}

function KeyRow({
	apiKey,
	teamSlug,
	me,
	now,
	onEdit,
	onRotated,
}: {
	apiKey: ApiKey;
	teamSlug: string;
	me: User;
	now: number;
	onEdit: () => void;
	onRotated: (result: ApiKeySecretResponse) => void;
}) {
	const navigate = useNavigate();
	const [confirm, setConfirm] = useState<"rotate" | "revoke" | null>(null);
	const revoke = useRevokeApiKey();
	const rotate = useRotateApiKey();
	const isAdmin = me.role === "admin";
	const status = keyStatus(apiKey, now);
	const inactive = status !== "active";
	const ownerName = apiKey.owner.id === me.id ? "You" : apiKey.owner.name || apiKey.owner.email;
	const access = [scopesSummary(apiKey.scopes), ...constraintParts(apiKey.constraints)].join(" · ");
	const expiringSoon = !inactive && apiKey.expiresAt !== null && apiKey.expiresAt - now < WEEK;

	const facts = [
		ownerName,
		`created ${shortDate(apiKey.createdAt, now)}`,
		!inactive && apiKey.expiresAt !== null && !expiringSoon
			? `expires ${shortDate(apiKey.expiresAt, now)}`
			: null,
	].filter(Boolean);

	const menu: MenuItem[] = [
		...(inactive
			? []
			: [
					{ label: "Edit", icon: <PencilSimpleIcon />, onSelect: onEdit },
					{ label: "Rotate secret", icon: <ArrowsClockwiseIcon />, onSelect: () => setConfirm("rotate") },
				]),
		...(isAdmin
			? [
					{
						label: "View activity",
						icon: <ListBulletsIcon />,
						onSelect: () =>
							void navigate({ to: settingsSectionPath(teamSlug, "audit"), search: { keyId: apiKey.id } }),
					},
				]
			: []),
		{
			label: "Copy key ID",
			icon: <KeyIcon />,
			onSelect: () =>
				void navigator.clipboard.writeText(apiKey.id).then(
					() => toast.success("Key ID copied"),
					() => toast.error("Couldn’t copy to clipboard"),
				),
		},
		...(inactive
			? []
			: [
					{ kind: "separator" as const },
					{
						label: "Revoke",
						icon: <ProhibitIcon />,
						tone: "destructive" as const,
						onSelect: () => setConfirm("revoke"),
					},
				]),
	];

	return (
		<>
			<SettingsListRow
				title={apiKey.name}
				muted={inactive}
				titleAccessory={
					inactive ? (
						<StatusPill tone={status === "revoked" ? "error" : "neutral"} size="sm">
							{status === "revoked" ? "Revoked" : "Expired"}
						</StatusPill>
					) : expiringSoon && apiKey.expiresAt !== null ? (
						<StatusPill tone="warn" size="sm">
							Expires {relativeTime(apiKey.expiresAt, now)}
						</StatusPill>
					) : (
						<span
							className="min-w-0 truncate text-mini text-muted-foreground max-md:hidden"
							title={apiKey.scopes.join(", ")}
						>
							{access}
						</span>
					)
				}
				meta={
					<>
						<span className="font-mono">{keyHint(apiKey)}</span>
						<span className="md:hidden"> · {access}</span>
						{` · ${facts.join(" · ")}`}
					</>
				}
				aside={
					status === "revoked" && apiKey.revokedAt !== null ? (
						<span title={fullDateTime(apiKey.revokedAt)}>{shortDate(apiKey.revokedAt, now)}</span>
					) : apiKey.lastUsedAt === null ? (
						<span className="text-faint-foreground">Never used</span>
					) : (
						<span title={`Last used ${fullDateTime(apiKey.lastUsedAt)}`}>
							{relativeTime(apiKey.lastUsedAt, now)}
						</span>
					)
				}
				menu={menu}
				menuLabel={`Actions for ${apiKey.name}`}
			/>
			<ConfirmDialog
				open={confirm === "revoke"}
				onOpenChange={(open) => setConfirm(open ? "revoke" : null)}
				title="Revoke this key?"
				description="Anything using it stops working at once. This can’t be undone."
				subject={<KeySubject apiKey={apiKey} />}
				confirmLabel="Revoke key"
				onConfirm={() => {
					setConfirm(null);
					revoke.mutate({ keyId: apiKey.id }, { onSuccess: () => toast.success(`Revoked ${apiKey.name}`) });
				}}
			/>
			<ConfirmDialog
				open={confirm === "rotate"}
				onOpenChange={(open) => setConfirm(open ? "rotate" : null)}
				tone="neutral"
				title="Rotate this key’s secret?"
				description="You get a new secret to copy. The current one stops working at once, so update everything that uses it."
				subject={<KeySubject apiKey={apiKey} />}
				confirmLabel="Rotate secret"
				pending={rotate.isPending}
				onConfirm={() =>
					rotate.mutate(
						{ keyId: apiKey.id },
						{
							onSuccess: (result) => {
								setConfirm(null);
								onRotated(result);
							},
							onError: (error) => toastApiError("Couldn’t rotate the key", error),
						},
					)
				}
			/>
		</>
	);
}

function KeySubject({ apiKey }: { apiKey: ApiKey }) {
	return (
		<ConfirmSubject
			icon={<KeyIcon />}
			title={apiKey.name}
			meta={`${keyHint(apiKey)} · ${scopesSummary(apiKey.scopes)}`}
		/>
	);
}
