import { useState } from "react";
import { Button } from "#/components/ui/button.tsx";
import {
	type EditorAuthorization,
	type EditorSequence,
	type EditorSession,
	useEditorCommand,
} from "#/lib/queries/editor.ts";
import { EditorCheck, EditorError } from "./editor-controls.tsx";
import { ProjectDrive } from "./project-drive.tsx";

export function EditorConnections({
	session,
	sequence,
}: {
	session: EditorSession;
	sequence: EditorSequence;
}) {
	const { model } = sequence;
	const owner = session.user?.role === "owner";
	const [background, setBackground] = useState(model.backgroundAuthorized);
	const command = useEditorCommand<EditorAuthorization>(session);
	const [instructions, setInstructions] = useState<string>();
	const run = (path: string, body: unknown = {}) =>
		command.mutate(
			{ path, body },
			{
				onSuccess: (result) => {
					setInstructions(result?.instructions);
					if (result?.authorizationUrl) {
						const url = new URL(result.authorizationUrl, window.location.origin);
						if (url.protocol === "https:" || url.origin === window.location.origin)
							window.location.assign(url.href);
					}
				},
			},
		);
	return (
		<div className="space-y-6">
			<section className="space-y-3">
				<h2 className="text-regular font-semibold">Host model connection</h2>
				<p className="text-small">
					{model.status} ·{" "}
					{model.verifiedAt && model.model
						? `${model.model} · ${model.reasoning ?? "Default reasoning"}`
						: "Model capability not verified"}
				</p>
				<p className="text-small text-muted-foreground">
					Astra High is available only after this account completes a verification turn. Kinema never silently
					switches model or billing method. Local review and export do not require a model.
				</p>
				{instructions && <output className="block whitespace-pre-wrap text-small">{instructions}</output>}
				{model.message && <output className="text-small text-muted-foreground">{model.message}</output>}
				<EditorCheck checked={background} onChange={setBackground} disabled={!owner}>
					Allow the host to finish submitted requests after this device disconnects.
				</EditorCheck>
				{owner && (
					<div className="flex flex-wrap gap-2">
						<Button
							type="button"
							disabled={command.isPending || !background}
							onClick={() => run("/model/connect", { backgroundAuthorized: background })}
						>
							Sign in with ChatGPT
						</Button>
						<Button
							type="button"
							disabled={command.isPending || model.status !== "connected"}
							onClick={() => run("/model/verify")}
						>
							Verify model access
						</Button>
						<Button
							type="button"
							disabled={command.isPending}
							onClick={() => run("/model/background", { authorized: background })}
						>
							Save background permission
						</Button>
						{model.status !== "disconnected" && (
							<Button type="button" disabled={command.isPending} onClick={() => run("/model/disconnect")}>
								Disconnect model
							</Button>
						)}
					</div>
				)}
			</section>
			{owner && (
				<section className="space-y-3 border-t border-border pt-4">
					<h2 className="text-regular font-semibold">Google Drive footage</h2>
					<ProjectDrive session={session} projectId={sequence.projectId} />
				</section>
			)}
			<EditorError error={command.error} />
		</div>
	);
}
