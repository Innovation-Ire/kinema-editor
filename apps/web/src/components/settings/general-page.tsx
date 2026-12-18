import { type FormEvent, useState } from "react";
import { toast } from "sonner";
import { AuthFormError } from "#/components/auth/auth-page.tsx";
import { CardList, CardRow } from "#/components/kit/card-list.tsx";
import { ConfirmDialog } from "#/components/kit/confirm-dialog.tsx";
import { KitTag } from "#/components/kit/section-header.tsx";
import { SegmentedControl } from "#/components/kit/segmented-control.tsx";
import { SheetDialog } from "#/components/kit/sheet-dialog.tsx";
import { THEME_CHOICES, UserAvatar } from "#/components/shell/user-menu.tsx";
import { Button } from "#/components/ui/button.tsx";
import { Field, FieldDescription, FieldGroup, FieldLabel } from "#/components/ui/field.tsx";
import { Input } from "#/components/ui/input.tsx";
import { toastApiError } from "#/lib/api-errors.ts";
import { useChangePassword, useSignOutEverywhere } from "#/lib/queries/auth.ts";
import { type EditorSession, editorPath, useEditorCommand, useEditorSession } from "#/lib/queries/editor.ts";
import { useWhoAmI } from "#/lib/queries/whoami.ts";
import { isStandalone } from "#/lib/standalone.ts";
import { isDarkPalette, useTheme } from "#/lib/theme.tsx";
import { PASSWORD_MIN_LENGTH } from "#shared/auth.ts";
import { ROLE_LABEL } from "./members-page.tsx";
import { SettingsPage } from "./settings-page.tsx";
import { Section } from "./settings-section.tsx";
import { setUploadDefaults, type UploadEncode, useUploadDefaults } from "./upload-defaults.ts";

/* Settings → General: who you are, how Kinema looks, and what an upload
   starts from. */
export function GeneralPage({ teamSlug }: { teamSlug: string }) {
	const whoami = useWhoAmI().data;
	const session = useEditorSession(isStandalone());
	const me = whoami?.user;
	const { theme, setTheme } = useTheme();
	const uploads = useUploadDefaults();
	if (!me) return null;
	const builtin = whoami?.via === "session";
	return (
		<SettingsPage section="general" teamSlug={teamSlug}>
			<Section title="Profile">
				<CardList>
					<CardRow
						leading={<UserAvatar user={me} size={40} />}
						label={me.name || me.email}
						hint={me.email}
						className="max-md:flex-row max-md:flex-nowrap"
					>
						<KitTag>{ROLE_LABEL[me.role]}</KitTag>
					</CardRow>
					{isStandalone() ? null : builtin ? (
						<BuiltinSignInRows />
					) : (
						<CardRow
							label="Sign-in"
							hint="Google Workspace through Cloudflare Access. Close the browser or clear its cookies to sign out."
						/>
					)}
				</CardList>
			</Section>
			{isStandalone() && session.data?.user && <Devices session={session.data} />}
			<Section title="Appearance">
				<CardList>
					<CardRow label="Theme">
						<SegmentedControl
							aria-label="Theme"
							stretch="mobile"
							value={isDarkPalette(theme) ? "dark" : theme}
							onValueChange={setTheme}
							options={THEME_CHOICES.map(({ value, label }) => ({ value, label }))}
						/>
					</CardRow>
				</CardList>
			</Section>
			<Section title="Upload defaults">
				<CardList>
					<CardRow
						label="Review copy"
						hint={isStandalone() ? undefined : "4K costs more to encode and store."}
					>
						<SegmentedControl<UploadEncode>
							aria-label="Review copy"
							stretch="mobile"
							value={uploads.encode}
							onValueChange={(encode) => setUploadDefaults({ encode })}
							options={[
								{ value: "1080p", label: "1080p" },
								{ value: "4k", label: "4K" },
							]}
						/>
					</CardRow>
					<CardRow label="Default type">
						<SegmentedControl
							aria-label="Kind"
							stretch="mobile"
							value={uploads.kind}
							onValueChange={(kind) => setUploadDefaults({ kind })}
							options={[
								{ value: "cut", label: "Cut" },
								{ value: "raw", label: "Raw footage" },
							]}
						/>
					</CardRow>
				</CardList>
			</Section>
		</SettingsPage>
	);
}

