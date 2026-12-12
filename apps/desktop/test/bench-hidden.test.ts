import { describe, expect, it } from "vitest";
import {
	BENCH_HIDDEN_ENV,
	BENCH_OFFLOAD_SERVER_ENV,
	BENCH_OFFLOAD_VOLUMES_ENV,
	benchHiddenMode,
	benchOffload,
} from "../src/main/bench-hidden.ts";

const base = {
	platform: "darwin",
	defaultUserData: "/Users/me/Library/Application Support/Kinema",
	defaultLocalJson: "/Users/me/.kinema/local.json",
	argv: ["/Kinema.app/Contents/MacOS/Kinema", "-ApplePersistenceIgnoreState", "YES", "--mute-audio"],
};
const isolated = {
	[BENCH_HIDDEN_ENV]: "1",
	KINEMA_DESKTOP_USER_DATA: "/tmp/bench/userData",
	KINEMA_LOCAL_JSON: "/tmp/bench/local.json",
};

describe("benchHiddenMode", () => {
	it("is off unless the flag is set", () => {
		expect(benchHiddenMode({ ...base, env: {} }).kind).toBe("off");
		expect(benchHiddenMode({ ...base, env: { [BENCH_HIDDEN_ENV]: "" } }).kind).toBe("off");
		expect(benchHiddenMode({ ...base, env: { [BENCH_HIDDEN_ENV]: "0" } }).kind).toBe("off");
	});

	it("is on with a throwaway profile, local.json and restoration off", () => {
		expect(benchHiddenMode({ ...base, env: isolated }).kind).toBe("on");
	});

	it("refuses values other than 1, rather than running visibly", () => {
		for (const value of ["true", "yes", "2"])
			expect(benchHiddenMode({ ...base, env: { ...isolated, [BENCH_HIDDEN_ENV]: value } }).kind).toBe(
				"refuse",
			);
	});

	it("refuses the user's profile or local.json", () => {
		const cases = [
			{ KINEMA_DESKTOP_USER_DATA: undefined },
			{ KINEMA_DESKTOP_USER_DATA: "relative/profile" },
			{ KINEMA_DESKTOP_USER_DATA: `${base.defaultUserData}/` },
			{ KINEMA_LOCAL_JSON: undefined },
			{ KINEMA_LOCAL_JSON: "/Users/me/.kinema/../.kinema/local.json" },
		];
		for (const override of cases)
			expect(benchHiddenMode({ ...base, env: { ...isolated, ...override } }).kind).toBe("refuse");
	});

	it("refuses on macOS without -ApplePersistenceIgnoreState YES", () => {
		for (const argv of [["/Kinema"], ["/Kinema", "-ApplePersistenceIgnoreState", "NO"]])
			expect(benchHiddenMode({ ...base, argv, env: isolated }).kind).toBe("refuse");
		expect(benchHiddenMode({ ...base, platform: "linux", argv: ["/kinema"], env: isolated }).kind).toBe("on");
	});
});

describe("benchOffload", () => {
	const on = benchHiddenMode({ ...base, env: isolated });
	const offload = { [BENCH_OFFLOAD_VOLUMES_ENV]: "/tmp/scratch/mnt" };

	it("is ignored by a normal launch, and by a refused or partial bench-hidden one", () => {
		const env = { ...offload, [BENCH_OFFLOAD_SERVER_ENV]: "http://127.0.0.1:5000" };
		expect(benchOffload({ hidden: benchHiddenMode({ ...base, env }), env })).toBeNull();
		const partial = { ...isolated, ...env, KINEMA_LOCAL_JSON: undefined };
		expect(benchOffload({ hidden: benchHiddenMode({ ...base, env: partial }), env: partial })).toBeNull();
		const noRestore = { ...isolated, ...env };
		expect(
			benchOffload({
				hidden: benchHiddenMode({ ...base, argv: ["/Kinema"], env: noRestore }),
				env: noRestore,
			}),
		).toBeNull();
		expect(benchOffload({ hidden: on, env: isolated })).toBeNull();
	});

	it("watches only a scratch root outside /Volumes", () => {
		expect(benchOffload({ hidden: on, env: offload })).toEqual({
			volumesRoot: "/tmp/scratch/mnt",
			server: null,
		});
		for (const root of ["/Volumes", "/Volumes/", "/Volumes/Seagate", "/tmp/../Volumes", "/", "relative/mnt"])
			expect(benchOffload({ hidden: on, env: { [BENCH_OFFLOAD_VOLUMES_ENV]: root } })).toBeNull();
	});

	it("uploads only to a loopback http server, never another one", () => {
		const server = (url: string) =>
			benchOffload({ hidden: on, env: { ...offload, [BENCH_OFFLOAD_SERVER_ENV]: url } });
		expect(server("http://127.0.0.1:53999/")?.server).toBe("http://127.0.0.1:53999");
		expect(server("http://localhost:53999")?.server).toBe("http://localhost:53999");
		for (const url of [
			"https://kinema-api.example.com",
			"http://10.0.0.2:80",
			"http://127.0.0.1.evil.example",
			"nonsense",
		])
			expect(server(url)).toBeNull();
	});
});
