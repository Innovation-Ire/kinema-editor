import { useState } from "react";
import { Button } from "#/components/ui/button.tsx";
import {
	type EditorAuthorization,
	type EditorModel,
	type EditorSession,
	useEditorCommand,
} from "#/lib/queries/editor.ts";
import { EditorCheck, EditorError } from "./editor-controls.tsx";

export function ModelConnection({ session, model }: { session: EditorSession; model: EditorModel }) {
	const owner = session.user?.role === "owner";
	const connected = model.status === "connected";
	const [background, setBackground] = useState(false);
	const command = useEditorCommand<EditorAuthorization>(session);
	const testing = command.isPending && command.variables?.path === "/model/verify";
	return (
		<section className="space-y-3">
			<div className="flex flex-wrap items-center justify-between gap-2">
				<h2 className="text-regular font-semibold">ChatGPT</h2>
				<span className="text-small text-muted-foreground">
					{connected
						? model.verifiedAt
							? `${model.model} · ${model.reasoning}`
							: "Connected"
						: "Disconnected"}
				</span>
			</div>
			{owner && (
				<>
					<EditorCheck
						checked={connected ? model.backgroundAuthorized : background}
						onChange={(authorized) =>
							connected
								? command.mutate({ path: "/model/background", body: { authorized } })
								: setBackground(authorized)
						}
						disabled={command.isPending}
					>
						Keep working when I close Kinema
					</EditorCheck>
					<div className="flex flex-wrap gap-2">
						{connected ? (
							<>
								<Button
									type="button"
									variant={model.verifiedAt ? "secondary" : "primary"}
									disabled={command.isPending}
									onClick={() => command.mutate({ path: "/model/verify", body: {} })}
								>
									{testing ? "Testing…" : "Test model"}
								</Button>
								<Button
									type="button"
									variant="ghost"
									disabled={command.isPending}
									onClick={() =>
										command.mutate(
											{ path: "/model/disconnect", body: {} },
											{ onSuccess: () => setBackground(false) },
										)
									}
								>
									Disconnect
								</Button>
							</>
						) : (
							<Button
								type="button"
								variant="primary"
								disabled={command.isPending || !background}
								onClick={() =>
									command.mutate({ path: "/model/connect", body: { backgroundAuthorized: background } })
								}
							>
								Sign in with ChatGPT
							</Button>
						)}
					</div>
					{command.data?.instructions && !(connected && command.variables?.path === "/model/connect") && (
						<output className="block text-small">{command.data.instructions}</output>
					)}
					{model.message && (
						<details className="text-small text-muted-foreground">
							<summary className="cursor-pointer">Host sign-in details</summary>
							{model.message}
						</details>
					)}
					<EditorError error={command.error} />
				</>
			)}
		</section>
	);
}
