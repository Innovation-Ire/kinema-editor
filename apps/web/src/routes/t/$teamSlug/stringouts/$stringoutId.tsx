import { createFileRoute } from "@tanstack/react-router";
import { StringoutPage } from "#/components/stringouts/stringout-page.tsx";
import { stringoutQueryOptions } from "#/lib/queries/stringouts.ts";

/* One stringout: play-through, notes and its ranges in order
   (components/stringouts/stringout-page.tsx). The loader starts the fetch
   without blocking; the page draws its own skeleton. */
export const Route = createFileRoute("/t/$teamSlug/stringouts/$stringoutId")({
	loader: ({ context, params }) => {
		void context.queryClient.prefetchQuery(stringoutQueryOptions(params.stringoutId));
	},
	component: StringoutRoute,
	staticData: { pageHeader: true },
});

function StringoutRoute() {
	const { teamSlug, stringoutId } = Route.useParams();
	return <StringoutPage key={stringoutId} teamSlug={teamSlug} stringoutId={stringoutId} />;
}
