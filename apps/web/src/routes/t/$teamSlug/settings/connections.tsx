import { useQuery } from "@tanstack/react-query";
import { createFileRoute, notFound } from "@tanstack/react-router";
import { ModelConnection } from "#/components/editor/editor-connections.tsx";
import { EditorError } from "#/components/editor/editor-controls.tsx";
import { DriveProjects } from "#/components/editor/project-drive.tsx";
import { AdminOnlyPanel, SettingsPage } from "#/components/settings/settings-page.tsx";
import { Section } from "#/components/settings/settings-section.tsx";
import { type EditorModel, editorApi, editorKey, useEditorSession } from "#/lib/queries/editor.ts";
import { isStandalone } from "#/lib/standalone.ts";

export const Route = createFileRoute("/t/$teamSlug/settings/connections")({
	beforeLoad: () => {
		if (!isStandalone()) throw notFound();
	},
	component: ConnectionsPage,
});

function ConnectionsPage() {
	const { teamSlug } = Route.useParams();
	const session = useEditorSession();
	const model = useQuery({
		queryKey: [...(session.data ? editorKey(session.data) : ["editor"]), "model"],
		queryFn: ({ signal }) => editorApi<EditorModel>("/model", { signal }),
		enabled: session.data?.user?.role === "owner",
		retry: false,
		refetchInterval: (query) => (query.state.data?.status === "disconnected" ? 5000 : false),
	});
	return (
		<SettingsPage section="connections" teamSlug={teamSlug}>
			<EditorError error={session.error} />
			{session.isPending && <output>Loading connections…</output>}
			{session.data &&
				(session.data.user?.role === "owner" ? (
					<>
						<EditorError error={model.error} />
						{model.data && <ModelConnection session={session.data} model={model.data} />}
						<Section title="Google Drive">
							<DriveProjects session={session.data} />
						</Section>
					</>
				) : (
					<AdminOnlyPanel what="connections" />
				))}
		</SettingsPage>
	);
}
