import { Link } from "@tanstack/react-router";
import {
	ChevronExpandYIcon,
	GearIcon,
	MonitorIcon,
	MoonIcon,
	SignOutIcon,
	SunIcon,
} from "#/components/icons/icons.tsx";
import { Avatar, AvatarFallback, AvatarImage } from "#/components/ui/avatar.tsx";
import { Button } from "#/components/ui/button.tsx";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuGroup,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuRadioGroup,
	DropdownMenuRadioItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "#/components/ui/dropdown-menu.tsx";
import { useSignOut } from "#/lib/queries/auth.ts";
import { useWhoAmI } from "#/lib/queries/whoami.ts";
import { isDarkPalette, type Theme, useTheme } from "#/lib/theme.tsx";
import { cn } from "#/lib/utils.ts";
import type { User } from "#shared/contract.ts";
import { settingsPath } from "./paths.ts";
import { SIDEBAR_GLYPH, SIDEBAR_ROW } from "./sidebar-chrome.ts";

export function initials(name: string, email: string) {
	const source = name.trim() || email;
	const parts = source.split(/[\s@._-]+/).filter(Boolean);
	return ((parts[0]?.[0] ?? "") + (parts[1]?.[0] ?? "")).toUpperCase() || "?";
}

export function UserAvatar({
	user,
	size = 20,
}: {
	user: Pick<User, "name" | "email" | "avatarUrl">;
	size?: 16 | 20 | 24 | 32 | 40;
}) {
	return (
		<Avatar size={size}>
			{user.avatarUrl ? <AvatarImage src={user.avatarUrl} alt="" /> : null}
			<AvatarFallback>{initials(user.name, user.email)}</AvatarFallback>
		</Avatar>
	);
}

export const THEME_CHOICES: { value: "light" | "dark" | "system"; label: string; icon: typeof SunIcon }[] = [
	{ value: "light", label: "Light", icon: SunIcon },
	{ value: "dark", label: "Dark", icon: MoonIcon },
	{ value: "system", label: "System", icon: MonitorIcon },
];

/* The account row at the sidebar's foot: who's signed in, the theme,
   Settings, and Sign out with built-in sign-in (under Cloudflare Access
   there's nothing to sign out of here). */
export function UserMenu({
	user,
	teamSlug,
	collapsed = false,
	onNavigate,
}: {
	user: User;
	teamSlug: string;
	collapsed?: boolean;
	onNavigate?: () => void;
}) {
	const { theme, setTheme } = useTheme();
	const signedInHere = useWhoAmI().data?.via === "session";
	const signOut = useSignOut();
	return (
		<DropdownMenu>
			<DropdownMenuTrigger
				render={
					<Button
						variant="ghost"
						size={null}
						aria-label={`Account: ${user.name || user.email}`}
						className={cn(
							SIDEBAR_ROW,
							"w-full justify-start font-normal",
							collapsed && "w-8 justify-center px-0",
						)}
					/>
				}
			>
				{/* The leading slot's 16px, like every sidebar glyph. */}
				<UserAvatar user={user} size={16} />
				{collapsed ? null : (
					<>
						<span className="min-w-0 flex-1 truncate text-left">{user.name || user.email}</span>
						<ChevronExpandYIcon className={cn(SIDEBAR_GLYPH, "text-muted-foreground")} />
					</>
				)}
			</DropdownMenuTrigger>
			<DropdownMenuContent side="top" align="start" className="min-w-56">
				<DropdownMenuGroup>
					<DropdownMenuLabel className="flex flex-col items-start gap-0.5">
						<span className="text-regular font-medium text-foreground">{user.name || user.email}</span>
						{user.name ? <span className="text-mini text-muted-foreground">{user.email}</span> : null}
					</DropdownMenuLabel>
				</DropdownMenuGroup>
				<DropdownMenuSeparator />
				<DropdownMenuGroup>
					<DropdownMenuLabel>Theme</DropdownMenuLabel>
					<DropdownMenuRadioGroup
						value={isDarkPalette(theme) ? "dark" : theme}
						onValueChange={(value) => setTheme(value as Theme)}
					>
						{THEME_CHOICES.map(({ value, label, icon: Icon }) => (
							<DropdownMenuRadioItem key={value} value={value}>
								<Icon />
								{label}
							</DropdownMenuRadioItem>
						))}
					</DropdownMenuRadioGroup>
				</DropdownMenuGroup>
				<DropdownMenuSeparator />
				<DropdownMenuItem render={<Link to={settingsPath(teamSlug)} onClick={onNavigate} />}>
					<GearIcon />
					Settings
				</DropdownMenuItem>
				{signedInHere ? (
					<DropdownMenuItem disabled={signOut.isPending} onClick={() => signOut.mutate()}>
						<SignOutIcon />
						Sign out
					</DropdownMenuItem>
				) : null}
			</DropdownMenuContent>
		</DropdownMenu>
	);
}
