import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readConfig } from "./config.ts";

test("local transcription configuration requires explicit absolute executable and model paths", async () => {
	const root = await mkdtemp(join(tmpdir(), "kinema-config-"));
	try {
		const env = { DATABASE_URL: "postgres://localhost/fixture", KINEMA_DATA_DIR: root };
		assert.equal((await readConfig(env)).transcription, undefined);
		await assert.rejects(readConfig({ ...env, KINEMA_WHISPER_EXECUTABLE: "/bin/whisper" }), /Configure both/);
		await assert.rejects(
			readConfig({ ...env, KINEMA_WHISPER_EXECUTABLE: "whisper", KINEMA_WHISPER_MODEL: "/models/model.bin" }),
			/absolute paths/,
		);
		assert.deepEqual(
			(
				await readConfig({
					...env,
					KINEMA_WHISPER_EXECUTABLE: "/bin/whisper",
					KINEMA_WHISPER_MODEL: "/models/model.bin",
				})
			).transcription,
			{ executable: "/bin/whisper", modelPath: "/models/model.bin" },
		);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
