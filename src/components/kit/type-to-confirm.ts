/* The guard behind type-to-confirm dialogs: the destructive button enables
   only once the typed text equals the resource name. Case-sensitive (names
   are case-sensitive identifiers), but surrounding whitespace from a paste is
   forgiven. An empty expected name never matches, so a dialog rendered before
   its data loads can't be confirmed by an empty field. */
export function isTypeToConfirmMatch(typed: string, expected: string): boolean {
	const target = expected.trim();
	if (target.length === 0) return false;
	return typed.trim() === target;
}
