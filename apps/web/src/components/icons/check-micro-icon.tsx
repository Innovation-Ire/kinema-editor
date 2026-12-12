import type * as React from "react";

/* The checkbox tick: Heroicons' 16px "micro" check (heroicons@2.2.0,
   16/solid/check.svg; MIT, © Tailwind Labs). Drawn for 16px, it's a solid
   shape with rounded caps rather than a hairline stroke, so it reads as a
   firm tick inside a 16px face. A matching 0.75-unit round-joined stroke
   adds weight at the 12px it renders at, without changing the shape. */
export function CheckMicroIcon({
	size = 12,
	className,
	...props
}: Omit<React.ComponentProps<"svg">, "width" | "height"> & {
	size?: number;
}) {
	return (
		<svg
			xmlns="http://www.w3.org/2000/svg"
			viewBox="0 0 16 16"
			width={size}
			height={size}
			fill="currentColor"
			stroke="currentColor"
			strokeLinejoin="round"
			aria-hidden="true"
			className={className}
			/* Inline: the global `[data-slot] svg` stroke-width rule would
			   otherwise thin it back (CSS beats the presentation attribute). */
			style={{ strokeWidth: 0.75 }}
			{...props}
		>
			<path
				fillRule="evenodd"
				clipRule="evenodd"
				d="M12.416 3.376a.75.75 0 0 1 .208 1.04l-5 7.5a.75.75 0 0 1-1.154.114l-3-3a.75.75 0 0 1 1.06-1.06l2.353 2.353 4.493-6.74a.75.75 0 0 1 1.04-.207Z"
			/>
		</svg>
	);
}
