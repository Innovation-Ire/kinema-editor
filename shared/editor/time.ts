import { timecodeToFrames } from "../timecode.ts";
import type { RationalRate } from "./schema.ts";

export type Rounding = "nearest" | "floor" | "ceil";
/** Convert absolute boundaries, then subtract. Never sum rounded durations. */
export function convertFrames(
	frames: number,
	from: RationalRate,
	to: RationalRate,
	rounding: Rounding = "nearest",
): number {
	if (
		!Number.isSafeInteger(frames) ||
		frames < 0 ||
		[from.numerator, from.denominator, to.numerator, to.denominator].some(
			(n) => !Number.isSafeInteger(n) || n <= 0,
		)
	)
		throw new Error("Invalid rational frame conversion");
	const n = BigInt(frames) * BigInt(from.denominator) * BigInt(to.numerator);
	const d = BigInt(from.numerator) * BigInt(to.denominator);
	const value =
		rounding === "floor" ? n / d : rounding === "ceil" ? (n + d - 1n) / d : (2n * n + d) / (2n * d);
	const result = Number(value);
	if (!Number.isSafeInteger(result)) throw new Error("Frame conversion exceeds safe integer range");
	return result;
}
export function rangeDuration(
	sourceIn: number,
	sourceOut: number,
	from: RationalRate,
	to: RationalRate,
): number {
	return convertFrames(sourceOut, from, to) - convertFrames(sourceIn, from, to);
}
export function framesToSamples(frames: number, rate: RationalRate, sampleRate: number): number {
	return convertFrames(frames, rate, { numerator: sampleRate, denominator: 1 });
}
export function isDropFrameRate(rate: RationalRate): boolean {
	return (
		BigInt(rate.numerator) * 1001n === BigInt(rate.denominator) * 30000n ||
		BigInt(rate.numerator) * 1001n === BigInt(rate.denominator) * 60000n
	);
}
export function timecodeFrames(
	timecode: string,
	rate: RationalRate,
	dropFrame = timecode.includes(";"),
): number {
	if (dropFrame && !isDropFrameRate(rate)) throw new Error("Drop-frame requires 30000/1001 or 60000/1001");
	if (timecode.includes(";") !== dropFrame)
		throw new Error("Timecode separator disagrees with drop-frame metadata");
	const value = timecodeToFrames(timecode, {
		timecodeRate: Math.round(rate.numerator / rate.denominator),
		dropFrame,
	});
	if (value === null) throw new Error(`Invalid source/timeline timecode: ${timecode}`);
	return value;
}
