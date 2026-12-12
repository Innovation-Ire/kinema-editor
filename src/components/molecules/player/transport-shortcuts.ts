import type { Shortcut } from "#/lib/shortcuts.ts";
import type { PlayerCommands } from "./player-store.ts";

type TransportKey =
	| "toggle"
	| "back"
	| "forward"
	| "prevFrame"
	| "nextFrame"
	| "backSecond"
	| "forwardSecond"
	| "start"
	| "end"
	| "slower"
	| "faster"
	| "mute";

/* The player keys the review page (video-shortcuts.tsx), the stringout
   player and compare (compare-page.tsx) share, one shortcut each so every
   page picks the ones it has and keeps its own order in the shortcut sheet:
   Space or K plays (Space on a focused control presses it instead), J and
   L jump 10 seconds, arrows and , . step a frame, Shift+arrows jump a
   second, Home and End, < and > change the rate, M mutes. Full screen,
   captions and page keys stay on each page. `prefix` keeps each page's
   ids ("player.back", "stringout.back"); `end` is where End goes. */
export function transportShortcuts({
	prefix,
	commands,
	end,
	enabled,
}: {
	prefix: string;
	commands: PlayerCommands;
	end: number;
	enabled: boolean;
}): Record<TransportKey, Shortcut> {
	const shortcut = (id: string, label: string, keys: Shortcut["keys"], run: Shortcut["run"]): Shortcut => ({
		id: `${prefix}.${id}`,
		label,
		keys,
		group: "Player",
		enabled,
		run,
	});
	return {
		toggle: shortcut("toggle", "Play or pause", ["Space", "K"], (event) => {
			/* Space on a focused key presses it, as it would without the keymap. */
			const target = event.target as HTMLElement | null;
			if (event.key === " " && target?.closest("button, a, [role='button'], [role='slider']")) {
				if (!target.closest("[role='slider']"))
					(target.closest("button, a, [role='button']") as HTMLElement).click();
				return;
			}
			commands.toggle();
		}),
		back: shortcut("back", "Back 10 seconds", "J", () => commands.seekBy(-10)),
		forward: shortcut("forward", "Forward 10 seconds", "L", () => commands.seekBy(10)),
		prevFrame: shortcut("prev-frame", "Previous frame", ["ArrowLeft", ","], () => commands.step(-1)),
		nextFrame: shortcut("next-frame", "Next frame", ["ArrowRight", "."], () => commands.step(1)),
		backSecond: shortcut("back-second", "Back 1 second", "Shift+ArrowLeft", () => commands.seekBy(-1)),
		forwardSecond: shortcut("forward-second", "Forward 1 second", "Shift+ArrowRight", () =>
			commands.seekBy(1),
		),
		start: shortcut("start", "Go to the start", "Home", () => commands.seek(0)),
		end: shortcut("end", "Go to the end", "End", () => commands.seek(end)),
		slower: shortcut("slower", "Slower", "<", () => commands.nudgeRate(-1)),
		faster: shortcut("faster", "Faster", ">", () => commands.nudgeRate(1)),
		mute: shortcut("mute", "Mute", "M", commands.toggleMute),
	};
}
