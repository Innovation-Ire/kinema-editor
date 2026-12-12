import { createFileRoute } from "@tanstack/react-router";
import { SelectsPage } from "#/components/selects/selects-page.tsx";
import type { SelectFilters } from "#/lib/queries/selects.ts";
import type { SelectColor } from "#shared/schemas/selects.ts";

/* The team's selects (components/selects/selects-page.tsx). Filters live
   in the URL so a filtered list can be shared: ?tag=hero,wide (any of
   them), ?folder=<id> (that folder and below), ?by=<user id or me>,
   ?color=green. */
type SelectsSearch = { tag?: string; folder?: string; by?: string; color?: SelectColor };

/* The colours spelled out, not imported: shared/schemas/selects.ts
   builds its zod schemas when loaded, and this validation runs in the entry
   bundle. The Record type keeps the keys equal to SelectColor. */
const COLORS: Record<SelectColor, true> = {
	red: true,
	orange: true,
	yellow: true,
	green: true,
	cyan: true,
	blue: true,
	purple: true,
	pink: true,
};

const text = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : undefined);

export const Route = createFileRoute("/t/$teamSlug/selects/")({
	validateSearch: (search: Record<string, unknown>): SelectsSearch => ({
		tag: text(search.tag),
		folder: text(search.folder),
		by: text(search.by),
		color:
			typeof search.color === "string" && Object.hasOwn(COLORS, search.color)
				? (search.color as SelectColor)
				: undefined,
	}),
	component: SelectsRoute,
	staticData: { pageHeader: true },
});

function SelectsRoute() {
	const { teamSlug } = Route.useParams();
	const search = Route.useSearch();
	const navigate = Route.useNavigate();
	const filters: SelectFilters = {
		tag: search.tag,
		folder: search.folder,
		createdBy: search.by,
		color: search.color,
	};
	return (
		<SelectsPage
			teamSlug={teamSlug}
			filters={filters}
			onFiltersChange={(next) =>
				void navigate({
					search: { tag: next.tag, folder: next.folder, by: next.createdBy, color: next.color },
					replace: true,
				})
			}
		/>
	);
}
