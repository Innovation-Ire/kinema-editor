import { dirname, join } from "node:path";
import type { Queryable } from "../db/pool.ts";
import type { MediaService } from "../media/service.ts";
import { MusicImporter, type MusicImportOptions } from "./import.ts";
import { OpenverseMusic } from "./openverse.ts";

export type MusicService<Context> = {
	catalog: Pick<OpenverseMusic, "search">;
	importer: Pick<MusicImporter<Context>, "import">;
};
type Options<Context> = {
	media: MediaService<Context>;
	database: Queryable;
	directory?: string;
	catalog?: OpenverseMusic;
	request?: MusicImportOptions<Context>["request"];
};
export function createMusicService<Context>(options: Options<Context>): MusicService<Context> {
	const catalog = options.catalog ?? new OpenverseMusic();
	const importer = new MusicImporter({
		...options,
		directory: options.directory ?? join(dirname(options.media.root), "music-staging"),
		catalog,
	});
	return { catalog, importer };
}
const services = new WeakMap<object, unknown>();
/** HTTP and durable agent runs share the host's cache, cooldown and concurrency limits. */
export function sharedMusicService<Context>(options: Options<Context>): MusicService<Context> {
	if (options.catalog || options.request) return createMusicService(options);
	let service = services.get(options.media) as MusicService<Context> | undefined;
	if (!service) {
		service = createMusicService(options);
		services.set(options.media, service);
	}
	return service;
}
