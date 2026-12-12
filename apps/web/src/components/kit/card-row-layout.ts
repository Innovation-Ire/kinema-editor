/* Rows that keep their control beside the label on phones (switch rows,
   read-only values) opt in with `max-md:flex-row` on the CardRow. Their
   control must then keep its own width: filling the row would squeeze the
   label beside it to nothing. */
export function isInlineOnMobile(className: string | undefined): boolean {
	return className?.split(/\s+/).includes("max-md:flex-row") ?? false;
}
