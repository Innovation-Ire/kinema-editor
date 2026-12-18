import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	auditBinary,
	bindX264Descriptor,
	buildPlan,
	evidenceNames,
	type Input,
	inspectFfmpegSignatureStatus,
	type Manifest,
	parseManifest,
	sources,
	toolNames,
	validateArchiveEntries,
	verifyDigest,
	verifyInputs,
	verifyLocalFile,
} from "./ffmpeg-runtime.ts";

const fixtureBytes = Buffer.from("fixture only, not a real upstream tool");
const fixtureHash = createHash("sha256").update(fixtureBytes).digest("hex");
function manifest(): Manifest {
	const supplied = (name: string) => ({
		path: `/supplied/${name}`,
		sha256: fixtureHash,
		identity: `${name} fixture identity`,
		provenance: "test fixture, not an approved upstream pin",
	});
	return {
		archives: { ffmpeg: "/supplied/ffmpeg.tar.xz", x264: "/supplied/x264.tar.gz" },
		tools: Object.fromEntries(toolNames.map((name) => [name, supplied(name)])) as Manifest["tools"],
		evidence: Object.fromEntries(evidenceNames.map((name) => [name, supplied(name)])) as Manifest["evidence"],
		sdk: "/supplied/MacOSX.sdk",
		runnerIdentity: "fixture runner",
		sourceDateEpoch: "1700000000",
	};
}
const input = (): Input => ({
	manifest: manifest(),
	work: "/tmp/ffmpeg-build",
	arch: "arm64",
	deploymentTarget: "12.0",
});

test("documented source pins are immutable candidate identities, not user overrides", () => {
	assert.equal(sources.ffmpeg.version, "5.1.9");
	assert.equal(sources.ffmpeg.sha256, "d9b593bb2ba93d4b50f74177e0cdcd41747e708596367deed0c30348a71dd176");
	assert.equal(sources.x264.sha256, "8b237e94b08c196a1da22f2f25875f10be4cff3648df4eeff21e00da8f683fc2");
	for (const source of Object.values(sources))
		assert.throws(() => verifyDigest(fixtureBytes, source.sha256), /SHA256/);
	assert.doesNotThrow(() => verifyDigest(fixtureBytes, fixtureHash));
	assert.throws(() => verifyDigest(Buffer.from("tampered"), fixtureHash));
});

test("all supplied tool and evidence identities/hashes/provenance are mandatory", () => {
	assert.deepEqual(parseManifest(manifest()), manifest());
	for (const group of ["tools", "evidence"] as const) {
		for (const name of Object.keys(manifest()[group])) {
			const m = manifest();
			Reflect.deleteProperty(m[group], name);
			assert.throws(() => parseManifest(m));
		}
	}
	for (const field of ["identity", "sha256", "provenance", "path"] as const) {
		const m = manifest();
		m.tools.pkgConfig[field] = "";
		assert.throws(() => parseManifest(m));
	}
	for (const unsafe of ["relative", "/tmp/has space", "/tmp/a;touch-b", "/tmp/../etc", "/tmp/a\n"])
		assert.throws(() => buildPlan({ ...input(), work: unsafe }));
	assert.throws(() => buildPlan({ ...input(), arch: "universal" as Input["arch"] }));
	assert.throws(() => buildPlan({ ...input(), deploymentTarget: "12.0;bad" }));
});

test("minimal static dependency graph, sanitized environments and argv-only commands", () => {
	for (const arch of ["arm64", "x64"] as const) {
		const plan = buildPlan({ ...input(), arch });
		assert.equal(plan.commands.length, 6);
		const x264 = plan.commands[0];
		const ffmpeg = plan.commands[3];
		assert.ok(x264 && ffmpeg);
		for (const flag of [
			"--enable-static",
			"--enable-pic",
			"--disable-cli",
			"--disable-opencl",
			"--disable-asm",
		])
			assert.ok(x264.args.includes(flag));
		for (const flag of [
			"--enable-gpl",
			"--enable-libx264",
			"--enable-static",
			"--disable-shared",
			"--disable-autodetect",
			"--disable-asm",
			"--disable-doc",
			"--disable-ffplay",
			"--pkg-config-flags=--static",
		])
			assert.ok(ffmpeg.args.includes(flag));
		assert.ok(!ffmpeg.args.includes("--enable-nonfree") && !ffmpeg.args.includes("--enable-version3"));
		assert.equal(plan.environment.PKG_CONFIG_PATH, "");
		assert.equal(plan.environment.PKG_CONFIG_LIBDIR, "/tmp/ffmpeg-build/x264-prefix/lib/pkgconfig");
		assert.match(plan.environment.CFLAGS, new RegExp(`-arch ${arch === "x64" ? "x86_64" : "arm64"}`));
		assert.ok(!("DYLD_LIBRARY_PATH" in plan.smokeEnvironment));
		assert.equal(plan.signatures[0]?.tool, "/supplied/gpgv");
		assert.ok(
			plan.signatures.every((cmd) => cmd.args.includes("--keyring") && cmd.args.includes("--homedir")),
		);
		assert.ok(plan.archives.every((entry) => entry.inspect.length === 2));
		assert.equal(plan.relocation.args[1], plan.output);
		assert.ok(plan.output.includes("relocated runtime"));
		assert.equal(plan.audit.length, 4);
		assert.equal(plan.signingAfterAudit.length, 4);
		assert.ok(plan.smoke.every((cmd) => cmd.tool.startsWith(`${plan.output}/bin/`)));
		assert.ok(plan.smoke[2]?.args.includes("libx264") && plan.smoke[2]?.args.includes("aac"));
		assert.ok(plan.smoke[4]?.args.includes("-xerror"));
		assert.match(plan.pending.join("\n"), /not trusted pins/);
		assert.match(plan.pending.join("\n"), /GPL redistribution/);
	}
});

