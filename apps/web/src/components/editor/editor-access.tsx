import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Button } from "#/components/ui/button.tsx";
import { type EditorSession, useEditorCommand } from "#/lib/queries/editor.ts";
import { isStandalone, safeHostDestination } from "#/lib/standalone.ts";
import { EditorError, EditorField } from "./editor-controls.tsx";

export function EditorAccess({ session }: { session: EditorSession }) {
	const command = useEditorCommand(session);
	const client = useQueryClient();
	const [name, setName] = useState("");
	const [email, setEmail] = useState("");
	const [deviceName, setDeviceName] = useState("");
	const [password, setPassword] = useState("");
	const [setupToken, setSetupToken] = useState("");
	const [server, setServer] = useState("");
	const [serverError, setServerError] = useState<Error | null>(null);
	return (
		<main className="mx-auto flex min-h-dvh w-full max-w-(--content-reading) flex-col justify-center gap-6 px-page-gutter py-10">
			<div className="space-y-2">
				<h1 className="text-title2 font-semibold">
					{session.setupRequired ? "Set up Kinema Editor" : "Sign in to Kinema Editor"}
				</h1>
				<p className="text-small text-muted-foreground">
					This device connects to {globalThis.location?.host}. A project link grants no access. Your model
					account stays on the host.
				</p>
			</div>
			<form
				className="flex flex-col gap-4"
				onSubmit={(event) => {
					event.preventDefault();
					command.mutate(
						{
							path: session.setupRequired ? "/setup" : "/sign-in",
							body: { email, name, password, deviceName, ...(session.setupRequired ? { setupToken } : {}) },
						},
						{
							onSuccess: () => {
								const next = new URLSearchParams(window.location.search).get("next");
								if (isStandalone() && next) window.location.assign(safeHostDestination(next));
								setPassword("");
								setSetupToken("");
								client.removeQueries({ queryKey: ["editor"] });
							},
						},
					);
				}}
			>
				<EditorField
					label="Owner name"
					autoComplete="name"
					required
					value={name}
					onChange={(event) => setName(event.target.value)}
				/>
				<EditorField
					label="Email"
					type="email"
					autoComplete="username"
					required
					value={email}
					onChange={(event) => setEmail(event.target.value)}
				/>
				<EditorField
					label="Device name"
					placeholder="My Mac or browser"
					required
					value={deviceName}
					onChange={(event) => setDeviceName(event.target.value)}
				/>
				<EditorField
					label="Password"
					type="password"
					minLength={session.setupRequired ? 12 : 1}
					autoComplete={session.setupRequired ? "new-password" : "current-password"}
					required
					value={password}
					onChange={(event) => setPassword(event.target.value)}
				/>
				{session.setupRequired && (
					<EditorField
						label="Host setup token"
						type="password"
						autoComplete="off"
						required
						value={setupToken}
						onChange={(event) => setSetupToken(event.target.value)}
					/>
				)}
				<EditorError error={command.error} />
				<Button type="submit" variant="primary" disabled={command.isPending}>
					{command.isPending ? "Connecting…" : session.setupRequired ? "Create owner" : "Sign in"}
				</Button>
			</form>
			<section className="space-y-4 border-t border-border pt-6">
				<h2 className="text-regular font-semibold">Connect to server</h2>
				<p className="text-small text-muted-foreground">
					Open your trusted HTTPS host and sign in there. Connecting starts no local database and shares no
					credentials between hosts.
				</p>
				<form
					className="flex flex-col gap-3"
					onSubmit={(event) => {
						event.preventDefault();
						try {
							const url = new URL(server);
							if (url.protocol !== "https:" || url.username || url.password)
								throw new Error("Enter a trusted HTTPS origin without credentials.");
							url.pathname = "/editor";
							url.search = "";
							url.hash = "";
							window.location.assign(url.href);
						} catch (error) {
							setServerError(error instanceof Error ? error : new Error("Invalid server address"));
						}
					}}
				>
					<EditorField
						label="Server URL"
						type="url"
						placeholder="https://kinema.example.com"
						required
						value={server}
						onChange={(event) => setServer(event.target.value)}
					/>
					<EditorError error={serverError} />
					<Button type="submit">Connect to server</Button>
				</form>
				<p className="text-small text-muted-foreground">
					To host on this Mac, launch the Kinema desktop host. Keep the host awake while background jobs run;
					closing a browser does not stop them.
				</p>
			</section>
		</main>
	);
}