function Devices({ session }: { session: EditorSession }) {
	const command = useEditorCommand(session);
	return (
		<Section title="Signed-in devices">
			<CardList>
				{session.devices.map((device) => (
					<CardRow key={device.id} label={device.name} hint={new Date(device.lastSeenAt).toLocaleString()}>
						{device.current ? (
							<KitTag>This device</KitTag>
						) : session.user?.role === "owner" ? (
							<Button
								size="sm"
								variant="secondary"
								disabled={command.isPending}
								onClick={() =>
									command.mutate(
										{ path: `${editorPath("devices", device.id)}/revoke`, body: {} },
										{ onError: (error) => toastApiError("Couldn’t revoke device", error) },
									)
								}
							>
								Revoke device
							</Button>
						) : null}
					</CardRow>
				))}
			</CardList>
		</Section>
	);
}

/* Built-in sign-in: change the password (which signs out every other
   session) and sign out everywhere. */
function BuiltinSignInRows() {
	const [changing, setChanging] = useState(false);
	const [confirmingSignOut, setConfirmingSignOut] = useState(false);
	const signOutEverywhere = useSignOutEverywhere();
	return (
		<>
			<CardRow label="Password" hint="Changing it signs you out everywhere else.">
				<Button variant="secondary" size="sm" onClick={() => setChanging(true)}>
					Change password
				</Button>
			</CardRow>
			<CardRow
				label="Sessions"
				hint="Signed in on a computer you no longer use? Sign out of every browser and the desktop app, this one too. API keys keep working."
			>
				<Button variant="secondary" size="sm" onClick={() => setConfirmingSignOut(true)}>
					Sign out everywhere
				</Button>
			</CardRow>
			<ChangePasswordDialog open={changing} onOpenChange={setChanging} />
			<ConfirmDialog
				open={confirmingSignOut}
				onOpenChange={setConfirmingSignOut}
				tone="neutral"
				title="Sign out everywhere?"
				description="Every browser and desktop app signed in as you is signed out, this one included. You’ll sign in again next."
				confirmLabel="Sign out everywhere"
				pending={signOutEverywhere.isPending}
				onConfirm={() =>
					signOutEverywhere.mutate(undefined, {
						onError: (error) => toastApiError("Couldn’t sign out everywhere", error),
					})
				}
			/>
		</>
	);
}

function ChangePasswordDialog({
	open,
	onOpenChange,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
}) {
	const change = useChangePassword();
	const [current, setCurrent] = useState("");
	const [next, setNext] = useState("");
	const close = (nextOpen: boolean) => {
		onOpenChange(nextOpen);
		if (!nextOpen) {
			setCurrent("");
			setNext("");
			change.reset();
		}
	};
	const submit = (event?: FormEvent) => {
		event?.preventDefault();
		change.mutate(
			{ currentPassword: current, newPassword: next },
			{
				onSuccess: () => {
					close(false);
					toast.success("Password changed", { description: "You’re signed out everywhere else." });
				},
			},
		);
	};
	return (
		<SheetDialog
			open={open}
			onOpenChange={close}
			title="Change password"
			description="Every other browser and desktop app signed in as you is signed out."
			confirmLabel={change.isPending ? "Changing…" : "Change password"}
			confirmDisabled={!current || next.length < PASSWORD_MIN_LENGTH}
			pending={change.isPending}
			submitOnEnter
			onConfirm={submit}
			width="sm"
		>
			<FieldGroup className="gap-4">
				<Field>
					<FieldLabel htmlFor="current-password">Current password</FieldLabel>
					<Input
						id="current-password"
						type="password"
						autoComplete="current-password"
						autoFocus
						value={current}
						onChange={(event) => setCurrent(event.target.value)}
					/>
				</Field>
				<Field>
					<FieldLabel htmlFor="new-password">New password</FieldLabel>
					<Input
						id="new-password"
						type="password"
						autoComplete="new-password"
						minLength={PASSWORD_MIN_LENGTH}
						value={next}
						onChange={(event) => setNext(event.target.value)}
					/>
					<FieldDescription>At least {PASSWORD_MIN_LENGTH} characters.</FieldDescription>
				</Field>
				<AuthFormError error={change.error} />
			</FieldGroup>
		</SheetDialog>
	);
}
