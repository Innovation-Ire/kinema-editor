import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	acknowledgement,
	approvedPolicy,
	createFixtureExecutor,
	type Dependencies,
	execute,
	inspectDebianSignatureStatus,
	inspectSmokeJson,
	signingAcknowledgement,
	type TrustPolicy,
} from "./ffmpeg-execution.ts";
import { evidenceNames, type Input, type Manifest, sources, toolNames } from "./ffmpeg-runtime.ts";

const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const status = (primary: string) =>
	`[GNUPG:] VALIDSIG ${primary} 2026-01-01 1767225600 0 4 0 1 10 00 ${primary}\n`;
const smoke = {
	streams: [
		{
			codec_type: "video",
			codec_name: "h264",
			width: 64,
			height: 64,
			pix_fmt: "yuv420p",
			duration: "1",
			nb_frames: "10",
		},
		{
			codec_type: "audio",
			codec_name: "aac",
			sample_rate: "48000",
			channels: 1,
			duration: "1",
			nb_frames: "48",
		},
	],
	format: { duration: "1", size: "2048" },
};
async function fixture() {
	const root = await fs.mkdtemp(join(tmpdir(), "ffmpeg-executor-"));
	const supplied = join(root, "input");
	await fs.mkdir(supplied);
	const file = async (name: string, bytes = "fixture") => {
		const path = join(supplied, name);
		await fs.writeFile(path, bytes);
		return { path, sha256: hash(bytes), identity: "fixture only", provenance: "not production trust" };
	};
	const tools = {} as Manifest["tools"],
		evidence = {} as Manifest["evidence"];
	for (const name of toolNames) tools[name] = await file(name);
	for (const name of evidenceNames) evidence[name] = await file(name);
	const sdk = join(supplied, "sdk");
	await fs.mkdir(sdk);
	const manifest: Manifest = {
		tools,
		evidence,
		sdk,
		archives: { ffmpeg: (await file("ffmpeg-archive")).path, x264: (await file("x264-archive")).path },
		runnerIdentity: "fixture",
		sourceDateEpoch: "1700000000",
	};
	const policy: TrustPolicy = {
		manifestSha256: hash(JSON.stringify(manifest)),
		debianPrimaryFingerprint: "A".repeat(40),
		ffmpegPrimaryFingerprint: sources.ffmpeg.fingerprint,
		electronPlist: await file(
			"Info.plist",
			"<key>CFBundleShortVersionString</key><string>43.9.1</string><key>LSMinimumSystemVersion</key><string>12.0</string>",
		),
		electronVersion: "43.9.1",
		deploymentTarget: "12.0",
		sdkTreeSha256: hash("[]"),
		executionClosure: [tools.shell],
		approvalReference: "fixture approval only",
	};
	const input: Input = { manifest, work: join(root, "work"), arch: "arm64", deploymentTarget: "12.0" };
	const events: string[] = [];
	const deps: Dependencies = {
		fs: {
			...fs,
			async mkdir(...args) {
				events.push(`mkdir:${args[0]}`);
				return fs.mkdir(...args);
			},
			async rename(...args) {
				events.push(`isolate:${args[0]}`);
				return fs.rename(...args);
			},
		},
		platform: "darwin",
		arch: "arm64",
		machine: "arm64",
		async verifyInputs() {
			events.push("verify");
			return {
				files: {},
				authenticity: "fixture",
				nativeExecution: "not performed",
				redistribution: "not authorized",
			};
		},
		async run(command, env) {
			events.push(`${command.tool.split("/").at(-1)}:${command.args[0]}`);
			assert.equal(env.DYLD_LIBRARY_PATH, undefined);
			let stdout = "";
			if (command.tool === tools.gpgv.path) {
				if (command.args[0] === "--output") {
					await fs.writeFile(
						command.args[1] ?? "",
						`Checksums-Sha256:\n ${sources.x264.sha256} 7 x264_0.164.3095+gitbaee400.orig.tar.gz\n`,
					);
					stdout = status(policy.debianPrimaryFingerprint);
				} else stdout = status(sources.ffmpeg.fingerprint);
			} else if (command.args[0] === "-tf") stdout = "source/\nsource/configure\n";
			else if (command.args[0] === "-tvf") stdout = "drwx source/\n-rwx source/configure\n";
			else if (command.tool === tools.mv.path) {
				await fs.mkdir(join(input.work, "x264-prefix"));
				await fs.mkdir(join(input.work, "relocated runtime/ffmpeg/bin"), { recursive: true });
				const bytes = Buffer.alloc(16);
				bytes.writeUInt32LE(0xfeedfacf, 0);
				bytes.writeUInt32LE(0x0100000c, 4);
				bytes.writeUInt32LE(2, 12);
				for (const name of ["ffmpeg", "ffprobe"])
					await fs.writeFile(join(input.work, "relocated runtime/ffmpeg/bin", name), bytes);
			} else if (command.args[0] === "-L")
				stdout = "binary:\n /usr/lib/libSystem.B.dylib (compatibility version 1.0.0)\n";
			else if (command.args[0] === "-l")
				stdout = "cmd LC_BUILD_VERSION\n cmdsize 32\n platform 1\n minos 12.0\n";
			else if (command.args.includes("-show_streams")) stdout = JSON.stringify(smoke);
			return { status: 0, stdout, stderr: "" };
		},
	};
	return { root, input, policy, deps, events, cleanup: () => fs.rm(root, { recursive: true, force: true }) };
}
test("production trust remains absent and default is read-only", async () => {
	const f = await fixture();
	try {
		assert.equal(approvedPolicy, null);
		await execute(f.input);
		await assert.rejects(
			execute(f.input, {
				execute: true,
				manifestBytes: Buffer.from(JSON.stringify(f.input.manifest)),
				electronInfo: f.policy.electronPlist.path,
				approval: acknowledgement,
			}),
			/trust policy/,
		);
		assert.deepEqual(f.events, []);
		await assert.rejects(fs.lstat(f.input.work), { code: "ENOENT" });
	} finally {
		await f.cleanup();
	}
});
test("approval, native architecture, manifest pins and evidence all fail before work", async () => {
	for (const failure of ["approval", "signing", "arch", "manifest", "evidence", "sdk", "existing"] as const) {
		const f = await fixture();
		try {
			if (failure === "arch") f.deps.machine = "x86_64";
			if (failure === "manifest") f.input.manifest.runnerIdentity = "untrusted";
			if (failure === "evidence")
				f.deps.verifyInputs = async () => {
					throw new Error("missing evidence");
				};
			if (failure === "sdk") await fs.writeFile(join(f.input.manifest.sdk, "tamper"), "tamper");
			if (failure === "existing") await fs.mkdir(f.input.work);
			await assert.rejects(
				createFixtureExecutor(f.policy, f.deps)(f.input, {
					execute: true,
					manifestBytes: Buffer.from(JSON.stringify(f.input.manifest)),
					electronInfo: f.policy.electronPlist.path,
					approval: failure === "approval" ? undefined : acknowledgement,
					sign: failure === "signing",
				}),
			);
			assert.ok(
				f.events.every((event) => event === "verify"),
				failure,
			);
		} finally {
			await f.cleanup();
		}
	}
});
test("authenticated pipeline orders validation, extraction, isolation, audit, signing and smoke", async () => {
	const f = await fixture();
	try {
		const result = await createFixtureExecutor(f.policy, f.deps)(f.input, {
			execute: true,
			manifestBytes: Buffer.from(JSON.stringify(f.input.manifest)),
			electronInfo: f.policy.electronPlist.path,
			sign: true,
			approval: signingAcknowledgement,
		});
		assert.ok("evidence" in result);
		const at = (name: string) => f.events.findIndex((event) => event.startsWith(name));
		assert.equal(f.events[0], "verify");
		assert.ok(at("gpgv:--output") < at("tar:-tf"));
		assert.ok(f.events.lastIndexOf("tar:-tvf") < at("tar:-xf"));
		assert.ok(at("tar:-xf") < at("shell:"));
		assert.ok(at("mv:") < at("isolate:"));
		assert.ok(f.events.findLastIndex((e) => e.startsWith("isolate:")) < at("otool:"));
		assert.ok(f.events.lastIndexOf("otool:-l") < at("codesign:"));
		assert.ok(at("codesign:") < at("ffmpeg:-version"));
		const written = JSON.parse(
			await fs.readFile(join(f.input.work, "relocated runtime/ffmpeg/build-manifest.json"), "utf8"),
		);
		assert.equal(written.decode, "passed");
		assert.equal(written.signing, "ad-hoc");
	} finally {
		await f.cleanup();
	}
});
test("untrusted signer and unsafe archive stop before extraction/build", async () => {
	for (const mode of ["signer", "archive", "decode", "smoke"] as const) {
		const f = await fixture();
		try {
			const original = f.deps.run;
			f.deps.run = async (command, env) => {
				const result = await original(command, env);
				if (mode === "signer" && command.args[0] === "--output") result.stdout = status("B".repeat(40));
				if (mode === "archive" && command.args[0] === "-tf") result.stdout = "../configure";
				if (mode === "decode" && command.args.includes("-xerror")) result.status = 1;
				if (mode === "smoke" && command.args.includes("-show_streams")) result.stdout = "{}";
				return result;
			};
			await assert.rejects(
				createFixtureExecutor(f.policy, f.deps)(f.input, {
					execute: true,
					manifestBytes: Buffer.from(JSON.stringify(f.input.manifest)),
					electronInfo: f.policy.electronPlist.path,
					approval: acknowledgement,
				}),
			);
			if (mode === "signer" || mode === "archive") assert.ok(!f.events.includes("tar:-xf"));
			await assert.rejects(fs.lstat(join(f.input.work, "relocated runtime/ffmpeg/build-manifest.json")), {
				code: "ENOENT",
			});
		} finally {
			await f.cleanup();
		}
	}
});
test("status and codec JSON validators reject malformed or incomplete evidence", () => {
	assert.doesNotThrow(() => inspectDebianSignatureStatus(status("A".repeat(40)), 0, "A".repeat(40)));
	assert.throws(() => inspectDebianSignatureStatus(status("A".repeat(40)), 1, "A".repeat(40)));
	assert.throws(() =>
		inspectDebianSignatureStatus(`${status("A".repeat(40))}[GNUPG:] BADSIG bad`, 0, "A".repeat(40)),
	);
	assert.doesNotThrow(() => inspectSmokeJson(JSON.stringify(smoke)));
	for (const altered of [
		{ ...smoke, format: { duration: "NaN", size: 1 } },
		{ ...smoke, streams: [smoke.streams[0]] },
		{ ...smoke, format: { duration: 1, size: 0 } },
	])
		assert.throws(() => inspectSmokeJson(JSON.stringify(altered)));
});
