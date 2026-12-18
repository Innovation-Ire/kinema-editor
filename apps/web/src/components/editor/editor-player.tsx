import { useEffect, useMemo, useRef, useState } from "react";
import { AnnotationEditor, toAnnotation } from "#/components/annotate/annotation-editor.tsx";
import { usePictureRect } from "#/components/annotate/use-picture-rect.ts";
import { PlayerControlBar } from "#/components/molecules/player/player-control-bar.tsx";
import { PlayerStage, useFullscreen } from "#/components/molecules/player/player-stage.tsx";
import {
	createPlayerCommands,
	type PlayerElement,
	readPlayer,
	usePlayerSelector,
	usePlayerStore,
} from "#/components/molecules/player/player-store.ts";
import { Button } from "#/components/ui/button.tsx";
import { Slider } from "#/components/ui/slider.tsx";
import type { EditorRevision } from "#/lib/queries/editor.ts";
import type { Annotation } from "#shared/annotations.ts";

export function EditorPlayer({
	revision,
	onFrame,
	annotation,
	annotationFrame,
	drawingReset,
	onAnnotation,
	seekRequest,
}: {
	revision: EditorRevision;
	onFrame?: (frame: number) => void;
	annotation?: Annotation | null;
	annotationFrame?: number;
	drawingReset?: number;
	onAnnotation?: (annotation: Annotation | null, frame: number) => void;
	seekRequest?: { seconds: number; nonce: number };
}) {
	const ref = useRef<PlayerElement | null>(null);
	const store = usePlayerStore();
	const pictureRef = useRef<HTMLDivElement | null>(null);
	const [drawing, setDrawing] = useState(false);
	const [toolbar, setToolbar] = useState<HTMLDivElement | null>(null);
	const drawingFrame = useRef(0);
	useEffect(() => {
		void drawingReset;
		setDrawing(false);
	}, [drawingReset]);
	const rect = usePictureRect(pictureRef, ref, { fallbackAspect: revision.width / revision.height });
	const fullscreen = useFullscreen();
	const [error, setError] = useState(false);
	const rate = revision.frameRate.numerator / revision.frameRate.denominator;
	const commands = useMemo(() => createPlayerCommands(ref, store, () => rate), [store, rate]);
	useEffect(() => {
		if (seekRequest) commands.seek(seekRequest.seconds);
	}, [commands, seekRequest]);
	const time = usePlayerSelector(store, (state) => state.currentTime);
	const ready = usePlayerSelector(store, (state) => state.ready);
	const paused = usePlayerSelector(store, (state) => state.paused);
	const sync = () => {
		if (ref.current) {
			store.set({ ...readPlayer(ref.current), ready: ref.current.readyState >= 1 });
			onFrame?.(Math.floor(ref.current.currentTime * rate));
		}
	};
	return (
		<PlayerStage
			stageRef={fullscreen.ref}
			fullscreen={fullscreen.fullscreen}
			playing={!paused}
			drawing={drawing}
			toolbarSlotRef={setToolbar}
			className="min-h-64 overflow-hidden rounded-lg"
			picture={
				<div ref={pictureRef} className="relative flex aspect-video items-center justify-center">
					{revision.previewUrl ? (
						// biome-ignore lint/a11y/useMediaCaption: rendered revision previews do not yet provide caption tracks.
						<video
							ref={(element) => {
								ref.current = element;
							}}
							src={revision.previewUrl}
							preload="metadata"
							playsInline
							aria-label={`${revision.name} preview`}
							className="h-full w-full"
							onLoadedMetadata={() => {
								sync();
								if (seekRequest) commands.seek(seekRequest.seconds);
							}}
							onTimeUpdate={sync}
							onPlay={sync}
							onPause={sync}
							onVolumeChange={sync}
							onRateChange={sync}
							onError={() => setError(true)}
						/>
					) : (
						<p className="px-6 text-small text-muted-foreground">
							No preview yet. This saved revision can still be exported as an editable timeline.
						</p>
					)}
					{drawing && (
						<AnnotationEditor
							rect={rect}
							initialShapes={annotation?.shapes ?? []}
							toolbarSlot={toolbar}
							label={`Drawing on frame ${drawingFrame.current}`}
							onChange={(shapes) => onAnnotation?.(toAnnotation(shapes), drawingFrame.current)}
							onDone={(shapes) => {
								onAnnotation?.(toAnnotation(shapes), drawingFrame.current);
								setDrawing(false);
							}}
							onDiscard={() => {
								onAnnotation?.(null, drawingFrame.current);
								setDrawing(false);
							}}
						/>
					)}
					{error && (
						<p
							role="alert"
							className="absolute inset-x-0 bottom-0 bg-card p-3 text-small text-destructive-ink"
						>
							Preview unavailable. The saved cut has not changed. Refresh to retry.
						</p>
					)}
				</div>
			}
			timeline={
				<div className="px-4 py-2">
					<Slider
						aria-label={`Seek ${revision.name}`}
						min={0}
						max={revision.durationFrames / rate || 1}
						step={1 / rate}
						value={time}
						disabled={!ready || drawing}
						onValueChange={(value) => commands.seek(Array.isArray(value) ? (value[0] ?? 0) : value)}
					/>
				</div>
			}
			controls={
				<PlayerControlBar
					store={store}
					commands={commands}
					frameRate={rate}
					withHours={false}
					ready={ready}
					fullscreen={fullscreen.fullscreen}
					onToggleFullscreen={fullscreen.toggle}
					portalRoot={fullscreen.element}
					extra={
						onAnnotation ? (
							<Button
								type="button"
								size="xs"
								variant="ghost"
								disabled={!ready}
								onClick={() => {
									commands.pause();
									drawingFrame.current = annotationFrame ?? Math.floor(store.get().currentTime * rate);
									commands.seek(drawingFrame.current / rate);
									setDrawing(true);
								}}
							>
								Draw on frame
							</Button>
						) : undefined
					}
				/>
			}
		/>
	);
}
