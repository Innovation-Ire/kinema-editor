import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { checkWebhookUrl } from "../../../worker/events/url-safety.ts";

export const MUSIC_NOTICE =
	"Openverse reports these tracks as CC0 1.0. Music classification may be inferred from title/tags. Downloads may be previews, not originals. Metadata is not legal clearance; verify the source, provider terms and third-party rights before publishing.";
export const MUSIC_API = "https://api.openverse.org/v1/audio/";
export const musicId = z.string().uuid();
export const MUSIC_MIN_DURATION_MS = 30_000;
const MUSIC_WORDS =
	/\b(music|musical|piano|guitar|melody|melodic|instrumental|soundtrack|song|orchestral|synth|ambient|jazz|classical|lofi|lo-fi|beat|beats)\b/i;
export class MusicError extends Error {
	constructor(
		readonly code: string,
		message: string,
		readonly status: 400 | 404 | 409 | 413 | 429 | 502 | 503 | 504,
		readonly retryAfter?: number,
	) {
		super(message);
	}
}
export function publicUrl(raw: string): string {
	const check = checkWebhookUrl(raw);
	if (!check.ok || new URL(raw).port || new URL(raw).hash)
		throw new MusicError("invalid_music_url", "Music URLs must use public HTTPS hosts on port 443.", 400);
	return check.url;
}
const trackSchema = z.object({
	id: musicId,
	title: z.string().max(1000),
	creator: z.string().max(1000).nullable(),
	creator_url: z.string().max(4096).nullable().optional(),
	url: z.string().max(4096),
	foreign_landing_url: z.string().max(4096),
	license: z.literal("cc0"),
	license_version: z.literal("1.0"),
	license_url: z.literal("https://creativecommons.org/publicdomain/zero/1.0/"),
	provider: z.string().min(1).max(200),
	source: z.string().min(1).max(200),
	category: z.literal("music").nullable(),
	tags: z
		.array(z.object({ name: z.string().max(200) }))
		.max(100)
		.optional(),
	filetype: z.enum(["mp3", "wav", "flac", "m4a"]),
	duration: z
		.number()
		.finite()
		.min(MUSIC_MIN_DURATION_MS)
		.max(24 * 60 * 60 * 1000),
	mature: z.literal(false),
});
export type MusicTrack = {
	id: string;
	title: string;
	creator: string | null;
	creatorUrl: string | null;
	audioUrl: string;
	sourceUrl: string;
	license: "cc0";
	licenseVersion: "1.0";
	licenseUrl: string;
	provider: string;
	source: string;
	filetype: "mp3" | "wav" | "flac" | "m4a";
	durationMs: number;
	classification: "provider-music" | "inferred-from-title-or-tags";
	mediaQuality: "preview-hq" | "preview-lq" | "preview" | "unknown";
	qualityNotice: string;
	providerTermsUrl: string | null;
};
export function parseMusicTrack(value: unknown): MusicTrack {
	const result = trackSchema.safeParse(value);
	if (!result.success)
		throw new MusicError(
			"music_license_rejected",
			"Track must be supported music explicitly marked CC0 1.0.",
			409,
		);
	const t = result.data;
	if (t.category === null && !MUSIC_WORDS.test([t.title, ...(t.tags ?? []).map((tag) => tag.name)].join(" ")))
		throw new MusicError(
			"music_classification_rejected",
			"Uncategorized audio needs music-related title or tags and at least 30 seconds duration.",
			409,
		);
	const audioUrl = publicUrl(t.url);
	const audio = new URL(audioUrl);
	const freesound = audio.hostname === "freesound.org" || audio.hostname.endsWith(".freesound.org");
	const preview = freesound && audio.pathname.includes("/previews/");
	const mediaQuality = preview
		? /-hq\.mp3$/i.test(audio.pathname)
			? "preview-hq"
			: /-lq\.mp3$/i.test(audio.pathname)
				? "preview-lq"
				: "preview"
		: "unknown";
	return {
		id: t.id,
		title: t.title,
		creator: t.creator,
		creatorUrl: t.creator_url ? publicUrl(t.creator_url) : null,
		audioUrl,
		sourceUrl: publicUrl(t.foreign_landing_url),
		license: t.license,
		licenseVersion: t.license_version,
		licenseUrl: t.license_url,
		provider: t.provider,
		source: t.source,
		filetype: t.filetype,
		durationMs: t.duration,
		classification: t.category === "music" ? "provider-music" : "inferred-from-title-or-tags",
		mediaQuality,
		qualityNotice: preview
			? "Freesound compressed preview; not the original upload. Check source/provider terms before use."
			: "Source quality is unverified; this URL is not guaranteed to be an original upload.",
		providerTermsUrl: freesound || t.source === "freesound" ? "https://freesound.org/help/tos_web/" : null,
	};
}
export function retryAfterSeconds(value: string | null, now: number): number {
	const seconds = value && /^\d+$/.test(value) ? Number(value) : (Date.parse(value ?? "") - now) / 1000;
	return Number.isFinite(seconds) ? Math.max(1, Math.ceil(seconds)) : 60;
}
export async function boundedJson(response: Response, maxBytes = 1024 * 1024): Promise<unknown> {
	if (!response.body)
		throw new MusicError("music_unavailable", "Music service returned an empty response.", 502);
	const reader = response.body.getReader();
	const parts: Uint8Array[] = [];
	let size = 0;
	try {
		for (;;) {
			const chunk = await reader.read();
			if (chunk.done) break;
			size += chunk.value.byteLength;
			if (size > maxBytes)
				throw new MusicError("music_response_limit", "Music response exceeds the limit.", 413);
			parts.push(chunk.value);
		}
		return JSON.parse(Buffer.concat(parts).toString("utf8")) as unknown;
	} finally {
		await reader.cancel().catch(() => {});
		reader.releaseLock();
	}
}
export type MusicSearch = { tracks: MusicTrack[]; page: number; nextPage: number | null; notice: string };
export class OpenverseMusic {
	private active = 0;
	private cooldownUntil = 0;
	private readonly cache = new Map<string, { expires: number; result: MusicSearch }>();
	constructor(
		private readonly fetcher: typeof fetch = fetch,
		private readonly now = Date.now,
	) {}
	private async request(url: string, signal?: AbortSignal): Promise<unknown> {
		if (this.cooldownUntil > this.now())
			throw new MusicError(
				"music_rate_limited",
				"Openverse is rate limited; try later.",
				429,
				Math.ceil((this.cooldownUntil - this.now()) / 1000),
			);
		if (this.active >= 2)
			throw new MusicError("music_busy", "Two music requests are already active.", 429, 1);
		this.active++;
		const timeout = AbortSignal.timeout(8000);
		const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
		try {
			for (let attempt = 0; ; attempt++) {
				combined.throwIfAborted();
				if (this.cooldownUntil > this.now())
					throw new MusicError(
						"music_rate_limited",
						"Openverse is rate limited; try later.",
						429,
						Math.ceil((this.cooldownUntil - this.now()) / 1000),
					);
				const response = await this.fetcher(url, {
					signal: combined,
					redirect: "error",
					headers: { accept: "application/json", "user-agent": "Kinema-Music/1.0" },
				});
				if (response.ok) return await boundedJson(response);
				await response.body?.cancel();
				if (response.status === 429 || (response.status === 503 && response.headers.has("retry-after"))) {
					const seconds = retryAfterSeconds(response.headers.get("retry-after"), this.now());
					this.cooldownUntil = Math.max(this.cooldownUntil, this.now() + seconds * 1000);
					throw new MusicError("music_rate_limited", "Openverse is rate limited; try later.", 429, seconds);
				}
				if (attempt === 0 && [502, 503, 504].includes(response.status)) {
					await delay(250, undefined, { signal: combined });
					continue;
				}
				throw new MusicError(
					"music_unavailable",
					"Openverse could not return music metadata.",
					response.status === 404 ? 404 : 502,
				);
			}
		} catch (error) {
			if (error instanceof MusicError) throw error;
			throw new MusicError(
				"music_unavailable",
				"Openverse request failed or timed out.",
				combined.aborted ? 504 : 502,
			);
		} finally {
			this.active--;
		}
	}
	async search(query: string, page = 1, signal?: AbortSignal): Promise<MusicSearch> {
		const q = z.string().trim().min(1).max(200).parse(query);
		z.number().int().min(1).max(20).parse(page);
		signal?.throwIfAborted();
		const key = JSON.stringify([q, page]);
		const cached = this.cache.get(key);
		if (cached && cached.expires > this.now()) return structuredClone(cached.result);
		const params = new URLSearchParams({
			q,
			license: "cc0",
			page: String(page),
			page_size: "20",
			mature: "false",
		});
		const parsed = z
			.object({ results: z.array(z.unknown()).max(20), page_count: z.number().int().nonnegative() })
			.safeParse(await this.request(`${MUSIC_API}?${params}`, signal));
		if (!parsed.success)
			throw new MusicError("music_unavailable", "Openverse returned invalid search metadata.", 502);
		const data = parsed.data;
		const tracks = data.results.flatMap((item) => {
			try {
				return [parseMusicTrack(item)];
			} catch {
				return [];
			}
		});
		const result: MusicSearch = {
			tracks,
			page,
			nextPage: page < Math.min(data.page_count, 20) ? page + 1 : null,
			notice: MUSIC_NOTICE,
		};
		const oldest = this.cache.keys().next().value;
		if (this.cache.size >= 32 && oldest !== undefined) this.cache.delete(oldest);
		this.cache.set(key, { expires: this.now() + 300_000, result });
		return structuredClone(result);
	}
	async detail(id: string, signal?: AbortSignal): Promise<MusicTrack> {
		musicId.parse(id);
		// Never trust a cached search result when authorizing an import.
		const track = parseMusicTrack(await this.request(`${MUSIC_API}${id}/`, signal));
		if (track.id !== id)
			throw new MusicError("music_identity_changed", "Openverse returned a different track.", 409);
		return track;
	}
}
