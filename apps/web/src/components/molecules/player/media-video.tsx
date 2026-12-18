import type MuxVideo from "@mux/mux-video/react";
import { type ComponentProps, lazy, type RefObject, Suspense } from "react";
import type { PlayerElement } from "./player-store.ts";

const CloudVideo =
	import.meta.env.KINEMA_EDITOR_STANDALONE === "true" ? null : lazy(() => import("@mux/mux-video/react"));

type MediaEvent =
	| "onLoadedMetadata"
	| "onDurationChange"
	| "onTimeUpdate"
	| "onSeeking"
	| "onSeeked"
	| "onProgress"
	| "onVolumeChange"
	| "onRateChange"
	| "onPlay"
	| "onWaiting"
	| "onCanPlay"
	| "onPlaying"
	| "onPause"
	| "onEnded"
	| "onError";
type Props = Omit<ComponentProps<typeof MuxVideo>, "ref" | MediaEvent> &
	Partial<Record<MediaEvent, () => void>> & {
		ref: RefObject<PlayerElement | null>;
	};

/** Local files never instantiate the cloud player or its analytics runtime. */
export function MediaVideo({ ref, ...props }: Props) {
	if (props.src) {
		return (
			<video
				ref={(element) => {
					ref.current = element;
				}}
				src={props.src}
				poster={props.poster}
				preload="metadata"
				playsInline
				crossOrigin="use-credentials"
				muted={props.muted}
				className={props.className}
				style={props.style}
				onLoadedMetadata={props.onLoadedMetadata}
				onDurationChange={props.onDurationChange}
				onTimeUpdate={props.onTimeUpdate}
				onSeeking={props.onSeeking}
				onSeeked={props.onSeeked}
				onProgress={props.onProgress}
				onVolumeChange={props.onVolumeChange}
				onRateChange={props.onRateChange}
				onPlay={props.onPlay}
				onWaiting={props.onWaiting}
				onCanPlay={props.onCanPlay}
				onPlaying={props.onPlaying}
				onPause={props.onPause}
				onEnded={props.onEnded}
				onError={props.onError}
			/>
		);
	}
	if (!CloudVideo) return <p role="alert">Import the original media locally to play this video.</p>;
	return (
		<Suspense fallback={null}>
			<CloudVideo
				{...props}
				ref={(element) => {
					ref.current = element;
				}}
			/>
		</Suspense>
	);
}
