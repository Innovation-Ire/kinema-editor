import { useState } from "react";
import { toast } from "sonner";
import { AuthFormError } from "#/components/auth/auth-page.tsx";
import { SecretField } from "#/components/developer/secret-reveal.tsx";
import { TrashIcon, UserPlusIcon } from "#/components/icons/icons.tsx";
import { CardList, CardRow } from "#/components/kit/card-list.tsx";
import { ConfirmDialog } from "#/components/kit/confirm-dialog.tsx";
import { KitTag } from "#/components/kit/section-header.tsx";
import { SheetDialog } from "#/components/kit/sheet-dialog.tsx";
import { PageError } from "#/components/shell/route-states.tsx";
import { UserAvatar } from "#/components/shell/user-menu.tsx";
import { Button } from "#/components/ui/button.tsx";
import { Field, FieldDescription, FieldGroup, FieldLabel } from "#/components/ui/field.tsx";
import { Input } from "#/components/ui/input.tsx";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "#/components/ui/select.tsx";
import { Skeleton } from "#/components/ui/skeleton.tsx";
import { toastApiError } from "#/lib/api-errors.ts";
import { useCreateInvite, useInvites, useRemoveMember, useRevokeInvite } from "#/lib/queries/auth.ts";
import { useMembers, useUpdateMemberRole } from "#/lib/queries/team.ts";
import { useWhoAmI } from "#/lib/queries/whoami.ts";
import type { CreatedInvite, Invite } from "#shared/auth.ts";
import { ROLES, type Role, type User } from "#shared/contract.ts";
import { SettingsPage } from "./settings-page.tsx";
import { Section } from "./settings-section.tsx";

export const ROLE_LABEL: Record<Role, string> = { admin: "Admin", member: "Member", viewer: "Viewer" };

/* Settings → Members: everyone on the team and their role. Admins change
   roles in place; the list says what each role can do. With built-in
   sign-in, admins also invite people by link, see and revoke pending
   invites, and remove members. */
export function MembersPage({ teamSlug }: { teamSlug: string }) {
	const whoami = useWhoAmI().data;
	const me = whoami?.user;
	const members = useMembers();
	const updateRole = useUpdateMemberRole();
	const builtin = whoami?.via === "session";
	const isAdmin = me?.role === "admin";
	const invites = useInvites({ enabled: builtin && isAdmin });
	const [inviting, setInviting] = useState(false);
	const [removing, setRemoving] = useState<User | null>(null);
	if (!me) return null;
	const sorted = [...(members.data?.data ?? [])].sort((a, b) =>
		(a.name || a.email).localeCompare(b.name || b.email, undefined, { sensitivity: "base" }),
	);
	const changeRole = (member: User, role: Role) => {
		if (role === member.role) return;
		updateRole.mutate(
			{ userId: member.id, role },
			{
				onSuccess: () =>
					toast.success(`${member.name || member.email} is now ${ROLE_LABEL[role].toLowerCase()}`),
				onError: (error) => toastApiError(`Couldn’t change ${member.name || member.email}’s role`, error),
			},
		);
	};
	return (
		<SettingsPage
			section="members"
			teamSlug={teamSlug}
			description={
				builtin ? (
					<>
						People join with an invite link.{" "}
						{isAdmin
							? "You invite people and change roles here. "
							: "Admins invite people and change roles. "}
						Members upload, organise folders and review; viewers watch and comment.
					</>
				) : (
					<>
						Anyone on the company Google Workspace joins when they first sign in.{" "}
						{isAdmin ? "You change roles here. " : "Admins change roles. "}
						Members upload, organise folders and review; viewers watch and comment.
					</>
				)
			}
			actions={
				builtin && isAdmin ? (
					<Button variant="primary" size="sm" onClick={() => setInviting(true)}>
						<UserPlusIcon />
						Invite people
					</Button>
				) : undefined
			}
		>
			{members.isPending ? (
				<CardList aria-busy="true" aria-label="Loading members">
					{[0, 1, 2].map((row) => (
						<div key={row} className="flex h-15 items-center gap-3 px-5 max-md:px-3.5">
							<Skeleton className="size-8 rounded-full" />
							<div className="flex flex-1 flex-col gap-2">
								<Skeleton className="h-3.5 w-36" />
								<Skeleton className="h-3 w-52 max-w-full" />
							</div>
						</div>
					))}
				</CardList>
			) : members.isError ? (
				<PageError
					error={members.error}
					retrying={members.isFetching}
					onRetry={() => void members.refetch()}
				/>
			) : (
				<CardList aria-label="Members" empty="No members yet">
					{sorted.map((member) => {
						const self = member.id === me.id;
						const name = member.name || member.email;
						return (
							<CardRow
								key={member.id}
								leading={<UserAvatar user={member} size={32} />}
								label={self ? `${name} (you)` : name}
								hint={member.email}
								className="max-md:flex-row max-md:flex-nowrap"
							>
								{builtin && isAdmin && !self ? (
									<Button
										variant="ghost"
										size="icon-sm"
										aria-label={`Remove ${name}`}
										onClick={() => setRemoving(member)}
									>
										<TrashIcon />
									</Button>
								) : null}
								{isAdmin && !self ? (
									<Select<Role>
										value={member.role}
										onValueChange={(role) => {
											if (role) changeRole(member, role);
										}}
									>
										<SelectTrigger size="sm" aria-label={`Role for ${name}`} className="w-28 max-md:h-10">
											<SelectValue />
										</SelectTrigger>
										<SelectContent align="end">
											{ROLES.map((role) => (
												<SelectItem key={role} value={role}>
													{ROLE_LABEL[role]}
												</SelectItem>
											))}
										</SelectContent>
									</Select>
								) : (
									<KitTag>{ROLE_LABEL[member.role]}</KitTag>
								)}
							</CardRow>
						);
					})}
				</CardList>
			)}
			{builtin && isAdmin ? <PendingInvites invites={invites.data?.data ?? []} /> : null}
			{builtin && isAdmin ? <InviteDialog open={inviting} onOpenChange={setInviting} /> : null}
			{removing ? <RemoveMemberDialog member={removing} onClose={() => setRemoving(null)} /> : null}
		</SettingsPage>
	);
}