test("local hash checks are read-only and reject tamper, missing files, directories and symlinks", async () => {
	const directory = await mkdtemp(join(tmpdir(), "ffmpeg-hash-"));
	try {
		const file = join(directory, "fixture");
		await writeFile(file, fixtureBytes);
		await verifyLocalFile(file, fixtureHash);
		await symlink(file, join(directory, "link"));
		await assert.rejects(verifyLocalFile(join(directory, "link"), fixtureHash), /regular/);
		await assert.rejects(verifyLocalFile(directory, fixtureHash), /regular/);
		await assert.rejects(verifyLocalFile(join(directory, "missing"), fixtureHash), { code: "ENOENT" });
		await writeFile(file, "tampered");
		await assert.rejects(verifyLocalFile(file, fixtureHash), /SHA256/);
		const m = manifest();
		m.archives.ffmpeg = file;
		await assert.rejects(verifyInputs(m), /SHA256/);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test("archive listing gate rejects traversal, links, special files and alternate roots", () => {
	const names = ["x264-root/", "x264-root/configure"];
	assert.doesNotThrow(() => validateArchiveEntries(names, ["drwx", "-rwx"]));
	for (const member of ["/etc/passwd", "x264-root/../bad", "another/file", "x264-root/bad\nname"])
		assert.throws(() => validateArchiveEntries([...names, member], ["d", "-", "-"]));
	for (const kind of ["l", "h", "b", "c", "p"])
		assert.throws(() => validateArchiveEntries(names, ["d", kind]));
	assert.throws(() => validateArchiveEntries([], []));
});

test("static runtime audit rejects wrong architecture, deployment, dylib and rpath leaks", () => {
	const bytes = Buffer.alloc(16);
	bytes.writeUInt32LE(0xfeedfacf, 0);
	bytes.writeUInt32LE(0x0100000c, 4);
	bytes.writeUInt32LE(2, 12);
	const loads = "cmd LC_BUILD_VERSION\n cmdsize 32\n platform 1\n minos 12.0\n sdk 15.0";
	const links = (link: string) => `ffmpeg:\n\t${link} (compatibility version 1.0.0, current version 1.0.0)\n`;
	assert.doesNotThrow(() => auditBinary(bytes, links("/usr/lib/libSystem.B.dylib"), loads, "arm64", "12.0"));
	for (const link of [
		"/opt/homebrew/lib/libx264.dylib",
		"@rpath/libx264.dylib",
		"/tmp/ffmpeg-build/x264-prefix/lib/libx264.dylib",
		"/usr/lib/../../tmp/escape",
	])
		assert.throws(() => auditBinary(bytes, links(link), loads, "arm64", "12.0"));
	assert.throws(() => auditBinary(bytes, "ffmpeg:", loads, "x64", "12.0"));
	assert.throws(() => auditBinary(bytes, "ffmpeg:", loads, "arm64", "11.0"));
	assert.throws(() =>
		auditBinary(
			bytes,
			"ffmpeg:",
			`${loads}\ncmd LC_RPATH\n cmdsize 48\n path /tmp/leak (offset 12)`,
			"arm64",
			"12.0",
		),
	);
});

test("CLI defaults to planning without reading supplied artifacts or creating directories; execution rejected", async () => {
	const directory = await mkdtemp(join(tmpdir(), "ffmpeg-cli-"));
	try {
		const file = join(directory, "manifest.json");
		const work = join(directory, "not-created");
		await writeFile(file, JSON.stringify(manifest()));
		const args = [
			"scripts/editor/ffmpeg-runtime.ts",
			"--manifest",
			file,
			"--work",
			work,
			"--arch",
			"arm64",
			"--deployment-target",
			"12.0",
		];
		const run = (extra: string[] = []) =>
			spawnSync(process.execPath, [...args, ...extra], { encoding: "utf8" });
		const result = run();
		assert.equal(result.status, 0, result.stderr);
		assert.match(JSON.parse(result.stdout).verification, /not requested/);
		for (const flags of [["--execute"], ["--verify-inputs"], ["--arch", "x64"]])
			assert.notEqual(run(flags).status, 0);
		const info = join(directory, "Info.plist");
		await writeFile(
			info,
			"<key>CFBundleShortVersionString</key><string>43.9.1</string><key>LSMinimumSystemVersion</key><string>12.0</string>",
		);
		const blocked = run(["--execute", "--electron-info", info]);
		assert.notEqual(blocked.status, 0);
		assert.match(blocked.stderr, /No independently approved repository trust policy/);
		await assert.rejects(lstat(work), { code: "ENOENT" });
		const source = await readFile(new URL("./ffmpeg-runtime.ts", import.meta.url), "utf8");
		assert.doesNotMatch(source, /node:child_process|\bfetch\s*\(|\bspawn\s*\(|\bexec\s*\(/);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test("signature status requires successful exit and exact primary fingerprint without claiming authenticity", () => {
	const fingerprint = sources.ffmpeg.fingerprint;
	const valid = `[GNUPG:] VALIDSIG ${fingerprint} 2026-12-01 1796083200 0 4 0 1 10 00`;
	assert.equal(inspectFfmpegSignatureStatus(valid, 0).primaryFingerprint, fingerprint);
	assert.match(inspectFfmpegSignatureStatus(valid, 0).status, /authenticity still requires/);
	const subkey = valid.replace(fingerprint, "A".repeat(40));
	assert.equal(inspectFfmpegSignatureStatus(`${subkey} ${fingerprint}`, 0).primaryFingerprint, fingerprint);
	for (const status of [
		"",
		subkey,
		`${valid} ${"A".repeat(40)}`,
		`${valid}\n${valid}`,
		"gpg: human output",
		valid.replace("2026-12-01", "invalid"),
		`${valid} extra extra`,
	])
		assert.throws(() => inspectFfmpegSignatureStatus(status, 0));
	for (const bad of [
		"BADSIG",
		"ERRSIG",
		"EXPSIG",
		"EXPKEYSIG",
		"REVKEYSIG",
		"NO_PUBKEY",
		"NODATA",
		"FAILURE",
		"ERROR",
		"KEYEXPIRED",
		"SIGEXPIRED",
		"KEYREVOKED",
	])
		assert.throws(() => inspectFfmpegSignatureStatus(`${valid}\n[GNUPG:] ${bad}`, 0));
	assert.throws(() => inspectFfmpegSignatureStatus(valid, 1));
	const plan = buildPlan(input());
	assert.deepEqual(plan.signatures[0]?.args.slice(-2), [
		input().manifest.evidence.ffmpegSignature.path,
		input().manifest.archives.ffmpeg,
	]);
});

test("Debian plaintext checksum binding requires exact unique x264 identity and valid size", () => {
	const archive = "x264_0.164.3095+gitbaee400.orig.tar.gz";
	const row = ` ${sources.x264.sha256} 12345 ${archive}`;
	const descriptor = `Format: 3.0 (quilt)\nChecksums-Sha256:\n${row}\nFiles:\n other-field-data\n`;
	assert.deepEqual(bindX264Descriptor(descriptor, 12345), {
		archive,
		sha256: sources.x264.sha256,
		size: 12345,
		authenticity: "not established by plaintext binding; authenticated descriptor required",
	});
	assert.equal(bindX264Descriptor(descriptor.replaceAll("\n", "\r\n")).size, 12345);
	for (const size of [12344, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1])
		assert.throws(() => bindX264Descriptor(descriptor, size), /byte size/);
	for (const bad of [
		"Format: 3.0 (quilt)\n",
		descriptor.replace(row, ""),
		descriptor.replace(archive, "different.tar.gz"),
		descriptor.replace(sources.x264.sha256, "a".repeat(64)),
		descriptor.replace(row, `${row}\n${row}`),
		descriptor.replace(row, `${row}\n${row.replace("12345", "12346")}`),
		`${descriptor}Checksums-Sha256:\n${row}\n`,
		descriptor.replace("Checksums-Sha256:", "Checksums-Sha256: inline-data"),
		`-----BEGIN PGP SIGNED MESSAGE-----\n${descriptor}`,
		descriptor.replace(row, `${row}\n malformed-other-row`),
	])
		assert.throws(() => bindX264Descriptor(bad));
	for (const hash of ["abc", sources.x264.sha256.toUpperCase(), "g".repeat(64)])
		assert.throws(() => bindX264Descriptor(descriptor.replace(sources.x264.sha256, hash)), /Malformed/);
	for (const size of ["-1", "+1", "1.2", "01", "9007199254740992", "NaN"])
		assert.throws(() => bindX264Descriptor(descriptor.replace("12345", size)), /Malformed/);
});
