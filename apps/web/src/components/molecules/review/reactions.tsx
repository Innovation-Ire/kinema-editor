import { useState } from "react";
import { SmileyIcon } from "#/components/icons/icons.tsx";
import { Button } from "#/components/ui/button.tsx";
import { Popover, PopoverContent, PopoverTrigger } from "#/components/ui/popover.tsx";
import { KeyTooltip } from "#/components/ui/tooltip.tsx";
import { cn } from "#/lib/utils.ts";
import type { ReactionSummary } from "#shared/operations/social.ts";

/* Reactions on a comment. ReactionBar: chips under the body, emoji and count, yours
   on the selected wash with a focus-ring edge; a click toggles yours and
   the tooltip says who reacted. ReactionPicker: the row's react key
   (SmileyIcon) opens six quick reactions in 36px cells.

   A chip that appears after the row mounted (yours, or someone else's
   arriving) enters from 0.9 with opacity over 150ms, and a count change
   fades its digit; chips already there when the row first drew don't
   animate. Reduced motion keeps the fade and drops the scale. */

export const QUICK_REACTIONS = ["👍", "❤️", "😂", "🎉", "👀", "✅"] as const;

function who(reaction: ReactionSummary) {
	const names = reaction.users.map((user) => user.name);
	const extra = reaction.count - names.length;
	const list = names.join(", ") + (extra > 0 ? ` and ${extra} more` : "");
	return list || `${reaction.count}`;
}

export function ReactionBar({
	reactions,
	onToggle,
	disabled = false,
}: {
	reactions: readonly ReactionSummary[];
	onToggle: (emoji: string, add: boolean) => void;
	disabled?: boolean;
}) {
	/* What was on screen when the row first drew: those don't animate in. */
	const [initial] = useState(() => new Set(reactions.map((entry) => `${entry.emoji}:${entry.count}`)));
	const [initialEmoji] = useState(() => new Set(reactions.map((entry) => entry.emoji)));
	if (reactions.length === 0) return null;
	return (
		<ul aria-label="Reactions" className="flex flex-wrap gap-1 pt-0.5">
			{reactions.map((reaction) => {
				const fresh = !initialEmoji.has(reaction.emoji);
				const countChanged = !initial.has(`${reaction.emoji}:${reaction.count}`);
				return (
					<li key={reaction.emoji}>
						<KeyTooltip label={who(reaction)}>
							<Button
								variant="ghost"
								size={null}
								disabled={disabled}
								aria-pressed={reaction.mine}
								aria-label={`${reaction.emoji} ${reaction.count}, ${reaction.mine ? "remove your reaction" : "react"}`}
								onClick={() => onToggle(reaction.emoji, !reaction.mine)}
								className={cn(
									"h-6 gap-1 rounded-full bg-muted px-2 text-micro font-normal text-foreground tabular-nums transition-[background-color,opacity,scale] hover:bg-state-hover",
									reaction.mine &&
										"bg-state-selected inset-ring inset-ring-focus-ring hover:bg-state-selected",
									fresh && "starting:opacity-0 motion-safe:starting:scale-90",
								)}
							>
								<span aria-hidden className="text-small leading-none">
									{reaction.emoji}
								</span>
								<span
									key={reaction.count}
									aria-hidden
									className={cn(
										countChanged &&
											"transition-opacity duration-(--duration-fast) ease-out starting:opacity-0",
									)}
								>
									{reaction.count}
								</span>
							</Button>
						</KeyTooltip>
					</li>
				);
			})}
		</ul>
	);
}

/** The row's react key and its six quick reactions. */
export function ReactionPicker({
	mine,
	onToggle,
	disabled = false,
}: {
	/** Emoji you already reacted with: picking one again removes it. */
	mine: ReadonlySet<string>;
	onToggle: (emoji: string, add: boolean) => void;
	disabled?: boolean;
}) {
	const [open, setOpen] = useState(false);
	return (
		<Popover open={open} onOpenChange={setOpen}>
			<KeyTooltip label="React">
				<PopoverTrigger
					render={<Button variant="ghost" size="icon-xs" aria-label="Add a reaction" disabled={disabled} />}
				>
					<SmileyIcon />
				</PopoverTrigger>
			</KeyTooltip>
			<PopoverContent align="end" motion="menu" className="w-auto p-1">
				<div className="flex gap-0.5">
					{QUICK_REACTIONS.map((emoji) => {
						const pressed = mine.has(emoji);
						return (
							<Button
								key={emoji}
								variant="ghost"
								size="icon"
								aria-pressed={pressed}
								aria-label={pressed ? `Remove ${emoji}` : `React ${emoji}`}
								className={cn("text-large", pressed && "bg-state-selected hover:bg-state-selected")}
								onClick={() => {
									onToggle(emoji, !pressed);
									setOpen(false);
								}}
							>
								{emoji}
							</Button>
						);
					})}
				</div>
			</PopoverContent>
		</Popover>
	);
}
