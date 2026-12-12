import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { type FormEvent, useState } from "react";
import { ROLE_LABEL } from "#/components/settings/members-page.tsx";
import { RoutePending } from "#/components/shell/route-states.tsx";
import { Button } from "#/components/ui/button.tsx";
import { Field, FieldDescription, FieldGroup, FieldLabel } from "#/components/ui/field.tsx";
import { Input } from "#/components/ui/input.tsx";
import { ApiRequestError } from "#/lib/api.ts";
import { enterApp, invitePreviewQueryOptions, useAcceptInvite } from "#/lib/queries/auth.ts";
import { PASSWORD_MIN_LENGTH } from "#shared/auth.ts";
import { AuthFormError, AuthPage } from "./auth-page.tsx";

/* /invite/:token: someone opening an invite link sets their name and
   password and is signed in. A pinned invite shows its email, read-only. */
export function InvitePage({ token }: { token: string }) {
	const preview = useQuery(invitePreviewQueryOptions(token));
	if (preview.isPending) return <RoutePending />;
	if (preview.isError) {
		const reason =
			preview.error instanceof ApiRequestError && preview.error.status < 500
				? preview.error.message
				: "Couldn’t check this invite. Try again in a moment.";
		return (
			<AuthPage
				title="This invite doesn’t work"
				documentTitle="Invite"
				description={`${reason} Ask an admin for a new link.`}
			>
				<Button variant="secondary" size="lg" render={<Link to="/sign-in" search={{ next: undefined }} />}>
					Go to sign in
				</Button>
			</AuthPage>
		);
	}
	const invite = preview.data;
	return (
		<AuthPage
			title={`Join ${invite.teamName} on Kinema`}
			documentTitle="Join Kinema"
			description={`You’re invited as ${ROLE_LABEL[invite.role].toLowerCase() === "admin" ? "an admin" : `a ${ROLE_LABEL[invite.role].toLowerCase()}`}. Choose a password to finish.`}
			footer={
				<>
					Already have an account?{" "}
					<Button variant="link" size="inline" render={<Link to="/sign-in" search={{ next: undefined }} />}>
						Sign in
					</Button>
				</>
			}
		>
			<AcceptForm token={token} pinnedEmail={invite.email} />
		</AuthPage>
	);
}

function AcceptForm({ token, pinnedEmail }: { token: string; pinnedEmail: string | null }) {
	const accept = useAcceptInvite(token);
	const [email, setEmail] = useState(pinnedEmail ?? "");
	const [name, setName] = useState("");
	const [password, setPassword] = useState("");
	const submit = (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		if (accept.isPending) return;
		accept.mutate({ ...(pinnedEmail ? {} : { email }), name, password }, { onSuccess: () => enterApp("/") });
	};
	return (
		<form onSubmit={submit} className="flex flex-col gap-6">
			<FieldGroup className="gap-4">
				<Field>
					<FieldLabel htmlFor="invite-email">Email</FieldLabel>
					<Input
						id="invite-email"
						type="email"
						autoComplete="username"
						required
						readOnly={pinnedEmail !== null}
						autoFocus={pinnedEmail === null}
						visualSize="lg"
						value={email}
						onChange={(event) => setEmail(event.target.value)}
					/>
					{pinnedEmail ? <FieldDescription>This invite is for this address.</FieldDescription> : null}
				</Field>
				<Field>
					<FieldLabel htmlFor="invite-name">Your name</FieldLabel>
					<Input
						id="invite-name"
						autoComplete="name"
						required
						autoFocus={pinnedEmail !== null}
						visualSize="lg"
						value={name}
						onChange={(event) => setName(event.target.value)}
					/>
				</Field>
				<Field>
					<FieldLabel htmlFor="invite-password">Password</FieldLabel>
					<Input
						id="invite-password"
						type="password"
						autoComplete="new-password"
						required
						minLength={PASSWORD_MIN_LENGTH}
						visualSize="lg"
						value={password}
						onChange={(event) => setPassword(event.target.value)}
					/>
					<FieldDescription>At least {PASSWORD_MIN_LENGTH} characters.</FieldDescription>
				</Field>
			</FieldGroup>
			<AuthFormError error={accept.error} />
			<Button type="submit" variant="primary" size="lg" disabled={accept.isPending}>
				{accept.isPending ? "Joining…" : "Join Kinema"}
			</Button>
		</form>
	);
}
