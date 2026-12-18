import { randomBytes, randomUUID } from "node:crypto";
import { chmod, link, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { z } from "zod";

export type HostConfig = {
	hostId: string;
	dataDir: string;
	databaseUrl: string;
	origin: string;
	bind: string;
	port: number;
	setupToken: string;
	assetsDir: string;
	mediaRoots: string[];
	watchRoots?: { id: string; projectId: string; path: string }[];
	ffmpeg: string;
	ffprobe: string;
	transcription?: { executable: string; modelPath: string };
};
const identitySchema = z.object({ hostId: z.string().uuid(), setupToken: z.string().min(32) }).strict();
export type LaunchConfig = Omit<HostConfig, "databaseUrl"> & { databaseUrl?: string };
export async function readConfig(
	env: Record<string, string | undefined> = process.env,
): Promise<LaunchConfig> {
	let transcription: HostConfig["transcription"];
	if (env.KINEMA_WHISPER_EXECUTABLE || env.KINEMA_WHISPER_MODEL) {
		const executable = env.KINEMA_WHISPER_EXECUTABLE;
		const modelPath = env.KINEMA_WHISPER_MODEL;
		if (!executable || !modelPath || !isAbsolute(executable) || !isAbsolute(modelPath))
			throw new Error("Configure both KINEMA_WHISPER_EXECUTABLE and KINEMA_WHISPER_MODEL as absolute paths");
		transcription = { executable, modelPath };
	}
	const dataDir = resolve(env.KINEMA_DATA_DIR ?? ".kinema");
	const port = z.coerce
		.number()
		.int()
		.min(1)
		.max(65535)
		.parse(env.KINEMA_PORT ?? "5297");
	const bind = env.KINEMA_BIND ?? "127.0.0.1";
	const origin = env.KINEMA_ORIGIN ?? `http://127.0.0.1:${port}`;
	const url = new URL(origin);
	if (url.origin !== origin || url.username || url.password)
		throw new Error("KINEMA_ORIGIN must be one exact origin");
	if (
		url.protocol !== "https:" &&
		!(
			url.protocol === "http:" &&
			["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) &&
			["127.0.0.1", "::1", "localhost"].includes(bind)
		)
	)
		throw new Error("Non-loopback hosts require a trusted HTTPS origin");
	await mkdir(dataDir, { recursive: true, mode: 0o700 });
	await chmod(dataDir, 0o700);
	const path = join(dataDir, "host-identity.json");
	const candidate = join(dataDir, `.host-identity-${randomUUID()}`);
	try {
		await writeFile(
			candidate,
			JSON.stringify({ hostId: randomUUID(), setupToken: randomBytes(32).toString("base64url") }),
			{ flag: "wx", mode: 0o600 },
		);
		try {
			await link(candidate, path);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		}
	} finally {
		await rm(candidate, { force: true });
	}
	await chmod(path, 0o600);
	const identity = identitySchema.parse(JSON.parse(await readFile(path, "utf8")));
	return {
		...identity,
		dataDir,
		databaseUrl: env.DATABASE_URL,
		origin,
		bind,
		port,
		assetsDir: resolve(env.KINEMA_ASSETS_DIR ?? "dist/editor-client"),
		mediaRoots: env.KINEMA_MEDIA_ROOTS
			? z
					.array(z.string().min(1))
					.parse(JSON.parse(env.KINEMA_MEDIA_ROOTS))
					.map((p) => resolve(p))
			: [],
		watchRoots: env.KINEMA_WATCH_ROOTS
			? z
					.array(
						z
							.object({ id: z.string().min(1), projectId: z.string().min(1), path: z.string().min(1) })
							.strict(),
					)
					.parse(JSON.parse(env.KINEMA_WATCH_ROOTS))
					.map((root) => ({ ...root, path: resolve(root.path) }))
			: [],
		transcription,
		ffmpeg: env.KINEMA_FFMPEG ?? "ffmpeg",
		ffprobe: env.KINEMA_FFPROBE ?? "ffprobe",
	};
}
