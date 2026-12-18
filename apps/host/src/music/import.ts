import { mkdtemp, open, rm } from "node:fs/promises";
import { join } from "node:path";
import type { MediaRecord, MediaRepository } from "../media/contracts.ts";
import { privateDirectory, writeAll } from "../media/files.ts";
import { MediaService } from "../media/service.ts";
import {
	MUSIC_NOTICE,
	MusicError,
	type MusicTrack,
	type OpenverseMusic,
	publicUrl,
	retryAfterSeconds,
} from "./openverse.ts";
import { type AudioRequest, requestPublicAudio } from "./transport.ts";

export type MusicProvenance = MusicTrack & {
	catalog: "openverse";
	metadataCheckedAt: string;
	notice: string;
};
export type MusicImportOptions<Context> = {
	catalog: OpenverseMusic;
	media: MediaService<Context>;
	directory: string;
	request?: AudioRequest;
	now?: () => number;
};
const CONTENT_TYPES = { mp3: "audio/mpeg", wav: "audio/wav", flac: "audio/flac", m4a: "audio/mp4" };
export class MusicImporter<Context> {
	private active = 0;
	private cooldownUntil = 0;
	private readonly media: MediaService<Context>;
	private readonly request: AudioRequest;
	private readonly now: () => number;
	constructor(private readonly options: MusicImportOptions<Context>) {
		this.media = new MediaService({
			...options.media.options,
			importRoots: [options.directory],
			maxFileBytes: 100 * 1024 ** 2,
		});
		this.request = options.request ?? requestPublicAudio;
		this.now = options.now ?? Date.now;
	}
	async import(
		context: Context,
		projectId: string,
		id: string,
		signal?: AbortSignal,
		authorize?: () => Promise<void>,
	) {
		const check = async () => {
			signal?.throwIfAborted();
			await authorize?.();
			signal?.throwIfAborted();
		};
		await check();
		await this.options.media.options.authorize(context, projectId, "import");
		if (this.cooldownUntil > this.now())
			throw new MusicError(
				"music_rate_limited",
				"The audio source is rate limited; try later.",
				429,
				Math.ceil((this.cooldownUntil - this.now()) / 1000),
			);
		if (this.active >= 2) throw new MusicError("music_busy", "Two music imports are already active.", 429, 1);
		this.active++;
		const timeout = AbortSignal.timeout(60_000);
		const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
		let temporary: string | undefined;
		try {
			await check();
			const track = await this.options.catalog.detail(id, combined);
			const provenance: MusicProvenance = {
				...track,
				catalog: "openverse",
				metadataCheckedAt: new Date(this.now()).toISOString(),
				notice: MUSIC_NOTICE,
			};
			temporary = await mkdtemp(join(await privateDirectory(this.options.directory), "music-"));
			const path = join(temporary, `${id}.${track.filetype}`);
			let url = track.audioUrl;
			for (let hop = 0; ; hop++) {
				combined.throwIfAborted();
				if (this.cooldownUntil > this.now())
					throw new MusicError(
						"music_rate_limited",
						"The audio source is rate limited; try later.",
						429,
						Math.ceil((this.cooldownUntil - this.now()) / 1000),
					);
				await check();
				publicUrl(url);
				const response = await this.request(url, combined);
				try {
					if (response.status === 429) {
						const seconds = retryAfterSeconds(response.headers.get("retry-after"), this.now());
						this.cooldownUntil = Math.max(this.cooldownUntil, this.now() + seconds * 1000);
						throw new MusicError(
							"music_rate_limited",
							"The audio source is rate limited; try later.",
							429,
							seconds,
						);
					}
					if ([301, 302, 303, 307, 308].includes(response.status)) {
						const location = response.headers.get("location");
						if (!location || hop >= 3)
							throw new MusicError(
								"music_redirect_limit",
								"Audio source has too many redirects or no destination.",
								502,
							);
						url = publicUrl(new URL(location, url).href);
						continue;
					}
					if (response.status !== 200)
						throw new MusicError(
							"music_download_failed",
							"The audio source could not return the track.",
							502,
						);
					const length = response.headers.get("content-length");
					if (
						length &&
						(!/^\d+$/.test(length) ||
							!Number.isSafeInteger(Number(length)) ||
							Number(length) > this.media.maxFileBytes)
					)
						throw new MusicError("music_size_limit", "Music file exceeds the 100 MiB limit.", 413);
					const encoding = response.headers.get("content-encoding");
					if (encoding && encoding !== "identity")
						throw new MusicError("music_encoding", "Compressed audio transfers are unsupported.", 502);
					const handle = await open(path, "wx", 0o600);
					let size = 0;
					try {
						for await (const bytes of response.body) {
							await check();
							combined.throwIfAborted();
							if (size + bytes.byteLength > this.media.maxFileBytes)
								throw new MusicError("music_size_limit", "Music file exceeds the 100 MiB limit.", 413);
							await writeAll(handle, bytes, size);
							size += bytes.byteLength;
						}
						if (length !== null && Number(length) !== size)
							throw new MusicError("music_truncated", "Music download was incomplete.", 502);
						await handle.sync();
					} finally {
						await handle.close();
					}
				} finally {
					response.cancel();
				}
				break;
			}
			await check();
			const publish = async () => {
				combined.throwIfAborted();
				await check();
				await this.options.media.options.authorize(context, projectId, "import");
				combined.throwIfAborted();
			};
			const repository: MediaRepository = Object.create(this.media.options.repository);
			repository.put = async (record: MediaRecord) => {
				await publish();
				return this.media.options.repository.put(
					{ ...record, musicProvenance: { [id]: provenance } },
					publish,
				);
			};
			const authorizedMedia = new MediaService({
				...this.media.options,
				repository,
				authorize: async (ctx, project, action) => {
					await check();
					await this.options.media.options.authorize(ctx, project, action);
				},
			});
			const record = await authorizedMedia.importFile(
				context,
				projectId,
				path,
				CONTENT_TYPES[track.filetype],
				combined,
			);
			return { record, provenance };
		} catch (error) {
			if (combined.aborted)
				throw new MusicError("music_timeout", "Music import was cancelled or timed out.", 504);
			throw error;
		} finally {
			try {
				if (temporary) await rm(temporary, { recursive: true, force: true });
			} finally {
				this.active--;
			}
		}
	}
}
