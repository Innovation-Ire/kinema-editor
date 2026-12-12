import { createFileRoute, Outlet } from "@tanstack/react-router";
import { useWhoAmI } from "#/lib/queries/whoami.ts";

/* Settings' frame. Each page renders SettingsPage (components/settings/
   settings-page.tsx): the header, the section rail and the page's column
   at the reading width. Here: the signed-in user every page reads. ⌘K's
   list of settings pages is registered by the shell, so it works anywhere. */
export const Route = createFileRoute("/t/$teamSlug/settings")({
	component: SettingsLayout,
	staticData: { pageHeader: true },
});

function SettingsLayout() {
	/* The team layout has loaded the user before this renders. */
	const me = useWhoAmI().data?.user;
	if (!me) return null;
	return <Outlet />;
}
