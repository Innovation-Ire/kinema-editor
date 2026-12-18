export const EDITOR_SETUP_URL = "kinema-editor://setup/";
export const EDITOR_SHELL_CHANNEL = "kinema:editor-shell";
export type EditorShellAction = "host" | "connect" | "roots" | "stop" | "state";
export type EditorShellResult = { origin?: string; roots?: string[] };
export type EditorShellBridge = {
	invoke(action: EditorShellAction, origin?: string): Promise<EditorShellResult>;
};

/** A remote host is an origin, never credentials or an arbitrary deep link. */
export function editorServerOrigin(value: unknown): string {
	if (typeof value !== "string") throw new Error("Enter an HTTPS server address.");
	const url = new URL(value.trim());
	if (
		url.protocol !== "https:" ||
		url.username ||
		url.password ||
		url.pathname !== "/" ||
		url.search ||
		url.hash
	)
		throw new Error("Use an HTTPS origin without credentials, path, query or fragment.");
	return url.origin;
}
