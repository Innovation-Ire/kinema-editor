import { muxThumbnailUrl } from "#/lib/queries/videos.ts";
import type { PlaybackSession } from "#shared/contract.ts";

/* The poster frame as a plain image, laid where the <video> draws its own
   (contain, over transparent). It paints before the player's chunk has
   loaded, from the same signed URL the folder grid's card used (so usually
   from the HTTP cache), and stays under the player until playback starts,
   so the handover to the player's identical poster shows no black frame. */
export function PlayerPoster({ session }: { session: PlaybackSession }) {
	return (
		<img
			aria-hidden
			alt=""
			src={muxThumbnailUrl(session)}
			decoding="async"
			fetchPriority="high"
			draggable={false}
			data-slot="player-poster"
			className="pointer-events-none absolute inset-0 size-full object-contain"
		/>
	);
}
