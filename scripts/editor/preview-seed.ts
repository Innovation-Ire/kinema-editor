import { readConfig } from "../../apps/host/src/config.ts";
import { createRuntime } from "../../apps/host/src/runtime.ts";

// A loopback-only disposable workspace; never seed a user-selected database.
const expected = "postgres://hoplite@127.0.0.1:55432/postgres?options=-c%20search_path%3Deditor_preview";
if (process.env.DATABASE_URL !== expected || process.env.KINEMA_ORIGIN !== "http://127.0.0.1:5297")
	throw new Error("Preview fixtures require the dedicated loopback schema");
const config = await readConfig();
const runtime = await createRuntime(config);
try {
	if (!(await runtime.repository.pool.query("SELECT user_id FROM host_owner")).rows.length)
		await runtime.sessions.bootstrap(
			{
				email: "editor@example.test",
				name: "Demo Editor",
				password: "Local-preview-only-2026",
				setupToken: config.setupToken,
			},
			"127.0.0.1",
		);
} finally {
	await runtime.close();
}
