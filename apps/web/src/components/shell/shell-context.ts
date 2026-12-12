import { createContext, use } from "react";

/* What the shell offers the page inside it. On phones the shell has no bar
   of its own once a route renders PageHeader, so the header's ☰ key opens
   the shell's sidebar sheet through this. */
export type ShellContextValue = {
	openNavigation: () => void;
};

export const ShellContext = createContext<ShellContextValue | null>(null);

export function useShell() {
	return use(ShellContext);
}

/* Per-route options the shell reads from `staticData`:
   - pageHeader: the route renders molecules/page-header.tsx as its first
     child and molecules/page-body.tsx as its scroll container, so the shell
     drops its phone bar and its own scroller. Routes that haven't converted
     render exactly as before.
   - sidebar: "rail" collapses the sidebar to its rail on entry (video,
     compare), restored on the way out; the user's choice on such a page is
     remembered for that kind of page. */
declare module "@tanstack/react-router" {
	interface StaticDataRouteOption {
		pageHeader?: boolean;
		sidebar?: "rail";
	}
}
