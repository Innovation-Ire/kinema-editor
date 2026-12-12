// Request bodies built from command-line flags, validated with the contract's
// own schemas so a bad flag is a usage error (exit 2) before any request.

import { z } from "zod";
import { createApiKeyBody, createWebhookBody, EVENT_TYPES, SCOPE_PRESETS, SCOPES } from "#shared/api.ts";
import { VIDEO_KINDS } from "#shared/contract.ts";
import { UsageError } from "./errors.ts";

export type Values = Record<string, string | boolean | string[] | undefined>;

export function str(values: Values, key: string): string | undefined {
	const v = values[key];
	if (Array.isArray(v)) return v.at(-1);
	return typeof v === "string" ? v : undefined;
}

/** A repeatable, comma-separable flag (`--folder a --folder b,c`) as a list; undefined when absent. */
export function list(values: Values, key: string): string[] | undefined {
	const v = values[key];
	if (v === undefined || typeof v === "boolean") return undefined;
	const items = (Array.isArray(v) ? v : [v])
		.flatMap((s) => s.split(","))
		.map((s) => s.trim())
		.filter(Boolean);
	return items.length > 0 ? items : undefined;
}

export function int(values: Values, key: string, command: string): number | undefined {
	const text = str(values, key);
	if (text === undefined) return undefined;
	if (!/^\d+$/.test(text)) throw new UsageError(`--${key} must be a whole number`, command);
	return Number(text);
}

function oneOf<T extends string>(items: string[], allowed: readonly T[], flag: string, command: string): T[] {
	const bad = items.filter((item) => !(allowed as readonly string[]).includes(item));
	if (bad.length > 0) {
		throw new UsageError(`unknown ${flag} value ${bad.join(", ")}; expected ${allowed.join(", ")}`, command);
	}
	return items as T[];
}

export function validated<S extends z.ZodType>(schema: S, body: unknown, command: string): z.output<S> {
	const result = schema.safeParse(body);
	if (!result.success) throw new UsageError(z.prettifyError(result.error).replace(/\n/g, "; "), command);
	return result.data;
}

/**
 * `kinema keys create --name n (--preset p | --scopes a,b) [--folder id]...
 * [--kind cut,raw] [--ip cidr]... [--rate-limit n] [--expires-days n|never]`
 */
export function buildCreateKeyBody(values: Values): z.output<typeof createApiKeyBody> {
	const command = "keys";
	const name = str(values, "name");
	if (!name) throw new UsageError("--name is required", command);
	const preset = str(values, "preset");
	const presets = Object.keys(SCOPE_PRESETS);
	if (preset !== undefined && !presets.includes(preset)) {
		throw new UsageError(`unknown preset ${preset}; expected ${presets.join(", ")}`, command);
	}
	const scopes = list(values, "scopes");
	if (!preset && !scopes) {
		throw new UsageError(`pass --preset (${presets.join(", ")}) or --scopes <scope,...>`, command);
	}
	const expires = str(values, "expires-days");
	let expiresInDays: number | null | undefined;
	if (expires === "never") expiresInDays = null;
	else if (expires !== undefined) expiresInDays = int(values, "expires-days", command);
	const kinds = list(values, "kind");
	return validated(
		createApiKeyBody,
		{
			name,
			...(scopes ? { scopes: oneOf(scopes, SCOPES, "--scopes", command) } : {}),
			...(preset ? { preset } : {}),
			constraints: {
				folderIds: list(values, "folder") ?? null,
				videoKinds: kinds ? oneOf(kinds, VIDEO_KINDS, "--kind", command) : null,
				allowedIps: list(values, "ip") ?? null,
				rateLimitPerMinute: int(values, "rate-limit", command) ?? null,
			},
			...(expiresInDays === undefined ? {} : { expiresInDays }),
		},
		command,
	);
}

/** `kinema webhooks create --url https://... [--types a,b] [--folder id]... [--description text]` */
export function buildCreateWebhookBody(values: Values): z.output<typeof createWebhookBody> {
	const command = "webhooks";
	const url = str(values, "url");
	if (!url) throw new UsageError("--url is required", command);
	const types = list(values, "types");
	const description = str(values, "description");
	return validated(
		createWebhookBody,
		{
			url,
			...(description ? { description } : {}),
			eventTypes: types ? oneOf(types, EVENT_TYPES, "--types", command) : null,
			folderIds: list(values, "folder") ?? null,
		},
		command,
	);
}
