// `kinema version`. The compiled binary carries its build (commit and date),
// set by apps/cli/build.ts with `bun build --define`; run from source it says so.

/** Bump with user-visible CLI changes. */
export const VERSION = "1.0.0";

type BuildInfo = { commit: string; dirty: boolean; builtAt: string; target: string };
declare const KINEMA_BUILD: BuildInfo | undefined;

export type VersionInfo = {
	version: string;
	/** "binary" for the compiled `kinema`, "source" for `bun apps/cli/kinema.ts`. */
	runtime: "binary" | "source";
	commit: string | null;
	dirty: boolean;
	builtAt: string | null;
	target: string | null;
	bun: string;
};

export function versionInfo(): VersionInfo {
	const build = typeof KINEMA_BUILD === "undefined" ? null : KINEMA_BUILD;
	return {
		version: VERSION,
		runtime: build ? "binary" : "source",
		commit: build?.commit ?? null,
		dirty: build?.dirty ?? false,
		builtAt: build?.builtAt ?? null,
		target: build?.target ?? null,
		bun: Bun.version,
	};
}

export function versionLine(info: VersionInfo = versionInfo()): string {
	if (info.runtime === "source") return `kinema ${info.version} (from source, bun ${info.bun})`;
	const commit = `${info.commit}${info.dirty ? "-dirty" : ""}`;
	return `kinema ${info.version} (${commit}, built ${info.builtAt?.slice(0, 10)}, ${info.target})`;
}
