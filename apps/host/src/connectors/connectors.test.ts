import { chmod, mkdtemp, rm, stat, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { type CredentialStore, hostId, LinuxCredentialStore } from "./credentials.ts";
import { type DownloadSink, DriveConnector, type DriveFile, listDriveFolders } from "./drive.ts";
import { PlanModel } from "./model.ts";
import { HostOAuth, OPENAI_SCOPES } from "./oauth.ts";

class MemoryStore implements CredentialStore {
	values = new Map<string, string>();
	async read(key: string) {
		return this.values.get(key) ?? null;
	}
	async write(key: string, value: string) {
		this.values.set(key, value);
	}
	async remove(key: string) {
		this.values.delete(key);
	}
}
const signal = () => new AbortController().signal;
const json = (value: unknown, status = 200) =>
	new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
const token = {
	access_token: "test-access",
	refresh_token: "test-refresh",
	id_token: "test-identity",
	expires_in: 3600,
	scope: OPENAI_SCOPES,
	token_type: "Bearer",
};

describe("host sign-in", () => {
	it("stores Linux secrets with private permissions and rejects symlink or public files", async () => {
		const directory = await mkdtemp(join(tmpdir(), "kinema-credentials-"));
		try {
			const store = new LinuxCredentialStore(directory);
			await store.write("oauth-openai", "fixture-secret");
			expect((await stat(join(directory, "oauth-openai"))).mode & 0o777).toBe(0o600);
			expect(await store.read("oauth-openai")).toBe("fixture-secret");
			await symlink(join(directory, "oauth-openai"), join(directory, "alias"));
			await expect(store.read("alias")).rejects.toThrow();
			await chmod(join(directory, "oauth-openai"), 0o644);
			await expect(store.read("oauth-openai")).rejects.toThrow("Unsafe");
			await store.remove("oauth-openai");
			expect(await store.read("oauth-openai")).toBeNull();
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	});
	it("cannot restore a disconnected session from an in-flight refresh", async () => {
		const store = new MemoryStore();
		let finish: ((response: Response) => void) | undefined;
		let started: (() => void) | undefined;
		const pending = new Promise<void>((resolve) => {
			started = resolve;
		});
		const oauth = new HostOAuth(store, undefined, async (url) => {
			if (String(url).endsWith("/token")) {
				started?.();
				return new Promise<Response>((resolve) => {
					finish = resolve;
				});
			}
			return json({}, 400);
		});
		await oauth.provisionOpenAI({
			clientId: "issued",
			accessToken: "expired",
			refreshToken: "refresh",
			expiresAt: 1,
			scope: OPENAI_SCOPES,
			backgroundConsentAt: 1,
		});
		const refreshing = oauth.accessToken("openai");
		const rejected = refreshing.then(
			() => null,
			(error: Error) => error,
		);
		await pending;
		await oauth.disconnect("openai");
		finish?.(json(token));
		expect((await rejected)?.message).toContain("disconnected");
		expect(await store.read("oauth-openai")).toBeNull();
	});

	it("persists one opaque host ID and preserves it during Linux provisioning", async () => {
		const store = new MemoryStore();
		const ids = await Promise.all([hostId(store), hostId(store)]);
		expect(ids[0]).toMatch(/^urn:uuid:/);
		expect(ids[0]).toBe(ids[1]);
		const oauth = new HostOAuth(store);
		await oauth.provisionOpenAI({
			clientId: "issued",
			accessToken: "a",
			refreshToken: "r",
			scope: OPENAI_SCOPES,
			expiresAt: 1,
			backgroundConsentAt: 1,
		});
		expect(await hostId(store)).toBe(ids[0]);
	});
	it("requires consent and loopback, validates state and dynamic registration", async () => {
		const store = new MemoryStore();
		const requests: URLSearchParams[] = [];
		const oauth = new HostOAuth(
			store,
			undefined,
			async (_url, init) => {
				requests.push(init?.body as URLSearchParams);
				return json(token);
			},
			async () => "owner",
		);
		await expect(oauth.begin("openai", "http://127.0.0.1:1455/auth/callback", false)).rejects.toThrow(
			"consent",
		);
		await expect(oauth.begin("openai", "https://example.com/auth/callback", true)).rejects.toThrow(
			"loopback",
		);
		const url = new URL(await oauth.begin("openai", "http://127.0.0.1:1455/auth/callback", true));
		expect(url.searchParams.get("client_id")).toBe("dynamic_agent_client");
		expect(url.searchParams.get("code_challenge_method")).toBe("S256");
		expect(url.searchParams.get("ext_agent_host_id")).toBe(await hostId(store));
		await expect(
			oauth.complete(new URL("http://127.0.0.1:1455/auth/callback?state=wrong&code=c")),
		).rejects.toThrow("state");
		const callback = new URL("http://127.0.0.1:1455/auth/callback");
		callback.search = new URLSearchParams({
			state: url.searchParams.get("state") ?? "",
			code: "code",
			client_id: "issued",
		}).toString();
		await oauth.complete(callback);
		expect(requests[0]?.get("client_id")).toBe("issued");
		expect(requests[0]?.get("code_verifier")).toBeTruthy();
		expect(await oauth.accessToken("openai")).toBe("test-access");
		await expect(oauth.complete(callback)).rejects.toThrow("state");
	});
	it("rejects a missing issued registration and missing plan scope", async () => {
		const oauth = new HostOAuth(
			new MemoryStore(),
			undefined,
			async () => json({ ...token, scope: "openid" }),
			async () => "owner",
		);
		for (const issued of [false, true]) {
			const url = new URL(await oauth.begin("openai", "http://127.0.0.1:1455/auth/callback", true));
			const callback = new URL("http://127.0.0.1:1455/auth/callback");
			callback.search = new URLSearchParams({
				state: url.searchParams.get("state") ?? "",
				code: "code",
				...(issued ? { client_id: "issued" } : {}),
			}).toString();
			await expect(oauth.complete(callback)).rejects.toThrow(issued ? "grant" : "client ID");
		}
	});
	it("serializes rotating refresh and disconnect clears tokens even if revocation fails", async () => {
		const store = new MemoryStore();
		let refreshes = 0;
		const oauth = new HostOAuth(store, undefined, async (url) => {
			if (String(url).endsWith("/token")) {
				refreshes++;
				await Promise.resolve();
				return json(token);
			}
			return json({}, 400);
		});
		await oauth.provisionOpenAI({
			clientId: "issued",
			accessToken: "expired",
			refreshToken: "refresh",
			expiresAt: 1,
			scope: OPENAI_SCOPES,
			backgroundConsentAt: 1,
		});
		expect(await Promise.all([oauth.accessToken("openai"), oauth.accessToken("openai")])).toEqual([
			"test-access",
			"test-access",
		]);
		expect(refreshes).toBe(1);
		expect(await oauth.disconnect("openai")).toEqual({ revoked: false });
		await expect(oauth.accessToken("openai")).rejects.toThrow("Connect");
	});
	it("requests Drive content readonly, offline consent, never drive.file", async () => {
		const oauth = new HostOAuth(new MemoryStore(), {
			clientId: "google-client",
			clientSecret: "test-secret",
		});
		const url = new URL(await oauth.begin("drive", "http://127.0.0.1:1455/auth/callback", true));
		expect(url.searchParams.get("scope")).toBe("https://www.googleapis.com/auth/drive.readonly");
		expect(url.searchParams.get("access_type")).toBe("offline");
		expect(url.searchParams.has("client_secret")).toBe(false);
	});
});

const root: DriveFile = { id: "root", name: "shoot", mimeType: "application/vnd.google-apps.folder" };
const clip: DriveFile = {
	id: "clip",
	name: "opaque.mov",
	mimeType: "video/quicktime",
	parents: ["root"],
	version: "1",
	size: "4",
	capabilities: { canDownload: true },
};
function driveFixture(
	options: {
		includeDescendants?: boolean;
		files?: DriveFile[];
		list?: (page: string | null) => unknown;
		download?: (range: string) => Response;
	} = {},
) {
	const files = new Map([root, clip, ...(options.files ?? [])].map((file) => [file.id, file]));
	let authorized = true;
	const reads: string[] = [];
	const connector = new DriveConnector(
		{
			projectId: "p",
			connectionId: "c",
			rootId: "root",
			includeDescendants: options.includeDescendants ?? true,
		},
		{
			async authorize() {
				if (!authorized) throw new Error("revoked");
			},
			async accessToken() {
				return "host-only-token";
			},
		},
		async (input, init) => {
			const url = new URL(String(input));
			reads.push(url.toString());
			if (url.searchParams.get("alt") === "media")
				return (
					options.download?.((init?.headers as Record<string, string>).Range ?? "") ??
					new Response(new Uint8Array([1, 2, 3, 4]), {
						status: 206,
						headers: { "content-range": "bytes 0-3/4" },
					})
				);
			if (url.pathname.endsWith("/files"))
				return json(options.list?.(url.searchParams.get("pageToken")) ?? { files: [clip] });
			return json(files.get(url.pathname.split("/").at(-1) ?? ""));
		},
	);
	return {
		connector,
		files,
		reads,
		revoke: () => {
			authorized = false;
		},
	};
}
function sinkFixture(offset = 0, version = "1") {
	let promoted = false;
	const writes: Uint8Array[] = [];
	const sink: DownloadSink = {
		async begin() {
			return { offset, version };
		},
		async append(bytes) {
			writes.push(bytes);
		},
		async verifyAndPromote() {
			promoted = true;
			return { mediaId: "local", sha256: "verified" };
		},
		async release() {},
	};
	return { sink, writes, promoted: () => promoted };
}
const budget = () => ({ remainingBytes: 16, maxFileBytes: 16, chunkBytes: 4 });
describe("Drive folder picker", () => {
	it("lists only folder metadata across shared and personal drives with opaque pagination", async () => {
		const result = await listDriveFolders("test", "page+2", signal(), async (input, init) => {
			const url = new URL(String(input));
			expect(url.origin).toBe("https://www.googleapis.com");
			expect(url.searchParams.get("q")).toBe(
				"mimeType = 'application/vnd.google-apps.folder' and trashed = false",
			);
			expect(url.searchParams.get("corpora")).toBe("allDrives");
			expect(url.searchParams.get("includeItemsFromAllDrives")).toBe("true");
			expect(url.searchParams.get("pageToken")).toBe("page+2");
			expect(init?.redirect).toBe("error");
			expect(new Headers(init?.headers).get("authorization")).toBe("Bearer test");
			return json({
				files: [{ ...root, trashed: false, parents: ["parent"], owners: ["private"] }],
				nextPageToken: "next",
				incompleteSearch: true,
			});
		});
		expect(result).toEqual({
			folders: [{ id: "root", name: "shoot", parentId: "parent" }],
			nextPageToken: "next",
			incomplete: true,
		});
	});
	it("rejects unexpected content, loops and expired authorization", async () => {
		for (const body of [
			{ files: [clip] },
			{ files: [{ ...root, trashed: true }] },
			{ files: [], nextPageToken: "same" },
		])
			await expect(listDriveFolders("test", "same", signal(), async () => json(body))).rejects.toThrow(
				"invalid folder list",
			);
		await expect(listDriveFolders("test", undefined, signal(), async () => json({}, 401))).rejects.toThrow(
			"expired",
		);
	});
});

describe("root-scoped Drive", () => {
	it("requests only scoped thumbnails without sending the token to the image host", async () => {
		let previews = 0;
		const photo = { ...clip, thumbnailLink: "https://lh3.googleusercontent.com/thumb" };
		const connector = new DriveConnector(
			{ projectId: "p", connectionId: "c", rootId: "root", includeDescendants: true },
			{ authorize: async () => {}, accessToken: async () => "private" },
			async (input, init) => {
				const url = new URL(input);
				if (url.hostname === "www.googleapis.com") return json(url.pathname.endsWith("/root") ? root : photo);
				expect(init?.headers).toBeUndefined();
				expect(init?.redirect).toBe("error");
				previews++;
				return new Response(new Uint8Array([255, 216, 255, 1]), {
					headers: { "content-type": "image/jpeg" },
				});
			},
		);
		expect((await connector.thumbnail("clip", "1", signal()))?.type).toBe("image/jpeg");
		expect(await connector.thumbnail("clip", "2", signal())).toBeNull();
		photo.thumbnailLink = "https://lh3.googleusercontent.com.example.org/thumb";
		expect(await connector.thumbnail("clip", "1", signal())).toBeNull();
		expect(previews).toBe(1);
	});
	it("collects every page and ignores shortcuts and trash", async () => {
		const fixture = driveFixture({
			list: (page) =>
				page
					? {
							files: [
								{ ...clip, id: "new", name: "newly-uploaded.mov" },
								{ ...clip, id: "trash", trashed: true },
							],
						}
					: {
							files: [clip, { ...clip, id: "shortcut", mimeType: "application/vnd.google-apps.shortcut" }],
							nextPageToken: "second",
						},
		});
		let entries: readonly unknown[] = [];
		expect(
			await fixture.connector.scan(
				{
					async completeScan(_grant, found) {
						entries = found;
					},
				},
				signal(),
			),
		).toBe(2);
		expect(entries).toHaveLength(2);
		expect(entries[0]).toMatchObject({ folderName: "shoot", mimeType: "video/quicktime" });
	});
	it("never commits a partial scan as complete", async () => {
		const fixture = driveFixture({ list: () => ({ files: [clip], nextPageToken: "next" }) });
		let committed = false;
		await expect(
			fixture.connector.scan(
				{
					async completeScan() {
						committed = true;
					},
				},
				signal(),
				{ files: 100, pages: 1 },
			),
		).rejects.toThrow("previous catalogue retained");
		expect(committed).toBe(false);
	});
	it("rejects moved, trashed and shortcut files before content reads", async () => {
		for (const changed of [
			{ ...clip, parents: ["outside"] },
			{ ...clip, trashed: true },
			{ ...clip, mimeType: "application/vnd.google-apps.shortcut" },
		]) {
			const fixture = driveFixture({ files: [changed, { ...root, id: "outside" }] });
			await expect(
				fixture.connector.download("clip", "1", sinkFixture().sink, budget(), signal()),
			).rejects.toThrow();
			expect(fixture.reads.some((url) => url.includes("alt=media"))).toBe(false);
		}
	});
	it("enforces descendant policy and rechecks grant on every read", async () => {
		const fixture = driveFixture({
			includeDescendants: false,
			files: [
				{ ...root, id: "child", parents: ["root"] },
				{ ...clip, parents: ["child"] },
			],
		});
		await expect(fixture.connector.authorizedFile("clip", signal())).rejects.toThrow("descendants");
		fixture.revoke();
		await expect(fixture.connector.authorizedFile("root", signal())).rejects.toThrow("revoked");
	});
	it("downloads a bounded range and only then promotes verified originals", async () => {
		const fixture = driveFixture();
		const sink = sinkFixture();
		const limits = budget();
		expect(await fixture.connector.download("clip", "1", sink.sink, limits, signal())).toEqual({
			mediaId: "local",
			sha256: "verified",
		});
		expect(sink.writes).toHaveLength(1);
		expect(sink.promoted()).toBe(true);
		expect(limits.remainingBytes).toBe(12);
	});
	it("rejects resume changes, ignored ranges, version changes and exhausted budgets", async () => {
		const fixture = driveFixture();
		await expect(
			fixture.connector.download("clip", "1", sinkFixture(2, "old").sink, budget(), signal()),
		).rejects.toThrow("Resume version");
		await expect(
			fixture.connector.download("clip", "old", sinkFixture().sink, budget(), signal()),
		).rejects.toThrow("changed");
		await expect(
			fixture.connector.download(
				"clip",
				"1",
				sinkFixture().sink,
				{ ...budget(), remainingBytes: 1 },
				signal(),
			),
		).rejects.toThrow("budget");
		const ignored = driveFixture({ download: () => new Response(new Uint8Array(4)) });
		await expect(
			ignored.connector.download("clip", "1", sinkFixture().sink, budget(), signal()),
		).rejects.toThrow("bounded range");
		const changing = driveFixture({
			download: () => {
				changing.files.set("clip", { ...clip, version: "2" });
				return new Response(new Uint8Array(4), { status: 206, headers: { "content-range": "bytes 0-3/4" } });
			},
		});
		const sink = sinkFixture();
		await expect(changing.connector.download("clip", "1", sink.sink, budget(), signal())).rejects.toThrow(
			"changed",
		);
		expect(sink.promoted()).toBe(false);
	});
	it("disconnect stops subsequent external reads", async () => {
		const fixture = driveFixture();
		fixture.connector.stop();
		await expect(fixture.connector.authorizedFile("clip", signal())).rejects.toThrow();
		expect(fixture.reads).toHaveLength(0);
	});
});

function completed(text = "OK") {
	return new Response(
		`data: ${JSON.stringify({ type: "response.completed", response: { status: "completed", output: [{ type: "message", content: [{ type: "output_text", text }] }], usage: { input_tokens: 10, output_tokens: 2 } } })}\n\n`,
		{ headers: { "content-type": "text/event-stream" } },
	);
}
describe("plan model capability", () => {
	it("discovers the actual slug, proves High and uses only public Responses", async () => {
		const requests: Record<string, unknown>[] = [];
		const model = new PlanModel(
			async () => "plan-token",
			async (url, init) => {
				if (String(url).endsWith("/models"))
					return json({
						models: [{ display_name: "GPT-6.3-Astra", slug: "account-issued-slug", visibility: "list" }],
					});
				requests.push(JSON.parse(String(init?.body)));
				return completed();
			},
		);
		await expect(model.turn([], "", signal())).rejects.toThrow("Verify");
		expect(await model.verifyCapability(signal())).toEqual({
			displayName: "GPT-6.3-Astra",
			slug: "account-issued-slug",
		});
		await model.turn([{ role: "user", content: "hello" }], "safe", signal());
		expect(requests[0]).toMatchObject({
			model: "account-issued-slug",
			reasoning: { effort: "high" },
			store: false,
			stream: true,
		});
		expect(requests[0]).not.toHaveProperty("max_output_tokens");
		expect(requests[0]).not.toHaveProperty("background");
		await expect(
			model.turn(
				[
					{
						role: "user",
						content: [{ type: "input_image", image_url: "https://outside.example/video.mp4", detail: "low" }],
					},
				],
				"safe",
				signal(),
			),
		).rejects.toThrow("audio and video");
	});
	it("streams long animations while guarding individual events", async () => {
		let oversized = false;
		const model = new PlanModel(
			async () => "token",
			async (url) => {
				if (String(url).endsWith("/models"))
					return json({ models: [{ display_name: "GPT-6.3 Astra", slug: "actual", visibility: "list" }] });
				const deltas = 'data: {"type":"response.output_text.delta","delta":"x"}\n\n'.repeat(100);
				const writing = ['{"pro', 'gram":"']
					.map((delta) => `data: ${JSON.stringify({ type: "response.output_text.delta", delta })}\n\n`)
					.join("");
				return new Response(deltas + writing + (await completed(oversized ? "x".repeat(513) : "OK").text()));
			},
			512,
		);
		await model.verifyCapability(signal());
		let writing = 0;
		expect(
			(
				await model.turn([], "", signal(), async () => {
					writing++;
				})
			).text,
		).toBe("OK");
		expect(writing).toBe(1);
		oversized = true;
		await expect(model.turn([], "", signal())).rejects.toThrow("Oversized model event");
	});
	it("reports usage limits without exposing provider messages", async () => {
		const model = new PlanModel(
			async () => "token",
			async () => new Response("private", { status: 429 }),
		);
		await expect(model.verifyCapability(signal())).rejects.toMatchObject({
			code: "model_limited",
			status: 429,
		});
		expect(model.verified).toBe(false);
	});
	it("refuses fallback or interrupted completion", async () => {
		const missing = new PlanModel(
			async () => "token",
			async () => json({ models: [{ display_name: "Other", slug: "other", visibility: "list" }] }),
		);
		await expect(missing.verifyCapability(signal())).rejects.toThrow("not available");
		const incomplete = new PlanModel(
			async () => "token",
			async (url) =>
				String(url).endsWith("/models")
					? json({ models: [{ display_name: "GPT-6.3 Astra", slug: "actual", visibility: "list" }] })
					: new Response('data: {"type":"response.output_text.delta","delta":"OK"}\n\n'),
		);
		await expect(incomplete.verifyCapability(signal())).rejects.toThrow("response.completed");
		await expect(incomplete.turn([], "", signal())).rejects.toThrow("Verify");
	});
});
