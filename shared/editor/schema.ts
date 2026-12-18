import { z } from "zod";

const frame = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const positive = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const id = z.string().min(1).max(256);
export const RationalRateSchema = z.object({ numerator: positive, denominator: positive }).strict();
export type RationalRate = z.infer<typeof RationalRateSchema>;
/** The linked lane can hold detached source dialogue (null group) beneath a cutaway. */
export const TrackSchema = z
	.object({
		id,
		kind: z.enum(["video", "audio"]),
		role: z.enum(["picture", "linked", "independent"]),
	})
	.strict();
export type Track = z.infer<typeof TrackSchema>;
export const ClipPlacementSchema = z
	.object({
		id,
		mediaId: id,
		fingerprint: id,
		streamIndex: frame,
		sourceIn: frame,
		sourceOut: positive,
		timelineStart: frame,
		duration: positive,
		trackId: id,
		linkedGroupId: id.nullable(),
		gainDb: z.number().finite().min(-96).max(24),
	})
	.strict();
export type ClipPlacement = z.infer<typeof ClipPlacementSchema>;
export const MediaDescriptorSchema = z
	.object({
		id,
		fingerprint: id,
		frameRate: RationalRateSchema,
		durationFrames: positive,
		hasVideo: z.boolean(),
		hasAudio: z.boolean(),
		variableFrameRate: z.boolean(),
		sourceTimecode: z.string().optional(),
		filename: z.string().min(1).max(1024),
	})
	.strict();
export type MediaDescriptor = z.infer<typeof MediaDescriptorSchema>;
const unit = z.number().finite().min(0).max(1);
const size = z.number().finite().positive().max(1);
const paint = z.object({
	x: unit,
	y: unit,
	color: z.string().regex(/^#[0-9a-f]{6}$/i),
	opacity: unit.optional(),
});
const bounds = paint.extend({ width: size, height: size });
export const GraphicTextSchema = z
	.string()
	.max(512)
	.regex(/^[^\p{Cc}\p{Cs}\p{Zl}\p{Zp}\uFFFE\uFFFF]*$/u, "Use a single line of XML-safe text.");
export const GraphicsSchema = z
	.array(
		z
			.object({
				startFrame: frame,
				endFrame: positive,
				motion: z.enum(["still", "fade", "rise", "slide", "drift", "reveal", "orbit"]),
				program: z.string().max(32000).trim().min(1).optional(),
				elements: z
					.array(
						z.discriminatedUnion("kind", [
							bounds.extend({ kind: z.literal("rect") }).strict(),
							bounds.extend({ kind: z.literal("ellipse"), stroke: size.optional() }).strict(),
							paint.extend({ kind: z.literal("line"), x2: unit, y2: unit, stroke: size }).strict(),
							paint
								.extend({
									kind: z.literal("text"),
									text: GraphicTextSchema.refine((text) => text.trim().length > 0, "Text cannot be blank."),
									font: z.enum(["sans", "serif", "mono"]),
									bold: z.boolean(),
									align: z.enum(["left", "center", "right"]),
									size: z.number().min(0.01).max(0.5),
									tracking: z.number().min(0).max(0.2).optional(),
								})
								.strict(),
						]),
					)
					.max(32),
			})
			.strict()
			.refine(
				(layer) => layer.elements.length > 0 || layer.program !== undefined,
				"A graphic needs elements or a program.",
			)
			.refine((layer) => layer.endFrame > layer.startFrame, {
				message: "Graphic endFrame must be greater than startFrame.",
				path: ["endFrame"],
			})
			.superRefine((layer, context) => {
				for (const [index, element] of layer.elements.entries()) {
					if (element.kind !== "rect" && element.kind !== "ellipse") continue;
					for (const [position, extent] of [
						["x", "width"],
						["y", "height"],
					] as const)
						if (element[position] + element[extent] > 1.000001)
							context.addIssue({
								code: "custom",
								message: "Graphic exceeds the frame.",
								path: ["elements", index, extent],
							});
				}
			}),
	)
	.max(12);
export const SequenceDocumentSchema = z
	.object({
		version: z.literal(1),
		width: positive.max(16384),
		height: positive.max(16384),
		frameRate: RationalRateSchema,
		sampleRate: positive.max(384000),
		startTimecode: z.string(),
		dropFrame: z.boolean(),
		graphics: GraphicsSchema.optional(),
		tracks: z.array(TrackSchema).max(3),
		clips: z.array(ClipPlacementSchema).max(10000),
	})
	.strict();
export type SequenceDocument = z.infer<typeof SequenceDocumentSchema>;
export const EditOperationSchema = z.discriminatedUnion("type", [
	z
		.object({
			type: z.literal("insert"),
			clips: z.array(ClipPlacementSchema).min(1),
			mode: z.enum(["ripple", "preserve"]),
		})
		.strict(),
	z
		.object({
			type: z.literal("split"),
			clipId: id,
			at: frame,
			rightIds: z.record(id, id),
			rightLinkedGroupId: id.nullable(),
		})
		.strict(),
	z
		.object({
			type: z.literal("trim"),
			clipId: id,
			sourceIn: frame,
			sourceOut: positive,
			mode: z.enum(["ripple", "preserve"]),
		})
		.strict(),
	z
		.object({
			type: z.literal("move"),
			clipId: id,
			timelineStart: frame,
			mode: z.enum(["ripple", "preserve"]),
		})
		.strict(),
	z.object({ type: z.literal("remove"), clipId: id, mode: z.enum(["ripple", "preserve"]) }).strict(),
	z.object({ type: z.literal("gain"), clipId: id, gainDb: z.number().finite().min(-96).max(24) }).strict(),
	z.object({ type: z.literal("graphics"), layers: GraphicsSchema }).strict(),
	z.object({ type: z.literal("restore"), document: SequenceDocumentSchema }).strict(),
]);
export type EditOperation = z.infer<typeof EditOperationSchema>;
export type MediaCollection = readonly MediaDescriptor[];
