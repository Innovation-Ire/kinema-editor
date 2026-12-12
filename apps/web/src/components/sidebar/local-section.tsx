import { Link, useLocation, useNavigate, useParams } from "@tanstack/react-router";
import { FolderOpenIcon, HardDrivesIcon, WarningCircleIcon } from "#/components/icons/icons.tsx";
import { CardOffloadPrompt } from "#/components/local/card-offload-dialog.tsx";
import { CardOffloadRows } from "#/components/local/card-offload-jobs.tsx";
import { localVideoPath, localWorkspacePath } from "#/components/local/local-paths.ts";
import { SidebarSection } from "#/components/molecules/sidebar-section.tsx";
import { SIDEBAR_GLYPH, SIDEBAR_ROW, SIDEBAR_ROW_ACTIVE } from "#/components/shell/sidebar-chrome.ts";
import { toastApiError } from "#/lib/api-errors.ts";
import { useRegisterCommands } from "#/lib/commands.ts";
import { cardOffloadBridge } from "#/lib/queries/card-offload.ts";
import { desktopBridge, useLocalWorkspaces, useOpenWorkspace, usePresenter } from "#/lib/queries/local.ts";
import { cn } from "#/lib/utils.ts";

/* The sidebar's Local section, under Collections: Kinema Desktop only. One 32px row
   per open workspace (a folder on this Mac the app watches) with its video
   count, or a warning glyph when its config is broken or files went
   missing; + opens another with the native picker. The section shows even
   with no workspace yet, since + is how the first one opens. In a browser
   there is no bridge and it renders nothing.

   The always-mounted copy (no onNavigate; the phone sheet mounts a second)
   also answers the presenter: an agent's “show this” opens the local video
   at its time. */
export function LocalSection({ collapsed, onNavigate }: { collapsed: boolean; onNavigate?: () => void }) {
	if (!desktopBridge()) return null;
	return <LocalSectionBody collapsed={collapsed} onNavigate={onNavigate} />;
}

function LocalSectionBody({ collapsed, onNavigate }: { collapsed: boolean; onNavigate?: () => void }) {
	const teamSlug = useParams({ strict: false, select: (params) => params.teamSlug }) ?? "";
	const pathname = useLocation({ select: (location) => location.pathname });
	const navigate = useNavigate();
	const workspaces = useLocalWorkspaces();
	const open = useOpenWorkspace();
	const primary = onNavigate === undefined;
	const offload = cardOffloadBridge() !== null;

	const openFolder = () =>
		open.mutate(undefined, {
			onSuccess: (workspace) => {
				if (workspace) void navigate({ to: localWorkspacePath(teamSlug, workspace.id) });
			},
			onError: (error) => toastApiError("Couldn’t open the folder", error),
		});

	usePresenter((event) => {
		if (!primary || !teamSlug) return;
		void navigate({ to: localVideoPath(teamSlug, event.videoId, event.t ?? event.range?.start ?? null) });
	});

	useRegisterCommands(
		"Local",
		[
			{
				id: "local.open",
				label: "Open a local folder…",
				icon: <FolderOpenIcon />,
				keywords: ["workspace", "desktop", "mac", "finder"],
				disabled: !primary,
				run: openFolder,
			},
			...(workspaces.data ?? []).map((workspace) => ({
				id: `local.go.${workspace.id}`,
				label: `Go to ${workspace.name}`,
				icon: <HardDrivesIcon />,
				keywords: ["local", "workspace"],
				disabled: !primary,
				run: () => void navigate({ to: localWorkspacePath(teamSlug, workspace.id) }),
			})),
		],
		{ scope: "global" },
	);

	const prompt = primary && offload ? <CardOffloadPrompt /> : null;
	if (collapsed) return prompt;
	return (
		<>
			{prompt}
			<SidebarSection id="local" title="Local" add={{ label: "Open a local folder", onClick: openFolder }}>
				{(workspaces.data ?? []).map((workspace) => {
					const href = localWorkspacePath(teamSlug, workspace.id);
					const active = pathname === href;
					const trouble = workspace.configError !== null || workspace.missingCount > 0;
					return (
						<Link
							key={workspace.id}
							to={href}
							aria-current={active ? "page" : undefined}
							title={workspace.root}
							onClick={onNavigate}
							className={cn(
								SIDEBAR_ROW,
								"outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus-ring",
								active && SIDEBAR_ROW_ACTIVE,
							)}
						>
							<HardDrivesIcon className={cn(SIDEBAR_GLYPH, "text-muted-foreground")} />
							<span className="min-w-0 flex-1 truncate">{workspace.name}</span>
							{trouble ? (
								<WarningCircleIcon
									role="img"
									aria-label={workspace.configError ? "Config error" : `${workspace.missingCount} missing`}
									className="size-4 shrink-0 text-(--status-waiting)"
								/>
							) : workspace.videoCount > 0 ? (
								<span className="shrink-0 text-micro text-muted-foreground tabular-nums">
									{workspace.videoCount}
								</span>
							) : null}
						</Link>
					);
				})}
				{offload ? <CardOffloadRows teamSlug={teamSlug} /> : null}
			</SidebarSection>
		</>
	);
}
