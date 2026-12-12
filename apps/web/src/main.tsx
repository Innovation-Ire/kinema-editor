import { MutationCache, QueryCache, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createRouter, RouterProvider } from "@tanstack/react-router";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { toast } from "sonner";
import { loadPlayerSurface } from "#/components/video/player-chunk.ts";
import { afterLoad } from "#/lib/after-load.ts";
import { isStaleWrite } from "#/lib/api.ts";
import { goToSignIn, isSignInRequired } from "#/lib/queries/auth.ts";
import { routeTree } from "./routeTree.gen.ts";
import "./styles.css";

/* A PATCH sent with an old etag (If-Match) comes back 412: someone else
   changed the thing first. The mutation has already rolled its optimistic
   edit back; refetch so the page shows their change, and say so once,
   whichever mutation it was (lib/api-errors.ts leaves 412s to this). */
const STALE_TOAST_ID = "stale-write";
const queryClient: QueryClient = new QueryClient({
	defaultOptions: {
		queries: {
			staleTime: 30_000,
			refetchOnWindowFocus: true,
			/* One retry, except for "sign in" (retrying can't help). */
			retry: (failures, error) => failures < 1 && !isSignInRequired(error),
		},
	},
	/* Built-in sign-in: any request answered "sign in" (no session, or it
	   ended) takes the tab to the sign-in page. Never under Access. */
	queryCache: new QueryCache({
		onError: (error) => {
			if (isSignInRequired(error)) goToSignIn();
		},
	}),
	mutationCache: new MutationCache({
		onError: (error) => {
			if (isSignInRequired(error)) goToSignIn();
			if (!isStaleWrite(error)) return;
			void queryClient.invalidateQueries();
			toast.warning("This changed elsewhere", {
				id: STALE_TOAST_ID,
				description:
					"Someone else edited it while you had it open. Refresh to see their change, then try again.",
				action: { label: "Refresh", onClick: () => void queryClient.refetchQueries({ type: "active" }) },
			});
		},
	}),
});

const router = createRouter({ routeTree, context: { queryClient }, defaultPreload: "intent" });

declare module "@tanstack/react-router" {
	interface Register {
		router: typeof router;
	}
}

/* Kinema Desktop draws the macOS window buttons over the page (hiddenInset
   title bar). Mark the document so the shell can leave them a draggable
   strip; apps/desktop/src/main/window.ts sets data-fullscreen while they're
   hidden. */
if ((window as { kinemaDesktop?: { version?: unknown } }).kinemaDesktop?.version === 1) {
	document.documentElement.dataset.desktop = "";
}

/* Almost every visit opens a video, so once the first page has loaded and
   the main thread is idle, fetch the video page's chunk and the player's.
   The first open then waits only on its data. Only on a fast connection
   (4G or better, or a browser that doesn't say) without Save-Data: on a
   slow one these bytes would hold up the page's own pictures. */
const connection = (navigator as { connection?: { saveData?: boolean; effectiveType?: string } }).connection;
if (!connection?.saveData && (connection?.effectiveType ?? "4g") === "4g") {
	const warm = () => {
		void router.loadRouteChunk(router.routesById["/t/$teamSlug/v/$videoId/"]);
		void loadPlayerSurface();
	};
	afterLoad(warm, () => queryClient.isFetching() > 0);
}

const root = document.getElementById("root");
if (!root) throw new Error("missing #root");
createRoot(root).render(
	<StrictMode>
		<QueryClientProvider client={queryClient}>
			<RouterProvider router={router} />
		</QueryClientProvider>
	</StrictMode>,
);