const EXPIRY_DATE = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });

/* Invite links nobody has used yet. Revoking one stops the link working. */
function PendingInvites({ invites }: { invites: readonly Invite[] }) {
	const revoke = useRevokeInvite();
	if (invites.length === 0) return null;
	return (
		<Section title="Pending invites" description="Links that haven’t been used yet. Each works once.">
			<CardList aria-label="Pending invites">
				{invites.map((invite) => (
					<CardRow
						key={invite.id}
						label={invite.email ?? "Anyone with the link"}
						hint={`${ROLE_LABEL[invite.role]} · expires ${EXPIRY_DATE.format(invite.expiresAt)}`}
						className="max-md:flex-row max-md:flex-nowrap"
					>
						<Button
							variant="secondary"
							size="sm"
							disabled={revoke.isPending && revoke.variables === invite.id}
							onClick={() =>
								revoke.mutate(invite.id, {
									onSuccess: () => toast.success("Invite revoked"),
									onError: (error) => toastApiError("Couldn’t revoke the invite", error),
								})
							}
						>
							Revoke
						</Button>
					</CardRow>
				))}
			</CardList>
		</Section>
	);
}

/* Make an invite link: a role and, optionally, the one email that may use
   it. Kinema sends no email; the admin copies the link and sends it. */
function InviteDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
	const create = useCreateInvite();
	const [role, setRole] = useState<Role>("member");
	const [email, setEmail] = useState("");
	const [created, setCreated] = useState<CreatedInvite | null>(null);
	const close = (next: boolean) => {
		onOpenChange(next);
		if (!next) {
			setRole("member");
			setEmail("");
			setCreated(null);
			create.reset();
		}
	};
	if (created) {
		return (
			<SheetDialog
				open={open}
				onOpenChange={close}
				title="Invite link ready"
				description="Copy it now and send it yourself: Kinema shows it only once. It works once, for 7 days."
				confirmLabel="Invite another"
				onConfirm={() => {
					setCreated(null);
					setEmail("");
					create.reset();
				}}
				cancelLabel="Done"
			>
				<SecretField secret={created.url} label="invite link" />
			</SheetDialog>
		);
	}
	return (
		<SheetDialog
			open={open}
			onOpenChange={close}
			title="Invite people"
			description="Make a link for one person. They choose their name and password when they open it."
			confirmLabel={create.isPending ? "Creating…" : "Create link"}
			pending={create.isPending}
			submitOnEnter
			onConfirm={() =>
				create.mutate(
					{ role, ...(email.trim() ? { email: email.trim() } : {}) },
					{ onSuccess: (result) => setCreated(result) },
				)
			}
		>
			<FieldGroup className="gap-4">
				<Field>
					<FieldLabel htmlFor="invite-role">Role</FieldLabel>
					<Select<Role>
						value={role}
						onValueChange={(next) => {
							if (next) setRole(next);
						}}
					>
						<SelectTrigger id="invite-role" className="w-full">
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							{ROLES.map((option) => (
								<SelectItem key={option} value={option}>
									{ROLE_LABEL[option]}
								</SelectItem>
							))}
						</SelectContent>
					</Select>
				</Field>
				<Field>
					<FieldLabel htmlFor="invite-email">Email (optional)</FieldLabel>
					<Input
						id="invite-email"
						type="email"
						placeholder="name@example.com"
						value={email}
						onChange={(event) => setEmail(event.target.value)}
					/>
					<FieldDescription>
						Only this address can use the link. Leave empty for anyone who has it.
					</FieldDescription>
				</Field>
				<AuthFormError error={create.error} />
			</FieldGroup>
		</SheetDialog>
	);
}

/* Removing someone signs them out, revokes their API keys and stops their
   webhooks. An invite link can bring them back. */
function RemoveMemberDialog({ member, onClose }: { member: User; onClose: () => void }) {
	const remove = useRemoveMember();
	const name = member.name || member.email;
	return (
		<ConfirmDialog
			open
			onOpenChange={(open) => {
				if (!open) onClose();
			}}
			title={`Remove ${name}?`}
			description="They’re signed out everywhere, their API keys stop working and their webhooks are turned off. Their comments and uploads stay. An invite link can bring them back."
			confirmLabel="Remove"
			pending={remove.isPending}
			onConfirm={() =>
				remove.mutate(member.id, {
					onSuccess: () => {
						toast.success(`${name} was removed`);
						onClose();
					},
					onError: (error) => toastApiError(`Couldn’t remove ${name}`, error),
				})
			}
		/>
	);
}
