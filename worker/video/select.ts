// Which VideoProvider this deployment uses: the VIDEO_PROVIDER var, "mux"
// when unset. An unknown value fails loudly rather than guessing.
import { createMuxProvider } from "../mux/provider.ts";
import { VIDEO_PROVIDER_IDS, type VideoProvider, type VideoProviderId } from "./provider.ts";

export function videoProvider(env: Env): VideoProvider {
	const configured = (env.VIDEO_PROVIDER ?? "").trim() || "mux";
	if (!VIDEO_PROVIDER_IDS.includes(configured as VideoProviderId)) {
		throw new Error(`VIDEO_PROVIDER "${configured}" is not one of: ${VIDEO_PROVIDER_IDS.join(", ")}.`);
	}
	// One provider today; a second adds its id to VIDEO_PROVIDER_IDS and a branch here.
	return createMuxProvider(env);
}
