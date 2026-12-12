import type { PlayerSurface } from "#/components/molecules/player/player-surface.tsx";

/* The player (Mux Video and hls.js, most of the video page's bytes) is
   its own chunk. The video route's loader starts it with the navigation
   (or the hover that preloads it), and main.tsx warms it once the first
   page is idle. Once it has arrived, the page renders it directly instead
   of through React.lazy, which would suspend for a tick and paint the
   fallback first. */

type Surface = typeof PlayerSurface;

let loaded: Surface | null = null;
let pending: Promise<Surface> | null = null;

export function loadPlayerSurface(): Promise<Surface> {
	pending ??= import("#/components/molecules/player/player-surface.tsx").then((module) => {
		loaded = module.PlayerSurface;
		return loaded;
	});
	return pending;
}

export function loadedPlayerSurface(): Surface | null {
	return loaded;
}
