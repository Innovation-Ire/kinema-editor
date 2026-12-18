import { useNavigate } from "@tanstack/react-router";
import type { ReactNode } from "react";
import {
	BellIcon,
	BookOpenIcon,
	GearIcon,
	HardDrivesIcon,
	KeyIcon,
	LinkIcon,
	ListBulletsIcon,
	ShieldCheckIcon,
	UsersIcon,
	WebhookIcon,
} from "#/components/icons/icons.tsx";
import type { SettingsRailGroup } from "#/components/molecules/settings-rail.tsx";
import { settingsPath } from "#/components/shell/paths.ts";
import { useRegisterCommands } from "#/lib/commands.ts";
import { isStandalone } from "#/lib/standalone.ts";

/* Every settings page, in the rail's order and groups. The rail, the phone
   list, the header's title and ⌘K all read this one table. */

export type SettingsSectionId =
	| "general"
	| "notifications"
	| "connections"
	| "members"
	| "storage"
	| "qc"
	| "api-keys"
	| "webhooks"
	| "audit"
	| "developers";

type SettingsSection = {
	id: SettingsSectionId;
	label: string;
	icon: ReactNode;
	adminOnly?: boolean;
	/* Extra words ⌘K matches. */
	keywords?: readonly string[];
};

const GROUPS: readonly { heading: string; sections: readonly SettingsSection[] }[] = [
	{
		heading: "Account",
		sections: [
			{ id: "general", label: "General", icon: <GearIcon />, keywords: ["profile", "theme", "appearance"] },
			...(isStandalone()
				? [
						{
							id: "connections" as const,
							label: "Connections",
							icon: <LinkIcon />,
							adminOnly: true,
							keywords: ["google", "drive", "folders", "chatgpt"],
						},
					]
				: []),
			{ id: "notifications", label: "Notifications", icon: <BellIcon />, keywords: ["desktop", "inbox"] },
		],
	},
	{
		heading: "Team",
		sections: [
			{ id: "members", label: "Members", icon: <UsersIcon />, keywords: ["roles", "people"] },
			{
				id: "storage",
				label: "Storage",
				icon: <HardDrivesIcon />,
				adminOnly: true,
				keywords: isStandalone() ? ["files", "usage"] : ["lifecycle", "infrequent access"],
			},
			{
				id: "qc",
				label: "Quality checks",
				icon: <ShieldCheckIcon />,
				adminOnly: true,
				keywords: ["qc", "loudness", "lufs"],
			},
		],
	},
	{
		heading: "Developers",
		sections: [
			{ id: "api-keys", label: "API keys", icon: <KeyIcon />, keywords: ["token"] },
			{ id: "webhooks", label: "Webhooks", icon: <WebhookIcon /> },
			{ id: "audit", label: "Audit log", icon: <ListBulletsIcon />, adminOnly: true },
			{ id: "developers", label: "Reference", icon: <BookOpenIcon />, keywords: ["api", "mcp", "cli"] },
		],
	},
];

const available = GROUPS.map((group) => ({
	...group,
	sections: group.sections.filter(
		(section) =>
			!isStandalone() || !["qc", "api-keys", "webhooks", "audit", "developers"].includes(section.id),
	),
})).filter((group) => group.sections.length);
const ALL = GROUPS.flatMap((group) => group.sections);

export function settingsSectionLabel(id: SettingsSectionId) {
	return ALL.find((section) => section.id === id)?.label ?? "Settings";
}

export function settingsSectionPath(teamSlug: string, id: SettingsSectionId) {
	return `${settingsPath(teamSlug)}/${id}`;
}

/* The page a pathname shows: /settings and /settings/general are General. */
export function settingsRailGroups(teamSlug: string, isAdmin: boolean): SettingsRailGroup[] {
	return available.map((group) => ({
		heading: group.heading,
		items: group.sections
			.filter((section) => isAdmin || !section.adminOnly)
			.map((section) => ({
				id: section.id,
				label: section.label,
				to: settingsSectionPath(teamSlug, section.id),
				icon: section.icon,
			})),
	}));
}

/* ⌘K: every settings page the viewer can open, as "Settings: API keys". */
export function useSettingsCommands(teamSlug: string, isAdmin: boolean) {
	const navigate = useNavigate();
	useRegisterCommands(
		"Settings",
		available
			.flatMap((group) => group.sections)
			.filter((section) => isAdmin || !section.adminOnly)
			.map((section) => ({
				id: `settings.${section.id}`,
				label: section.label,
				icon: <span className="text-muted-foreground [&_svg]:size-4">{section.icon}</span>,
				hint: "Settings",
				keywords: ["settings", ...(section.keywords ?? [])],
				run: () => void navigate({ to: settingsSectionPath(teamSlug, section.id) }),
			})),
		{ scope: "global" },
	);
}
