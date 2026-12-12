import { createFileRoute, redirect } from "@tanstack/react-router";
import { NoTeams, RouteError, RoutePending } from "#/components/shell/route-states.tsx";
import { isSignInRequired } from "#/lib/queries/auth.ts";
import { whoamiQueryOptions } from "#/lib/queries/whoami.ts";

/* `/` opens the user's team (everyone belongs to one). With built-in
   sign-in and no session, the sign-in page. */
export const Route = createFileRoute("/")({
	loader: async ({ context }) => {
		const { team } = await context.queryClient.ensureQueryData(whoamiQueryOptions()).catch((error) => {
			if (isSignInRequired(error))
				throw redirect({ to: "/sign-in", search: { next: undefined }, replace: true });
			throw error;
		});
		throw redirect({ to: "/t/$teamSlug", params: { teamSlug: team.slug }, replace: true });
	},
	pendingComponent: RoutePending,
	errorComponent: RouteError,
	component: NoTeams,
});
