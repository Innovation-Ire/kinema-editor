import { createFileRoute, redirect } from "@tanstack/react-router";
import { InvitePage } from "#/components/auth/invite-page.tsx";
import { RouteError, RoutePending } from "#/components/shell/route-states.tsx";
import { authConfigQueryOptions } from "#/lib/queries/auth.ts";

/* /invite/:token: accept an invite link (built-in sign-in only). */
export const Route = createFileRoute("/invite/$token")({
	beforeLoad: async ({ context }) => {
		const config = await context.queryClient.ensureQueryData(authConfigQueryOptions());
		if (config.mode === "access") throw redirect({ to: "/", replace: true });
	},
	pendingComponent: RoutePending,
	errorComponent: RouteError,
	component: function InviteRoute() {
		const { token } = Route.useParams();
		return <InvitePage token={token} />;
	},
});
