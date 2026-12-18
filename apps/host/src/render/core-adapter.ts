import { AsyncLocalStorage } from "node:async_hooks";
import { writeOtio } from "../../../../shared/editor/export.ts";
import { type SequenceDocument, SequenceDocumentSchema } from "../../../../shared/editor/schema.ts";
import { validateSequence } from "../../../../shared/editor/sequence.ts";
import type { MediaRecord } from "../media/contracts.ts";
import {
	type MediaReference,
	RenderService,
	type RenderServiceOptions,
	type RevisionInput,
} from "./service.ts";

export type ExportLossAcceptance = { omitAudioGain?: boolean };
export function validateRenderSequence(document: SequenceDocument, media: readonly MediaRecord[]): void {
	validateSequence(
		document,
		media.map((record) => record.descriptor),
	);
	for (const clip of document.clips) {
		const record = media.find((m) => m.id === clip.mediaId);
		const track = document.tracks.find((t) => t.id === clip.trackId);
		if (
			!record ||
			record.fingerprint !== record.descriptor.fingerprint ||
			record.id !== record.descriptor.id ||
			!record.probe.streams.some((s) => s.index === clip.streamIndex && s.kind === track?.kind)
		)
			throw new Error(`Original stream identity does not match occurrence ${clip.id}`);
	}
}
function referenceUrl(value: string): string {
	if (
		!value.startsWith("media/") ||
		value.includes("\\") ||
		/[?#]/.test(value) ||
		[...value].some((c) => c.charCodeAt(0) < 32)
	)
		throw new Error("Timeline references must be package-relative media URLs");
	for (const part of value.split("/")) {
		let decoded: string;
		try {
			decoded = decodeURIComponent(part);
		} catch {
			throw new Error("Invalid escaped media reference");
		}
		if (
			!decoded ||
			decoded === "." ||
			decoded === ".." ||
			/[\\/]/.test(decoded) ||
			[...decoded].some((c) => c.charCodeAt(0) < 32)
		)
			throw new Error("Unsafe package-relative media reference");
	}
	return value;
}
/** The renderer owns actual copy paths; do not retain the core writer's suggested manifest paths. */
export function writeRenderOtio(
	document: SequenceDocument,
	media: readonly MediaRecord[],
	references: readonly MediaReference[],
	acceptance: ExportLossAcceptance = {},
): string {
	validateRenderSequence(document, media);
	const urls = new Map<string, string>();
	for (const ref of references) {
		if (urls.has(ref.mediaId)) throw new Error("Ambiguous original reference");
		urls.set(ref.mediaId, referenceUrl(ref.targetUrl));
	}
	const result = writeOtio(
		document,
		media.map((m) => m.descriptor),
		media.map((m) => ({
			mediaId: m.id,
			fingerprint: m.fingerprint,
			status: "verified" as const,
			sizeBytes: m.size,
			downloadAllowed: true,
		})),
		{ name: "Kinema sequence", portable: false, omitAudioGain: acceptance.omitAudioGain === true },
	);
	function replace(node: unknown): void {
		if (!node || typeof node !== "object") return;
		const item = node as Record<string, unknown>;
		if (item.OTIO_SCHEMA === "Clip.2") {
			const meta = item.metadata as { kinema: { mediaId: string } };
			const url = urls.get(meta.kinema.mediaId);
			if (!url) throw new Error(`Missing packaged reference: ${meta.kinema.mediaId}`);
			const refs = item.media_references as { DEFAULT_MEDIA: { target_url: string } };
			refs.DEFAULT_MEDIA.target_url = url;
		}
		for (const child of Object.values(item)) {
			if (Array.isArray(child)) child.forEach(replace);
			else if (child && typeof child === "object") replace(child);
		}
	}
	replace(result.timeline);
	return JSON.stringify(result.timeline);
}
export type CoreRenderOptions<Context> = Omit<RenderServiceOptions<Context>, "validate" | "writeOtio">;

/** Per-call loss consent is isolated across concurrent jobs and checked before cached artifacts. */
export function createRenderService<Context>(options: CoreRenderOptions<Context>) {
	const acceptance = new AsyncLocalStorage<ExportLossAcceptance>();
	class CoreRenderService extends RenderService<Context> {
		override async exportTimeline(
			context: Context,
			revision: RevisionInput,
			settings: Parameters<RenderService<Context>["exportTimeline"]>[2] & ExportLossAcceptance,
		) {
			if (revision.document.clips.some((c) => c.gainDb !== 0) && settings.omitAudioGain !== true)
				throw new Error("Explicit audio gain omission consent is required for OTIO export");
			return acceptance.run({ omitAudioGain: settings.omitAudioGain === true }, () =>
				super.exportTimeline(context, revision, settings),
			);
		}
	}
	return new CoreRenderService({
		...options,
		validate: validateRenderSequence,
		writeOtio: (document, media, references) =>
			writeRenderOtio(SequenceDocumentSchema.parse(document), media, references, acceptance.getStore()),
	});
}
