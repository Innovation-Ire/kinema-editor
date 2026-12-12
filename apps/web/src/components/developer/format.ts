import type { ApiKey, ApiKeyConstraints } from "#shared/api.ts";

/* Dates, statuses and summaries for the developer settings pages. */

/**
 * The API host (bearer keys, no Cloudflare Access): VITE_API_ORIGIN at build
 * time (vite.config.ts fills it from the deployment's API_ORIGIN), else this
 * page's own origin, which serves the same Worker.
 */
export const API_HOST: string =
	import.meta.env.VITE_API_ORIGIN || (typeof window === "undefined" ? "" : window.location.origin);
export const API_BASE_URL = `${API_HOST}/api`;
export const MCP_URL = `${API_HOST}/mcp`;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const relative = new Intl.RelativeTimeFormat("en", { numeric: "auto" });

/* "just now", "5 minutes ago", "in 3 days"; past a month, the date. */
export function relativeTime(at: number, now: number) {
	const diff = at - now;
	const abs = Math.abs(diff);
	if (abs < MINUTE) return diff <= 0 ? "just now" : "in a moment";
	if (abs < HOUR) return relative.format(Math.round(diff / MINUTE), "minute");
	if (abs < DAY) return relative.format(Math.round(diff / HOUR), "hour");
	if (abs < 30 * DAY) return relative.format(Math.round(diff / DAY), "day");
	return shortDate(at, now);
}

export function shortDate(at: number, now: number) {
	const date = new Date(at);
	const sameYear = date.getFullYear() === new Date(now).getFullYear();
	return date.toLocaleDateString("en-GB", {
		day: "numeric",
		month: "short",
		year: sameYear ? undefined : "numeric",
	});
}

export function fullDateTime(at: number) {
	return new Date(at).toLocaleString("en-GB", {
		day: "numeric",
		month: "short",
		year: "numeric",
		hour: "2-digit",
		minute: "2-digit",
		second: "2-digit",
	});
}

export type KeyStatus = "active" | "expired" | "revoked";

export function keyStatus(key: ApiKey, now: number): KeyStatus {
	if (key.revokedAt !== null) return "revoked";
	if (key.expiresAt !== null && key.expiresAt <= now) return "expired";
	return "active";
}

/* The hint is the start of the secret ("knm_" and 8 characters); keys made
   before Better Auth have the secret's first and last four ("Ab3d...x9Qz"). */
export function keyHint(key: ApiKey) {
	const hint = key.hint.trim();
	if (hint.includes("…") || hint.includes("...")) return hint.replace("...", "…");
	if (hint.startsWith("knm_")) return `${hint}…`;
	if (hint.length === 8) return `${hint.slice(0, 4)}…${hint.slice(4)}`;
	return hint;
}

export const DEFAULT_RATE_LIMIT = 300;
export const MAX_RATE_LIMIT = 600;

/* One short line per limit that is set; nothing for the defaults. */
export function constraintParts(constraints: ApiKeyConstraints) {
	const parts: string[] = [];
	if (constraints.folderIds) {
		const count = constraints.folderIds.length;
		parts.push(count === 1 ? "1 folder" : `${count} folders`);
	}
	if (constraints.videoKinds && constraints.videoKinds.length === 1) {
		parts.push(constraints.videoKinds[0] === "cut" ? "Cuts only" : "Raw footage only");
	}
	if (constraints.allowedIps) {
		const count = constraints.allowedIps.length;
		parts.push(count === 1 ? "1 IP range" : `${count} IP ranges`);
	}
	if (constraints.rateLimitPerMinute !== null) parts.push(`${constraints.rateLimitPerMinute}/min`);
	return parts;
}

export function constraintsSummary(constraints: ApiKeyConstraints) {
	const parts = constraintParts(constraints);
	return parts.length === 0 ? "All folders, no limits" : parts.join(" · ");
}

/* IPv4 or IPv6, with an optional prefix length: "203.0.113.7",
   "203.0.113.0/24", "2001:db8::/32". */
export function isValidCidr(value: string) {
	const [address, prefix, extra] = value.trim().split("/");
	if (extra !== undefined || !address) return false;
	if (address.includes(":")) {
		if (!isIpv6(address)) return false;
		return prefix === undefined || isPrefix(prefix, 128);
	}
	if (!isIpv4(address)) return false;
	return prefix === undefined || isPrefix(prefix, 32);
}

function isPrefix(value: string, max: number) {
	if (!/^\d{1,3}$/.test(value)) return false;
	const number = Number(value);
	return number >= 0 && number <= max;
}

function isIpv4(value: string) {
	const parts = value.split(".");
	return (
		parts.length === 4 &&
		parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255 && String(Number(part)) === part)
	);
}

function isIpv6(value: string) {
	const halves = value.split("::");
	if (halves.length > 2) return false;
	const groups = halves.flatMap((half) => (half === "" ? [] : half.split(":")));
	/* An embedded IPv4 tail ("::ffff:192.0.2.1") counts as two groups. */
	const last = groups.at(-1);
	let count = groups.length;
	if (last?.includes(".")) {
		if (!isIpv4(last)) return false;
		groups.pop();
		count += 1;
	}
	if (!groups.every((group) => /^[0-9a-f]{1,4}$/i.test(group))) return false;
	return halves.length === 2 ? count < 8 : count === 8;
}
