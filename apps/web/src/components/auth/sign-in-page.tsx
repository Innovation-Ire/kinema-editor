import { type FormEvent, useState } from "react";
import { Button } from "#/components/ui/button.tsx";
import { Field, FieldGroup, FieldLabel } from "#/components/ui/field.tsx";
import { Input } from "#/components/ui/input.tsx";
import { enterApp, useSignIn } from "#/lib/queries/auth.ts";
import { AuthFormError, AuthPage } from "./auth-page.tsx";

/* /sign-in: email and password. Built-in sign-in only (the route sends
   Access deployments home). Errors stay generic ("Wrong email or
   password."): the server never says which one was wrong. */
export function SignInPage({ next }: { next: string | undefined }) {
	const signIn = useSignIn();
	const [email, setEmail] = useState("");
	const [password, setPassword] = useState("");
	const submit = (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		if (signIn.isPending) return;
		signIn.mutate({ email, password }, { onSuccess: () => enterApp(next) });
	};
	return (
		<AuthPage
			title="Sign in to Kinema"
			documentTitle="Sign in"
			footer="No account yet, or locked out? Ask an admin for an invite link."
		>
			<form onSubmit={submit} className="flex flex-col gap-6">
				<FieldGroup className="gap-4">
					<Field>
						<FieldLabel htmlFor="sign-in-email">Email</FieldLabel>
						<Input
							id="sign-in-email"
							type="email"
							autoComplete="username"
							required
							autoFocus
							visualSize="lg"
							value={email}
							onChange={(event) => setEmail(event.target.value)}
						/>
					</Field>
					<Field>
						<FieldLabel htmlFor="sign-in-password">Password</FieldLabel>
						<Input
							id="sign-in-password"
							type="password"
							autoComplete="current-password"
							required
							visualSize="lg"
							value={password}
							onChange={(event) => setPassword(event.target.value)}
						/>
					</Field>
				</FieldGroup>
				<AuthFormError error={signIn.error} />
				<Button type="submit" variant="primary" size="lg" disabled={signIn.isPending}>
					{signIn.isPending ? "Signing in…" : "Sign in"}
				</Button>
			</form>
		</AuthPage>
	);
}
