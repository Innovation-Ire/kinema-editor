import { useRef, useState } from "react";
import { Button } from "#/components/ui/button.tsx";
import {
	canCreateEditorExport,
	type EditorExportFormat,
	type EditorJob,
	type EditorPreflight,
	type EditorRevision,
	type EditorSession,
	editorApi,
	editorPath,
	useEditorCommand,
} from "#/lib/queries/editor.ts";
import { EditorCheck, EditorError, EditorSelect, editorBytes } from "./editor-controls.tsx";

export function EditorExport({
	session,
	sequenceId,
	revision,
}: {
	session: EditorSession;
	sequenceId: string;
	revision: EditorRevision;
}) {
	const [format, setFormat] = useState<EditorExportFormat>("mp4");
	const [preflight, setPreflight] = useState<EditorPreflight | null>(null);
	const [consent, setConsent] = useState(false);
	const [accepted, setAccepted] = useState<string[]>([]);
	const [checking, setChecking] = useState(false);
	const [error, setError] = useState<unknown>(null);
	const [queued, setQueued] = useState(false);
	const generation = useRef(0);
	const key = useRef(crypto.randomUUID());
	const command = useEditorCommand<EditorJob>(session);
	const path = `${editorPath("sequences", sequenceId)}/exports`;
	return (
		<section className="space-y-4" aria-label="Export saved revision">
			<h2 className="text-regular font-semibold">Export {revision.name}</h2>
			<EditorSelect
				label="Format"
				value={format}
				options={[
					{ value: "mp4", label: "MP4" },
					{ value: "otio", label: "Editable timeline · OTIO" },
					{ value: "portable", label: "Portable timeline with originals" },
				]}
				onChange={(value) => {
					generation.current++;
					setFormat(value as EditorExportFormat);
					setPreflight(null);
					setConsent(false);
					setAccepted([]);
					setQueued(false);
					key.current = crypto.randomUUID();
				}}
			/>
			<p className="text-small text-muted-foreground">
				Exports use this saved revision even if a new cut publishes. Timeline handoff is one-way; edits in
				another app do not change Kinema.
			</p>
			{format === "otio" && (
				<p className="text-small text-muted-foreground">
					Timeline only. The receiving editor must already have the originals and relink them.
				</p>
			)}
			{format === "portable" && (
				<EditorCheck checked={consent} onChange={setConsent}>
					Include full original files, including unused footage and audio. I have permission to download and
					share every included original.
				</EditorCheck>
			)}
			<Button
				type="button"
				disabled={checking}
				onClick={async () => {
					const current = ++generation.current;
					setChecking(true);
					setError(null);
					setPreflight(null);
					setAccepted([]);
					try {
						const result = await editorApi<EditorPreflight>(`${path}/preflight`, {
							session,
							body: { revisionId: revision.id, format },
						});
						if (generation.current === current) setPreflight(result);
					} catch (error) {
						if (generation.current === current) setError(error);
					} finally {
						setChecking(false);
					}
				}}
			>
				{checking ? "Checking originals…" : "Check export"}
			</Button>
			{preflight && (
				<div className="space-y-3 rounded-lg bg-inset p-4">
					<p className="text-small">Estimated size: {editorBytes(preflight.totalBytes)}</p>
					{preflight.blockers.map((blocker) => (
						<p key={blocker} role="alert" className="text-small text-destructive-ink">
							{blocker}
						</p>
					))}
					{preflight.warnings.map((warning) =>
						warning.requiresAcceptance ? (
							<EditorCheck
								key={warning.id}
								checked={accepted.includes(warning.id)}
								onChange={(checked) =>
									setAccepted((values) =>
										checked ? [...values, warning.id] : values.filter((value) => value !== warning.id),
									)
								}
							>
								{warning.message} I accept this omission.
							</EditorCheck>
						) : (
							<p key={warning.id} className="text-small text-muted-foreground">
								{warning.message}
							</p>
						),
					)}
					{preflight.compatibility.map((item) => (
						<p key={item} className="text-small text-muted-foreground">
							{item}
						</p>
					))}
					<Button
						type="button"
						disabled={
							queued ||
							command.isPending ||
							preflight.revisionId !== revision.id ||
							preflight.format !== format ||
							!canCreateEditorExport(preflight, consent, accepted)
						}
						onClick={() =>
							command.mutate(
								{
									path,
									body: {
										revisionId: revision.id,
										format,
										preflightId: preflight.id,
										fullOriginalConsent: consent,
										acceptedWarnings: accepted,
										idempotencyKey: key.current,
									},
								},
								{ onSuccess: () => setQueued(true) },
							)
						}
					>
						{queued ? "Export queued" : "Create export"}
					</Button>
				</div>
			)}
			{queued && (
				<output className="text-small text-muted-foreground">
					The host is preparing your export. Its authenticated download will appear in Jobs.
				</output>
			)}
			<EditorError error={error || command.error} />
		</section>
	);
}
