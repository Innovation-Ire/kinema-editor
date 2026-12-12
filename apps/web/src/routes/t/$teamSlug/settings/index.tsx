import { createFileRoute, Navigate, redirect } from "@tanstack/react-router";
import { useSyncExternalStore } from "react";
import { PageBody } from "#/components/molecules/page-body.tsx";
import { PageHeader } from "#/components/molecules/page-header.tsx";
import { SettingsRail } from "#/components/molecules/settings-rail.tsx";
import { settingsRailGroups } from "#/components/settings/settings-sections.tsx";
import { useWhoAmI } from "#/lib/queries/whoami.ts";
import { useDocumentTitle } from "#/lib/use-document-title.ts";

/* /settings. Where the rail fits beside a page (lg, 1024px and up) it is
   General, with the rail beside it. Narrower (phones, and tablets next to
   the sidebar) it is the rail as a page: the settings pages in their
   groups, each page leading back here through ‹ or its Settings crumb. */
const RAIL_QUERY = "(min-width: 1024px)";

function railQuery() {
	return typeof window === "undefined" || typeof window.matchMedia !== "function"
		? null
		: window.matchMedia(RAIL_QUERY);
}
function readRailFits() {
	return railQuery()?.matches ?? true;
}
function subscribe(onChange: () => void) {
	const query = railQuery();
	query?.addEventListener("change", onChange);
	return () => query?.removeEventListener("change", onChange);
}

export const Route = createFileRoute("/t/$teamSlug/settings/")({
	beforeLoad: ({ params }) => {
		if (readRailFits()) throw redirect({ to: "/t/$teamSlug/settings/general", params, replace: true });
	},
	component: SettingsIndex,
});

function SettingsIndex() {
	const { teamSlug } = Route.useParams();
	const me = useWhoAmI().data?.user;
	const railFits = useSyncExternalStore(subscribe, readRailFits, () => true);
	useDocumentTitle("Settings");
	/* Widened until the rail fits while on the list. */
	if (railFits) return <Navigate to="/t/$teamSlug/settings/general" params={{ teamSlug }} replace />;
	return (
		<>
			<PageHeader title="Settings" phoneBack={false} />
			<PageBody width="reading">
				<SettingsRail
					variant="list"
					groups={settingsRailGroups(teamSlug, me?.role === "admin")}
					current={null}
				/>
			</PageBody>
		</>
	);
}
