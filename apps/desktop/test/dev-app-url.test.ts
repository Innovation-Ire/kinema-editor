import { describe, expect, it } from "vitest";
import { devAppUrlFor } from "../src/main/config.ts";

const home = "/Users/me";
const url = "http://127.0.0.1:5299";
const hiddenEnv = {
	KINEMA_DESKTOP_DEV_APP_URL: url,
	KINEMA_DESKTOP_BENCH_HIDDEN: "1",
	KINEMA_DESKTOP_USER_DATA: "/tmp/bench/userData",
	KINEMA_LOCAL_JSON: "/tmp/bench/local.json",
};
const persistence = ["/Kinema.app/Contents/MacOS/Kinema", "-ApplePersistenceIgnoreState", "YES"];
const packaged = { defaultApp: false, platform: "darwin", home };

describe("devAppUrlFor", () => {
	it("a normal packaged launch ignores KINEMA_DESKTOP_DEV_APP_URL", () => {
		expect(
			devAppUrlFor({ ...packaged, argv: ["/Kinema"], env: { KINEMA_DESKTOP_DEV_APP_URL: url } }),
		).toBeUndefined();
		// Even with a separate profile and the persistence argument, without the bench flag.
		const { KINEMA_DESKTOP_BENCH_HIDDEN: _flag, ...noFlag } = hiddenEnv;
		expect(devAppUrlFor({ ...packaged, argv: persistence, env: noFlag })).toBeUndefined();
	});

	it("a packaged build honours it only in fully satisfied bench-hidden mode", () => {
		expect(devAppUrlFor({ ...packaged, argv: persistence, env: hiddenEnv })).toBe(url);
		// Any missing companion: ignored (and main.ts refuses to start).
		expect(devAppUrlFor({ ...packaged, argv: ["/Kinema"], env: hiddenEnv })).toBeUndefined();
		for (const drop of ["KINEMA_DESKTOP_USER_DATA", "KINEMA_LOCAL_JSON"] as const) {
			const env: Record<string, string | undefined> = { ...hiddenEnv, [drop]: undefined };
			expect(devAppUrlFor({ ...packaged, argv: persistence, env })).toBeUndefined();
		}
		const ownersProfile = {
			...hiddenEnv,
			KINEMA_DESKTOP_USER_DATA: `${home}/Library/Application Support/Kinema`,
		};
		expect(devAppUrlFor({ ...packaged, argv: persistence, env: ownersProfile })).toBeUndefined();
		expect(
			devAppUrlFor({
				...packaged,
				argv: persistence,
				env: { ...hiddenEnv, KINEMA_DESKTOP_BENCH_HIDDEN: "true" },
			}),
		).toBeUndefined();
	});

	it("`electron .` honours it as before", () => {
		expect(
			devAppUrlFor({
				...packaged,
				defaultApp: true,
				argv: ["/Electron"],
				env: { KINEMA_DESKTOP_DEV_APP_URL: url },
			}),
		).toBe(url);
		expect(devAppUrlFor({ ...packaged, defaultApp: true, argv: ["/Electron"], env: {} })).toBeUndefined();
	});
});
