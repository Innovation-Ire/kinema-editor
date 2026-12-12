"use client";

import type * as React from "react";

import { cn } from "#/lib/utils.ts";

/* Avatar sizes on the control ladder. The box size is a plain class so a
   caller's own `size-*` still wins through cn. */
const AVATAR_SIZE = {
	16: "size-4",
	20: "size-5",
	24: "size-6",
	32: "size-8",
	40: "size-10",
	64: "size-16",
} as const;

type AvatarSize = keyof typeof AVATAR_SIZE;

/* The initials sit in the box and the image, when there is one, lies over
   them: it covers them once it has loaded and hides itself if it fails.
   Nothing here keeps a loading state, so an avatar never re-renders or
   flashes its initials when its page is shown again (a window tab's page
   reruns every effect when it comes back, and a page can hold hundreds of
   avatars). */
function Avatar({ className, size = 32, ...props }: React.ComponentProps<"span"> & { size?: AvatarSize }) {
	return (
		<span
			data-slot="avatar"
			data-size={size}
			className={cn(
				/* Sheet avatar ring (see /demos/components → AVATAR_RING). */
				"group/avatar relative flex shrink-0 overflow-clip rounded-full hairline ring-foreground/20 shadow-(--shadow-rim) dark:ring-border",
				AVATAR_SIZE[size],
				className,
			)}
			{...props}
		/>
	);
}

/* Marks the box once its image has loaded, so the initials step aside (a
   see-through image would show them), and hides an image that failed. DOM
   attributes, not React state: nothing re-renders. */
function watchAvatarImage(image: HTMLImageElement | null) {
	if (!image) return;
	const box = image.parentElement;
	const settle = () => {
		const loaded = image.complete && image.naturalWidth > 0;
		box?.toggleAttribute("data-image-loaded", loaded);
		if (image.complete && !loaded) image.style.display = "none";
	};
	if (image.complete) settle();
	image.addEventListener("load", settle);
	image.addEventListener("error", settle);
	return () => {
		image.removeEventListener("load", settle);
		image.removeEventListener("error", settle);
	};
}

function AvatarImage({ className, src, alt = "", ...props }: React.ComponentProps<"img">) {
	if (!src) return null;
	return (
		<img
			/* A new address is a new image, shown again if the last one failed. */
			key={typeof src === "string" ? src : undefined}
			ref={watchAvatarImage}
			data-slot="avatar-image"
			src={src}
			alt={alt}
			/* Square, as the box is; the box sets its size. */
			width={64}
			height={64}
			className={cn("absolute inset-0 aspect-square size-full object-cover", className)}
			{...props}
		/>
	);
}

function AvatarFallback({ className, children, ...props }: React.ComponentProps<"span">) {
	/* Two letters overflow a 16px or 20px circle, so those rungs show only
	   the first initial: the rest of a string fallback hides there. The
	   primitive trims, rather than each 16px call site, so no caller can clip. */
	const letters = typeof children === "string" ? Array.from(children) : null;
	return (
		<span
			data-slot="avatar-fallback"
			className={cn(
				/* Raised-chip initials face (see /demos/components → AvatarInitials).
				   Initials take the type role of the avatar's rung: micro at 16 and
				   20, mini at 24, small at 32, regular from 40 up. Only the other sizes carry a
				   selector, so a default (32) avatar's own text-* class still wins.
				   The initials sit in a span trimmed to cap height and baseline,
				   so the capitals centre by their ink, not their line box (which
				   sat them ~1px low); a grid item's own lines can't be trimmed. */
				"surface-button grid size-full place-items-center rounded-full text-small text-secondary-foreground group-data-image-loaded/avatar:invisible",
				"group-data-[size=16]/avatar:text-micro group-data-[size=20]/avatar:text-micro group-data-[size=24]/avatar:text-mini group-data-[size=40]/avatar:text-regular group-data-[size=64]/avatar:text-regular",
				className,
			)}
			{...props}
		>
			<span className="[text-box:trim-both_cap_alphabetic] has-[>svg]:contents has-[>.size-full]:contents">
				{letters ? (
					<>
						{letters[0]}
						<span className="group-data-[size=16]/avatar:hidden group-data-[size=20]/avatar:hidden">
							{letters.slice(1).join("")}
						</span>
					</>
				) : (
					children
				)}
			</span>
		</span>
	);
}

export { Avatar, AvatarFallback, AvatarImage };
