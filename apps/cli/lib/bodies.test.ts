import { describe, expect, test } from "bun:test";
import { buildCreateKeyBody, buildCreateWebhookBody } from "./bodies.ts";
import { UsageError } from "./errors.ts";

describe("keys create body", () => {
	test("built from every flag", () => {
		expect(
			buildCreateKeyBody({
				name: "review-bot",
				scopes: ["comments:read,comments:write", "videos:read"],
				folder: ["fld_1", "fld_2,fld_3"],
				kind: "cut",
				ip: ["10.0.0.0/8"],
				"rate-limit": "120",
				"expires-days": "30",
			}),
		).toEqual({
			name: "review-bot",
			scopes: ["comments:read", "comments:write", "videos:read"],
			constraints: {
				folderIds: ["fld_1", "fld_2", "fld_3"],
				videoKinds: ["cut"],
				allowedIps: ["10.0.0.0/8"],
				rateLimitPerMinute: 120,
			},
			expiresInDays: 30,
		});
	});

	test("a preset alone gets the contract's defaults: no constraints, 90 days", () => {
		expect(buildCreateKeyBody({ name: "ro", preset: "read-only" })).toEqual({
			name: "ro",
			preset: "read-only",
			constraints: { folderIds: null, videoKinds: null, allowedIps: null, rateLimitPerMinute: null },
			expiresInDays: 90,
		});
	});

	test("--expires-days never means no expiry", () => {
		expect(
			buildCreateKeyBody({ name: "ci", preset: "uploader", "expires-days": "never" }).expiresInDays,
		).toBeNull();
	});

	test("bad flags are usage errors before any request", () => {
		const bad = [
			{},
			{ name: "x" },
			{ name: "x", preset: "admin" },
			{ name: "x", scopes: ["videos:read,videos:fly"] },
			{ name: "x", preset: "full", kind: "trailer" },
			{ name: "x", preset: "full", "rate-limit": "601" },
			{ name: "x", preset: "full", "rate-limit": "fast" },
			{ name: "x", preset: "full", "expires-days": "0" },
		];
		for (const values of bad) expect(() => buildCreateKeyBody(values)).toThrow(UsageError);
	});
});

describe("webhooks create body", () => {
	test("types and folders", () => {
		expect(
			buildCreateWebhookBody({
				url: "https://example.com/hook",
				types: ["video.ready,comment.created"],
				folder: ["p1"],
			}),
		).toEqual({
			url: "https://example.com/hook",
			eventTypes: ["video.ready", "comment.created"],
			folderIds: ["p1"],
		});
	});

	test("only https, only known event types", () => {
		expect(() => buildCreateWebhookBody({ url: "http://example.com/hook" })).toThrow(UsageError);
		expect(() => buildCreateWebhookBody({ url: "https://example.com", types: ["video.exploded"] })).toThrow(
			"unknown --types",
		);
	});
});
