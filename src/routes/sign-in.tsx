import { createFileRoute, redirect } from "@tanstack/react-router";
import { SignInPage } from "#/components/auth/sign-in-page.tsx";
import { RouteError, RoutePending } from "#/components/shell/route-states.tsx";
import { authConfigQueryOptions } from "#/lib/queries/auth.ts";

/* /sign-in: built-in sign-in only. An instance nobody has claimed goes to
   /setup; a Cloudflare Access deployment has no sign-in page of its own. */
export const Route = createFileRoute("/sign-in")({
	validateSearch: (search: Record<string, unknown>): { next: string | undefined } => ({
		next: typeof search.next === "string" && search.next ? search.next : undefined,
	}),
	beforeLoad: async ({ context }) => {
		const config = await context.queryClient.ensureQueryData(authConfigQueryOptions());
		if (config.mode === "access") throw redirect({ to: "/", replace: true });
		if (config.setupRequired) throw redirect({ to: "/setup", replace: true });
	},
	pendingComponent: RoutePending,
	errorComponent: RouteError,
	component: function SignInRoute() {
		const { next } = Route.useSearch();
		return <SignInPage next={next} />;
	},
});
