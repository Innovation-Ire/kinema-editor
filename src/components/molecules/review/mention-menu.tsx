import { Avatar, AvatarFallback, AvatarImage } from "#/components/ui/avatar.tsx";
import { Button } from "#/components/ui/button.tsx";
import { initials } from "#/components/video/format.ts";
import { cn } from "#/lib/utils.ts";

/* The @ menu above the composer: team members whose name or email starts with what follows
   the @, rows h-8, ↑↓ move, Enter or Tab picks, Esc closes. Picking
   inserts "@Full Name", which the server resolves to a mention. The
   composer owns the query and the keys; this draws the list. */

export type Mentionable = { id: string; name: string; email: string; avatarUrl: string | null };

export function matchMembers(members: readonly Mentionable[], query: string, limit = 6) {
	const needle = query.trim().toLowerCase();
	return members
		.filter((member) => {
			if (!needle) return true;
			const local = member.email.split("@")[0]?.toLowerCase() ?? "";
			return (
				member.name
					.toLowerCase()
					.split(/\s+/)
					.some((word) => word.startsWith(needle)) ||
				member.name.toLowerCase().startsWith(needle) ||
				local.startsWith(needle)
			);
		})
		.slice(0, limit);
}

export function MentionMenu({
	id,
	members,
	active,
	loading = false,
	onPick,
	onHover,
	className,
}: {
	id: string;
	members: readonly Mentionable[];
	active: number;
	loading?: boolean;
	onPick: (member: Mentionable) => void;
	onHover: (index: number) => void;
	className?: string;
}) {
	return (
		<div
			data-slot="mention-menu"
			className={cn(
				"flex w-64 flex-col rounded-lg bg-popover p-1 text-popover-foreground shadow-(--elevation-2)",
				className,
			)}
		>
			{members.length === 0 ? (
				<p className="px-2 py-1.5 text-small text-muted-foreground">
					{loading ? "Loading people" : "No one by that name"}
				</p>
			) : (
				<div id={id} role="listbox" aria-label="People to mention" className="flex flex-col">
					{members.map((member, index) => (
						<Button
							key={member.id}
							id={`${id}-${index}`}
							type="button"
							role="option"
							aria-selected={index === active}
							variant="text"
							size={null}
							tabIndex={-1}
							className={cn(
								"flex h-8 items-center justify-start gap-2 rounded-md px-2 text-small font-normal",
								index === active && "bg-state-hover",
							)}
							/* Keep the caret in the field. */
							onMouseDown={(event) => event.preventDefault()}
							onPointerEnter={() => onHover(index)}
							onClick={() => onPick(member)}
						>
							<Avatar size={20}>
								<AvatarImage src={member.avatarUrl ?? undefined} />
								<AvatarFallback>{initials(member.name)}</AvatarFallback>
							</Avatar>
							<span className="truncate font-medium">{member.name}</span>
							<span className="ml-auto truncate text-mini text-muted-foreground">
								{member.email.split("@")[0]}
							</span>
						</Button>
					))}
				</div>
			)}
		</div>
	);
}
