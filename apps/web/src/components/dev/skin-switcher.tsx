import { useState } from "react";
import { PaintBrushIcon } from "#/components/icons/icons.tsx";
import { SegmentedControl } from "#/components/kit/segmented-control.tsx";
import { Button } from "#/components/ui/button.tsx";
import { Popover, PopoverContent, PopoverTrigger } from "#/components/ui/popover.tsx";
import { useTheme } from "#/lib/theme.tsx";
/* The candidate skins; imported here so only a dev build loads them. */
import "../../styles/skins.css";

/* Dev-only: flips the candidate skins (styles/skins.css) in the running app,
   so they can be judged live. It sets data-skin on <html> and keeps it in
   localStorage. __root.tsx renders it only when import.meta.env.DEV, so a
   production build carries none of it. A round key floating mid-height on
   the left edge, over the sidebar's empty middle: every corner already has
   an owner (headers, the composer, toasts, the account row). */

const SKINS = ["current", "grade", "studio", "tally"] as const;
type Skin = (typeof SKINS)[number];

const SKIN_LABELS: Record<Skin, string> = {
	current: "Current",
	grade: "Grade room",
	studio: "Studio",
	tally: "Tally",
};

const SKIN_KEY = "kinema:dev-skin";

function read<T extends string>(key: string, options: readonly T[], fallback: T): T {
	try {
		const stored = localStorage.getItem(key);
		return options.find((option) => option === stored) ?? fallback;
	} catch {
		return fallback;
	}
}

function apply(skin: Skin) {
	const root = document.documentElement;
	/* A skin swap would fire every colour transition at once; hold them for
	   two frames, as lib/theme.tsx does for the theme. */
	const style = document.createElement("style");
	style.textContent = "*,*::before,*::after{transition:none!important}";
	document.head.append(style);
	if (skin === "current") delete root.dataset.skin;
	else root.dataset.skin = skin;
	void root.offsetHeight;
	requestAnimationFrame(() => requestAnimationFrame(() => style.remove()));
	try {
		localStorage.setItem(SKIN_KEY, skin);
	} catch {
		/* Storage can be off in private modes; the attribute still applies. */
	}
}

/* Tally's faces, self-hosted under apps/web/public/fonts with their SIL OFL 1.1
   licences. Registered here rather than in a sheet so only a dev build has
   them; the browser fetches one only when a Tally page asks for it. */
const TALLY_FONTS = [
	["Space Grotesk", "/fonts/space-grotesk-wght-normal.woff2", "300 700"],
	["JetBrains Mono", "/fonts/jetbrains-mono-wght-normal.woff2", "100 800"],
] as const;

/* Apply the stored choice as the module loads, before the first paint. The
   guard folds to false in a production build, so this block goes too. */
if (import.meta.env.DEV) {
	for (const [family, url, weight] of TALLY_FONTS) {
		document.fonts.add(
			new FontFace(family, `url(${url}) format("woff2-variations")`, { weight, display: "swap" }),
		);
	}
	apply(read(SKIN_KEY, SKINS, "current"));
}

export function SkinSwitcher() {
	const [skin, setSkin] = useState<Skin>(() => read(SKIN_KEY, SKINS, "current"));
	const { resolvedTheme, setTheme } = useTheme();

	return (
		<div className="fixed top-1/2 left-2 z-50 -translate-y-1/2">
			<Popover>
				<PopoverTrigger
					render={
						<Button
							variant="secondary"
							size="icon-sm"
							aria-label={`Skin: ${SKIN_LABELS[skin]}`}
							title={SKIN_LABELS[skin]}
							className="rounded-full shadow-(--elevation-3)"
						/>
					}
				>
					<PaintBrushIcon />
				</PopoverTrigger>
				<PopoverContent side="right" align="center" className="flex w-auto flex-col gap-3">
					<p className="text-mini text-muted-foreground">Dev only: candidate skins.</p>
					<SegmentedControl<Skin>
						aria-label="Skin"
						size="sm"
						value={skin}
						onValueChange={(next) => {
							setSkin(next);
							apply(next);
						}}
						options={SKINS.map((value) => ({ value, label: SKIN_LABELS[value] }))}
					/>
					<SegmentedControl<"light" | "dark">
						aria-label="Appearance"
						size="sm"
						value={resolvedTheme}
						onValueChange={setTheme}
						options={[
							{ value: "light", label: "Light" },
							{ value: "dark", label: "Dark" },
						]}
					/>
				</PopoverContent>
			</Popover>
		</div>
	);
}
