import { type FormEvent, useState } from "react";
import { ArrowClockwiseIcon } from "#/components/icons/icons.tsx";
import { Button } from "#/components/ui/button.tsx";
import { Field, FieldDescription, FieldGroup, FieldLabel } from "#/components/ui/field.tsx";
import { Input } from "#/components/ui/input.tsx";
import { enterApp, useSetup } from "#/lib/queries/auth.ts";
import { PASSWORD_MIN_LENGTH } from "#shared/auth.ts";
import { AuthFormError, AuthPage } from "./auth-page.tsx";

/* /setup: the first owner claims a new instance with the SETUP_TOKEN
   secret and becomes its admin. Shown only while nobody has (the route
   checks GET /auth/config). Without the secret set, it says how to set it. */
export function SetupPage({ tokenConfigured }: { tokenConfigured: boolean }) {
	if (!tokenConfigured) {
		return (
			<AuthPage
				title="Set up Kinema"
				documentTitle="Set up Kinema"
				description="Kinema needs a setup token before anyone can claim it."
			>
				<div className="flex flex-col gap-4 text-regular text-muted-foreground">
					<p>Pick a long random string, then set it as a secret on the Worker from the project folder:</p>
					<pre className="overflow-x-auto rounded-lg bg-inset px-3.5 py-3 font-mono text-small text-foreground">
						pnpm exec wrangler secret put SETUP_TOKEN
					</pre>
					<p>
						Running the legacy cloud app locally? Add{" "}
						<code className="font-mono text-small text-foreground">SETUP_TOKEN=…</code> to{" "}
						<code className="font-mono text-small text-foreground">.env.local</code> and restart{" "}
						<code className="font-mono text-small text-foreground">pnpm cloud:dev</code>. Then reload this
						page and enter it to create the first admin account.
					</p>
				</div>
				<Button variant="secondary" size="lg" onClick={() => window.location.reload()}>
					<ArrowClockwiseIcon />
					Reload
				</Button>
			</AuthPage>
		);
	}
	return <SetupForm />;
}

function SetupForm() {
	const setup = useSetup();
	const [token, setToken] = useState("");
	const [name, setName] = useState("");
	const [email, setEmail] = useState("");
	const [password, setPassword] = useState("");
	const submit = (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		if (setup.isPending) return;
		setup.mutate({ token, name, email, password }, { onSuccess: () => enterApp("/") });
	};
	return (
		<AuthPage
			title="Set up Kinema"
			documentTitle="Set up Kinema"
			description="Create the first account. It becomes the admin, who invites everyone else."
		>
			<form onSubmit={submit} className="flex flex-col gap-6">
				<FieldGroup className="gap-4">
					<Field>
						<FieldLabel htmlFor="setup-token">Setup token</FieldLabel>
						<Input
							id="setup-token"
							type="password"
							autoComplete="off"
							required
							autoFocus
							visualSize="lg"
							value={token}
							onChange={(event) => setToken(event.target.value)}
						/>
						<FieldDescription>The SETUP_TOKEN secret set on the Worker. It works once.</FieldDescription>
					</Field>
					<Field>
						<FieldLabel htmlFor="setup-name">Your name</FieldLabel>
						<Input
							id="setup-name"
							autoComplete="name"
							required
							visualSize="lg"
							value={name}
							onChange={(event) => setName(event.target.value)}
						/>
					</Field>
					<Field>
						<FieldLabel htmlFor="setup-email">Email</FieldLabel>
						<Input
							id="setup-email"
							type="email"
							autoComplete="username"
							required
							visualSize="lg"
							value={email}
							onChange={(event) => setEmail(event.target.value)}
						/>
					</Field>
					<Field>
						<FieldLabel htmlFor="setup-password">Password</FieldLabel>
						<Input
							id="setup-password"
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
				<AuthFormError error={setup.error} />
				<Button type="submit" variant="primary" size="lg" disabled={setup.isPending}>
					{setup.isPending ? "Creating…" : "Create admin account"}
				</Button>
			</form>
		</AuthPage>
	);
}
