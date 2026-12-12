// HTTP range, conditional-request and etag helpers for the local R2
// (r2-store.ts): an R2 range or a Range header (parsed by
// shared/byte-range.ts) resolved against an object's size, If-* headers read
// as an R2 condition, and the condition checked against an object's etag and
// upload time. Errors are R2StoreErrors, so the S3 emulator answers them with
// the matching status.
import { parseByteRange } from "../shared/byte-range.ts";
import { type R2Conditional, type R2Range, R2StoreError } from "./r2-types.ts";

/** "abc", "\"abc\"" and "W/\"abc\"" all compare as abc. */
export function bareEtag(etag: string): string {
	return etag
		.trim()
		.replace(/^W\//, "")
		.replace(/^"(.*)"$/, "$1");
}

/** A Range header as an R2 range: InvalidRange when unsatisfiable, InvalidArgument when it isn't one range. */
export function parseRangeHeader(
	header: string | null,
	size: number,
): { offset: number; length: number } | null {
	if (!header) return null;
	const range = parseByteRange(header, size);
	if (range === "unsatisfiable")
		throw new R2StoreError("InvalidRange", "The requested range is not satisfiable.");
	if (!range) throw new R2StoreError("InvalidArgument", `Unsupported Range header: ${header}`);
	return { offset: range.start, length: range.end - range.start + 1 };
}

export function resolveRange(range: R2Range, size: number): { offset: number; length: number } {
	if ("suffix" in range && range.suffix !== undefined) {
		if (!Number.isInteger(range.suffix) || range.suffix < 0) {
			throw new R2StoreError("InvalidArgument", "range.suffix must be a non-negative integer.");
		}
		const length = Math.min(range.suffix, size);
		return { offset: size - length, length };
	}
	const r = range as { offset?: number; length?: number };
	const offset = r.offset ?? 0;
	if (!Number.isInteger(offset) || offset < 0) {
		throw new R2StoreError("InvalidArgument", "range.offset must be a non-negative integer.");
	}
	if (r.length !== undefined && (!Number.isInteger(r.length) || r.length < 0)) {
		throw new R2StoreError("InvalidArgument", "range.length must be a non-negative integer.");
	}
	if (offset > size || (offset === size && size > 0)) {
		throw new R2StoreError("InvalidRange", "The requested range is not satisfiable.");
	}
	const length = Math.min(r.length ?? size - offset, size - offset);
	return { offset, length };
}

export function conditionFromHeaders(headers: Headers): R2Conditional {
	const out: R2Conditional = {};
	const ifMatch = headers.get("if-match");
	const ifNoneMatch = headers.get("if-none-match");
	const ifModifiedSince = headers.get("if-modified-since");
	const ifUnmodifiedSince = headers.get("if-unmodified-since");
	if (ifMatch) out.etagMatches = ifMatch;
	if (ifNoneMatch) out.etagDoesNotMatch = ifNoneMatch;
	if (ifModifiedSince && !Number.isNaN(Date.parse(ifModifiedSince)))
		out.uploadedAfter = new Date(ifModifiedSince);
	if (ifUnmodifiedSince && !Number.isNaN(Date.parse(ifUnmodifiedSince))) {
		out.uploadedBefore = new Date(ifUnmodifiedSince);
	}
	out.secondsGranularity = true;
	return out;
}

function etagListMatches(list: string, etag: string): boolean {
	return list.split(",").some((candidate) => {
		const trimmed = candidate.trim();
		return trimmed === "*" || bareEtag(trimmed) === etag;
	});
}

/** HTTP precondition semantics: an etag condition, when present, overrides its date counterpart. */
export function conditionPasses(
	condition: R2Conditional,
	current: { etag: string; uploaded: number } | null,
): boolean {
	if (!current) return condition.etagMatches === undefined && condition.uploadedBefore === undefined;
	const seconds = condition.secondsGranularity === true;
	const uploaded = seconds ? Math.floor(current.uploaded / 1000) * 1000 : current.uploaded;
	if (condition.etagMatches !== undefined) {
		if (!etagListMatches(condition.etagMatches, current.etag)) return false;
	} else if (condition.uploadedBefore) {
		const before = condition.uploadedBefore.getTime();
		if (seconds ? uploaded > before : uploaded >= before) return false;
	}
	if (condition.etagDoesNotMatch !== undefined) {
		if (etagListMatches(condition.etagDoesNotMatch, current.etag)) return false;
	} else if (condition.uploadedAfter && uploaded <= condition.uploadedAfter.getTime()) {
		return false;
	}
	return true;
}
