import { FilmSlateIcon } from "@phosphor-icons/react";
import { createFileRoute, Link, Outlet } from "@tanstack/react-router";
import { AppShell } from "#/components/shell/app-shell.tsx";
import { PageError, PageState, RoutePending } from "#/components/shell/route-states.tsx";
import { Button } from "#/components/ui/button.tsx";
import { ApiRequestError } from "#/lib/api.ts";
import { isSignInRequired } from "#/lib/queries/auth.ts";
import { teamQueryOptions, useTeam } from "#/lib/queries/team.ts";
import { useWhoAmI, whoamiQueryOptions } from "#/lib/queries/whoami.ts";
import { useTeamRoom } from "#/lib/realtime/use-team-room.ts";
import { UploadQueueProvider } from "#/lib/upload/upload-queue-provider.tsx";
import { useDocumentTitle } from "#/lib/use-document-title.ts";

export const Route = createFileRoute("/t/$teamSlug")({
	/* Ask for the user and the team with the navigation, while this
	   layout's chunk is still loading, instead of after it renders (it
	   draws nothing until both arrive). Never blocks. */
	loader: ({ context }) => {
		void context.queryClient.prefetchQuery(whoamiQueryOptions());
		void context.queryClient.prefetchQuery(teamQueryOptions());
	},
	component: TeamLayout,
});

function TeamLayout() {
	const { teamSlug } = Route.useParams();
	const me = useWhoAmI();
	const team = useTeam();
	/* Live folder, video and member changes for the whole team. */
	useTeamRoom(team.data !== undefined);

	/* Everyone belongs to one team; a link to any other slug isn't theirs. */
	if (me.data && team.data && team.data.team.slug !== teamSlug) {
		return (
			<TeamUnavailable
				teamSlug={teamSlug}
				error={new ApiRequestError(404, "not_found", "Team not found")}
				retrying={false}
				onRetry={() => {}}
			/>
		);
	}
	if (me.data && team.data) {
		return (
			<AppShell team={team.data.team} user={me.data.user}>
				<UploadQueueProvider>
					<Outlet />
				</UploadQueueProvider>
			</AppShell>
		);
	}
	const error = me.error ?? team.error;
	/* Built-in sign-in with no session: main.tsx is already on its way to /sign-in. */
	if (error && isSignInRequired(error)) return <RoutePending />;
	if (error) {
		return (
			<TeamUnavailable
				teamSlug={teamSlug}
				error={error}
				retrying={me.isFetching || team.isFetching}
				onRetry={() => {
					if (me.error) void me.refetch();
					if (team.error) void team.refetch();
				}}
			/>
		);
	}
	return <RoutePending />;
}

/* The team couldn't load: not found (or not a member), or a failed request.
   Its own component so the tab title is set only here; the layout itself
   leaves the title to its pages. */
function TeamUnavailable({
	teamSlug,
	error,
	retrying,
	onRetry,
}: {
	teamSlug: string;
	error: Error;
	retrying: boolean;
	onRetry: () => void;
}) {
	const notFound = error instanceof ApiRequestError && (error.status === 404 || error.status === 403);
	useDocumentTitle(notFound ? "Team not found" : "Couldn’t load");
	return (
		<div className="flex min-h-dvh w-full flex-col bg-card">
			{notFound ? (
				<PageState
					icon={<FilmSlateIcon />}
					title="Team not found"
					description={`There’s no team at “${teamSlug}”, or you’re not a member of it.`}
					action={
						<Button variant="secondary" render={<Link to="/" />}>
							Go to your team
						</Button>
					}
				/>
			) : (
				<PageError error={error} retrying={retrying} onRetry={onRetry} />
			)}
		</div>
	);
}
