import type { ReactNode } from "react";
import { LockSimpleIcon } from "#/components/icons/icons.tsx";
import { EmptyPanel } from "#/components/molecules/empty-panel.tsx";
import { PageBody } from "#/components/molecules/page-body.tsx";
import { type Crumb, PageHeader, type PageHeaderMenuItem } from "#/components/molecules/page-header.tsx";
import { SettingsRail } from "#/components/molecules/settings-rail.tsx";
import { settingsPath } from "#/components/shell/paths.ts";
import { useWhoAmI } from "#/lib/queries/whoami.ts";
import { useDocumentTitle } from "#/lib/use-document-title.ts";
import { type SettingsSectionId, settingsRailGroups, settingsSectionLabel } from "./settings-sections.tsx";

/* One settings page: the header (Settings / the page), the section rail on
   the left of the panel, and the page's column at the reading width. Every
   settings page renders through this, so the rail, the header and the
   column's left edge sit at the same pixels on every page.

   - The header names the page once; the column opens with the page's one
     description, then its sections.
   - `actions` is the page's create key (Create key, Add webhook), secondary.
   - `toolbar` (the audit log's filters) pins between the header and the
     column, inside the column, so the rail never moves.
   - Phones: no rail. ‹ goes back to /settings, which lists the pages. */
export function SettingsPage({
	section,
	teamSlug,
	title,
	crumbs,
	actions,
	menu,
	toolbar,
	description,
	children,
}: {
	section: SettingsSectionId;
	teamSlug: string;
	/* Defaults to the section's label; a detail page (one webhook) names
	   itself and passes its ancestors in `crumbs`. */
	title?: string | undefined;
	crumbs?: readonly Crumb[];
	actions?: ReactNode;
	menu?: readonly PageHeaderMenuItem[];
	toolbar?: ReactNode;
	description?: ReactNode;
	children: ReactNode;
}) {
	const me = useWhoAmI().data?.user;
	const label = settingsSectionLabel(section);
	const isDetail = crumbs !== undefined;
	const shownTitle = isDetail ? title : (title ?? label);
	useDocumentTitle(shownTitle ? (isDetail ? `${shownTitle} · ${label}` : label) : label);
	return (
		<>
			<PageHeader
				crumbs={[{ label: "Settings", to: settingsPath(teamSlug) }, ...(crumbs ?? [])]}
				title={shownTitle}
				actions={actions}
				menu={menu}
			/>
			<div className="flex min-h-0 flex-1">
				<SettingsRail
					groups={settingsRailGroups(teamSlug, me?.role === "admin")}
					current={section}
					className="max-lg:hidden"
				/>
				<div className="flex min-h-0 min-w-0 flex-1 flex-col">
					{toolbar}
					<PageBody width="reading">
						{description ? (
							<p className="text-small text-pretty text-muted-foreground">{description}</p>
						) : null}
						{children}
					</PageBody>
				</div>
			</div>
		</>
	);
}

/* An admin-only page opened by someone else (a shared link): the rail
   doesn't list it for them, and the column says why it's empty. */
export function AdminOnlyPanel({ what }: { what: string }) {
	return (
		<EmptyPanel
			icon={<LockSimpleIcon />}
			title="Only admins can see this"
			description={`Ask an admin if you need to change ${what}.`}
		/>
	);
}
