import { createFileRoute, redirect } from "@tanstack/react-router";
import { SetupPage } from "#/components/auth/setup-page.tsx";
import { RouteError, RoutePending } from "#/components/shell/route-states.tsx";
import { authConfigQueryOptions } from "#/lib/queries/auth.ts";

/* /setup: "Set up Kinema", only while nobody has claimed this instance. */
export const Route = createFileRoute("/setup")({
	loader: async ({ context }) => {
		const config = await context.queryClient.ensureQueryData(authConfigQueryOptions());
		if (config.mode === "access") throw redirect({ to: "/", replace: true });
		if (!config.setupRequired) throw redirect({ to: "/sign-in", search: { next: undefined }, replace: true });
		return config;
	},
	pendingComponent: RoutePending,
	errorComponent: RouteError,
	component: function SetupRoute() {
		const config = Route.useLoaderData();
		return <SetupPage tokenConfigured={config.setupTokenConfigured} />;
	},
});
