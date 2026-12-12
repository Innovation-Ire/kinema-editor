import { Link, useLocation, useParams } from "@tanstack/react-router";
import { useState } from "react";
import {
	type CollectionDraft,
	CreateCollectionDialog,
	collectionPath,
} from "#/components/collections/collection-dialogs.tsx";
import { PlusIcon, StackIcon } from "#/components/icons/icons.tsx";
import { SidebarSection } from "#/components/molecules/sidebar-section.tsx";
import { SIDEBAR_GLYPH, SIDEBAR_ROW, SIDEBAR_ROW_ACTIVE } from "#/components/shell/sidebar-chrome.ts";
import { useRegisterCommands } from "#/lib/commands.ts";
import { useCollections } from "#/lib/queries/collections.ts";
import { useCanEdit } from "#/lib/queries/whoami.ts";
import { cn } from "#/lib/utils.ts";

/* The sidebar's Collections section, under Folders: one 32px row per
   collection, StackIcon, its name, and a
   manual collection's count in text-micro at the end. + (on hover) makes
   one, as does ⌘K's "New collection…".

   The section shows only once there is a collection (principle 9: an
   empty section is hidden), and not in the rail, where Folders hides too.
   The phone sheet mounts a second copy; only the always-mounted one (no
   onNavigate) registers the ⌘K command. */
export function CollectionsSection({
	collapsed,
	onNavigate,
}: {
	collapsed: boolean;
	onNavigate?: () => void;
}) {
	const teamSlug = useParams({ strict: false, select: (params) => params.teamSlug }) ?? "";
	const pathname = useLocation({ select: (location) => location.pathname });
	const canEdit = useCanEdit();
	const collections = useCollections();
	const [draft, setDraft] = useState<CollectionDraft | null>(null);

	useRegisterCommands(
		"Collections",
		[
			{
				id: "collections.new",
				label: "New collection…",
				icon: <PlusIcon />,
				keywords: ["smart", "saved", "filter", "list"],
				disabled: !canEdit || onNavigate !== undefined,
				run: () => setDraft({ kind: "choose" }),
			},
		],
		{ scope: "global" },
	);

	const list = collections.data ?? [];
	return (
		<>
			{collapsed || list.length === 0 ? null : (
				<SidebarSection
					id="collections"
					title="Collections"
					add={canEdit ? { label: "New collection", onClick: () => setDraft({ kind: "choose" }) } : undefined}
				>
					{list.map((collection) => {
						const href = collectionPath(teamSlug, collection.id);
						const active = pathname === href;
						return (
							<Link
								key={collection.id}
								to={href}
								aria-current={active ? "page" : undefined}
								onClick={onNavigate}
								className={cn(
									SIDEBAR_ROW,
									"outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus-ring",
									active && SIDEBAR_ROW_ACTIVE,
								)}
							>
								<StackIcon className={cn(SIDEBAR_GLYPH, "text-muted-foreground")} />
								<span className="min-w-0 flex-1 truncate">{collection.name}</span>
								{collection.kind === "manual" && collection.videoCount ? (
									<span className="shrink-0 text-micro text-muted-foreground tabular-nums">
										{collection.videoCount}
									</span>
								) : null}
							</Link>
						);
					})}
				</SidebarSection>
			)}
			{draft ? (
				<CreateCollectionDialog teamSlug={teamSlug} draft={draft} onClose={() => setDraft(null)} />
			) : null}
		</>
	);
}
