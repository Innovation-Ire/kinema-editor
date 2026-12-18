import type { QueryClient } from "@tanstack/react-query";
import { createRootRouteWithContext, Outlet, redirect } from "@tanstack/react-router";
import { lazy, Suspense } from "react";
import { RouteError, RouteNotFound } from "#/components/shell/route-states.tsx";
import { Toaster } from "#/components/ui/sonner.tsx";
import { TooltipProvider } from "#/components/ui/tooltip-provider.tsx";
import { hostLoginDestination, hostSession, isStandalone } from "#/lib/standalone.ts";
import { ThemeProvider } from "#/lib/theme.tsx";

/* Dev only: candidate skins and icon sets. A dynamic import behind the DEV
   check, so the production build drops the module, its stylesheet and its
   imports (a static import kept skins.css in the production CSS). */
const SkinSwitcher = import.meta.env.DEV
	? lazy(() => import("#/components/dev/skin-switcher.tsx").then((m) => ({ default: m.SkinSwitcher })))
	: null;

export const Route = createRootRouteWithContext<{ queryClient: QueryClient }>()({
	beforeLoad: async ({ location }) => {
		if (!isStandalone() || location.pathname === "/editor") return;
		if (/^\/(sign-in|setup|invite)(\/|$)/.test(location.pathname)) {
			const next = new URLSearchParams(location.searchStr).get("next");
			throw redirect({ href: hostLoginDestination(next ?? "/editor"), replace: true });
		}
		if (!(await hostSession()).user)
			throw redirect({ href: hostLoginDestination(location.href), replace: true });
	},
	component: Root,
	errorComponent: RouteError,
	notFoundComponent: RouteNotFound,
});

function Root() {
	return (
		<ThemeProvider>
			<TooltipProvider>
				<Outlet />
				{/* Bottom-right, 16px in: each floating layer has one fixed home
				    (docs/design/principles.md, principle 11). The selection bar
				    is bottom-centre of the panel and uploads are a sidebar footer
				    row, so nothing else claims this corner. */}
				<Toaster position="bottom-right" offset={16} />
				{SkinSwitcher && (
					<Suspense fallback={null}>
						<SkinSwitcher />
					</Suspense>
				)}
			</TooltipProvider>
		</ThemeProvider>
	);
}
