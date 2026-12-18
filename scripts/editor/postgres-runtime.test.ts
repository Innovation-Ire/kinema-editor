import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { lstat, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { test } from "node:test";
import {
	acknowledgement,
	assertExecution,
	auditDeploymentTarget,
	auditRpaths,
	buildPlan,
	electronEvidence,
	type Input,
	parseLinks,
	parseRpaths,
	relocatedLink,
	smokePlan,
	source,
	validateArchiveEntries,
	verifyArchiveDigest,
} from "./postgres-runtime.ts";

const input: Input = {
	archive: "/local/postgresql-15.18.tar.bz2",
	work: "/tmp/pg-build",
	arch: "arm64",
	deploymentTarget: "14.0",
	electronVersion: "43.9.1",
	electronMinimum: "12.0",
};
const plist = `<plist><dict><key>CFBundleShortVersionString</key><string>43.9.1</string><key>LSMinimumSystemVersion</key><string>12.0</string></dict></plist>`;

test("Electron support comes from local pinned-version evidence, not a guessed minimum", () => {
	assert.deepEqual(electronEvidence(plist, "43.9.1"), { electronVersion: "43.9.1", electronMinimum: "12.0" });
	assert.throws(() => electronEvidence(plist, "44.0.0"));
	assert.throws(() => electronEvidence("<plist/>", "43.9.1"));
	assert.throws(() => buildPlan({ ...input, deploymentTarget: "11.9" }), /below/);
	assert.throws(() => buildPlan({ ...input, deploymentTarget: "14.0;evil" }), /Invalid/);
	assert.throws(() => buildPlan({ ...input, arch: "universal" as Input["arch"] }));
	assert.throws(() => buildPlan({ ...input, work: "/tmp/has space" }));
});

test("offline dependency-minimal build plan is explicit and native execution is gated", () => {
	const plan = buildPlan(input);
	assert.equal(source.sha256, "11df0df97fe3ea4ba9a791faaf39cee1d2fe571e78885b5b55d8517d27c323b4");
	assert.equal(plan.commands.length, 3);
	assert.deepEqual(plan.commands.slice(1), [
		{ tool: "/usr/bin/make", args: ["-j2"] },
		{ tool: "/usr/bin/make", args: ["install"] },
	]);
	for (const dependency of ["readline", "zlib", "icu", "openssl", "ldap", "gssapi", "lz4", "zstd", "llvm"])
		assert.ok(plan.configure.args.includes(`--without-${dependency}`));
	assert.ok(plan.configure.args.includes("--with-unix-socket-directories="));
	assert.ok(plan.output.includes("relocated runtime"));
	assert.ok(plan.configure.args.includes("--disable-rpath"));
	assert.throws(() => assertExecution(input, "darwin", "arm64"), /approval/);
	assert.throws(() => assertExecution(input, "linux", "arm64", acknowledgement), /macOS/);
	assert.throws(() => assertExecution(input, "darwin", "x64", acknowledgement), /architecture/);
	assert.doesNotThrow(() => assertExecution(input, "darwin", "arm64", acknowledgement));
});

test("archive member validation rejects traversal, extra roots, links and devices", () => {
	const names = ["postgresql-15.18/", "postgresql-15.18/configure"];
	const listing = ["drwxr-xr-x root/root", "-rwxr-xr-x root/root"];
	assert.doesNotThrow(() => validateArchiveEntries(names, listing));
	for (const bad of [
		"/etc/passwd",
		"postgresql-15.18/../../bad",
		"postgresql-15.18-other/file",
		"postgresql-15.18/bad\nname",
	])
		assert.throws(() => validateArchiveEntries([...names, bad], [...listing, "-rw-r--r--"]));
	for (const type of ["l", "h", "b", "c", "p"])
		assert.throws(() => validateArchiveEntries(names, ["drwxr-xr-x root/root", `${type}rwxrwxrwx`]));
	assert.throws(() => validateArchiveEntries([], []));
});

test("dylib closure uses loader-relative links and rejects missing/external dependencies", () => {
	const root = "/tmp/relocated runtime/postgres";
	const binary = `${root}/bin/psql`;
	const library = `${root}/lib/libpq.5.dylib`;
	const files = [binary, library];
	const link = relocatedLink(
		binary,
		"/tmp/build/install/lib/libpq.5.dylib",
		"/tmp/build/install",
		root,
		files,
	);
	assert.equal(link, "@loader_path/../lib/libpq.5.dylib");
	assert.equal(relocatedLink(binary, link, "", root, files), link);
	const absolute = "/opt/homebrew/lib/libpq.5.dylib";
	const crafted = join(root, relative("", absolute));
	assert.throws(() => relocatedLink(binary, absolute, "", root, [...files, crafted]), /External/);
	assert.equal(
		relocatedLink(library, library.replace(root, "/tmp/build/install"), "/tmp/build/install", root, files),
		"@loader_path/libpq.5.dylib",
	);
	assert.equal(
		relocatedLink(binary, "/usr/lib/libSystem.B.dylib", "", root, files),
		"/usr/lib/libSystem.B.dylib",
	);
	for (const bad of [
		"/opt/homebrew/lib/libssl.dylib",
		"/tmp/relocated runtime/postgres/lib/libpq.5.dylib",
		"/usr/local/lib/libpq.dylib",
		"@rpath/libpq.5.dylib",
		"@executable_path/../lib/libpq.5.dylib",
		"@loader_path/../../escape",
		"@loader_path/missing",
		"/usr/lib/../../tmp/bad",
	])
		assert.throws(() => relocatedLink(binary, bad, "", root, files));
	assert.deepEqual(
		parseLinks(`${binary}:\n\t${link} (compatibility version 5.0.0, current version 5.18.0)\n`),
		[link],
	);
	assert.throws(() => parseLinks("file:\nunknown"));
	assert.deepEqual(parseRpaths("cmd LC_RPATH\n cmdsize 48\n path /opt/homebrew/lib (offset 12)"), [
		"/opt/homebrew/lib",
	]);
	assert.throws(() => auditRpaths(binary, ["/opt/homebrew/lib"], root));
	assert.throws(() => auditRpaths(binary, ["@loader_path/../../escape"], root));
	assert.doesNotThrow(() => auditRpaths(binary, ["@loader_path/../lib"], root));
});

test("smoke is relocated, private-socket-only, uncompressed dump/restore with deterministic assertion", () => {
	const commands = smokePlan("/relocated path/postgres", "/tmp/kinema-pg-fixture");
	assert.equal(commands.length, 8);
	const [init, start, , dump, , restore, query, stop] = commands;
	assert.ok(init && start && dump && restore && query && stop);
	assert.ok(commands.every((command) => command.tool.startsWith("/relocated path/postgres/bin/")));
	assert.ok(init.args.includes("--auth-host=reject"));
	assert.match(start.args.join(" "), /listen_addresses='' .*unix_socket_permissions=0700/);
	assert.ok(dump.args.includes("--compress=0"));
	assert.ok(restore.args.includes("--exit-on-error"));
	assert.equal(query.args.at(-1), "SELECT value FROM runtime_smoke;");
	assert.equal(stop.args.at(-1), "stop");
	assert.throws(() => smokePlan("/runtime", "/tmp/socket with spaces"));
});

test("CLI defaults to read-only plan and neither acquires sources nor creates a work directory", async () => {
	const temporary = await mkdtemp(join(tmpdir(), "postgres-plan-test-"));
	try {
		const info = join(temporary, "Info.plist");
		await writeFile(info, plist);
		const work = join(temporary, "not-created");
		const result = spawnSync(
			process.execPath,
			[
				"scripts/editor/postgres-runtime.ts",
				"--archive",
				join(temporary, "not-downloaded.tar.bz2"),
				"--work",
				work,
				"--arch",
				"arm64",
				"--deployment-target",
				"12.0",
				"--electron-info",
				info,
			],
			{ encoding: "utf8" },
		);
		assert.equal(result.status, 0, result.stderr);
		assert.equal(JSON.parse(result.stdout).source.sha256, source.sha256);
		const cli = (target: string) =>
			spawnSync(
				process.execPath,
				[
					"scripts/editor/postgres-runtime.ts",
					"--archive",
					input.archive,
					"--work",
					work,
					"--arch",
					"arm64",
					"--deployment-target",
					target,
					"--electron-info",
					info,
				],
				{ encoding: "utf8" },
			);
		for (const target of ["11.0", "14.0"]) {
			const rejected = cli(target);
			assert.notEqual(rejected.status, 0);
			assert.match(rejected.stderr, /must equal the shared desktop/);
		}
		assert.equal(cli("12.0.0").status, 0);
		await writeFile(info, plist.replace("12.0", "14.0"));
		const newerElectron = cli("12.0");
		assert.notEqual(newerElectron.status, 0);
		assert.match(newerElectron.stderr, /review shared configuration/);
		await assert.rejects(readFile(join(work, "build-manifest.json")), { code: "ENOENT" });
		const code = await readFile(new URL("./postgres-runtime.ts", import.meta.url), "utf8");
		assert.doesNotMatch(
			code,
			/\bfetch\s*\(|\bhttps?\.request\s*\(|tool: ["'](?:curl|wget|brew|npm|pnpm)["']/,
		);
	} finally {
		await rm(temporary, { recursive: true, force: true });
	}
});

test("source hash mismatch and incompatible Mach-O deployment commands fail closed", () => {
	assert.throws(() => verifyArchiveDigest(Buffer.from("not the official source")), /SHA256 mismatch/);
	assert.doesNotThrow(() =>
		auditDeploymentTarget("cmd LC_BUILD_VERSION\n cmdsize 32\n platform 1\n minos 12.0\n sdk 15.0", "14.0"),
	);
	assert.doesNotThrow(() =>
		auditDeploymentTarget("cmd LC_VERSION_MIN_MACOSX\n cmdsize 16\n version 12.0\n sdk 15.0", "14.0"),
	);
	assert.throws(() =>
		auditDeploymentTarget("cmd LC_BUILD_VERSION\n cmdsize 32\n platform 1\n minos 15.0", "14.0"),
	);
	assert.throws(() =>
		auditDeploymentTarget("cmd LC_BUILD_VERSION\n cmdsize 32\n platform 2\n minos 12.0", "14.0"),
	);
});

test("execution requires local Electron evidence before work or native actions", async () => {
	const temporary = await mkdtemp(join(tmpdir(), "postgres-evidence-test-"));
	try {
		const work = join(temporary, "not-created");
		const args = [
			"scripts/editor/postgres-runtime.ts",
			"--archive",
			join(temporary, "not-downloaded.tar.bz2"),
			"--work",
			work,
			"--arch",
			"arm64",
			"--deployment-target",
			"12.0",
		];
		const plan = spawnSync(process.execPath, args, { encoding: "utf8" });
		assert.equal(plan.status, 0, plan.stderr);
		const execution = spawnSync(process.execPath, [...args, "--execute"], {
			encoding: "utf8",
			env: { ...process.env, KINEMA_POSTGRES_BUILD_APPROVAL: "" },
		});
		assert.notEqual(execution.status, 0);
		assert.match(execution.stderr, /--execute requires --electron-info/);
		const info = join(temporary, "Info.plist");
		for (const [xml, expected] of [
			["<plist/>", /Supply XML Info.plist/],
			[plist.replace("43.9.1", "44.0.0"), /Supply XML Info.plist/],
			[plist.replace("12.0", "14.0"), /review shared configuration/],
			[plist, /approval acknowledgement missing/],
		] as const) {
			await writeFile(info, xml);
			const result = spawnSync(process.execPath, [...args, "--execute", "--electron-info", info], {
				encoding: "utf8",
				env: { ...process.env, KINEMA_POSTGRES_BUILD_APPROVAL: "" },
			});
			assert.notEqual(result.status, 0);
			assert.match(result.stderr, expected);
			await assert.rejects(lstat(work), { code: "ENOENT" });
		}
		await assert.rejects(lstat(work), { code: "ENOENT" });
	} finally {
		await rm(temporary, { recursive: true, force: true });
	}
});
