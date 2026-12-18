import { createHash } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
	auditDeploymentTarget,
	type Command,
	electronEvidence,
	parseLinks,
	parseRpaths,
} from "./postgres-runtime.ts";

export const sources = {
	ffmpeg: {
		version: "5.1.9",
		url: "https://ffmpeg.org/releases/ffmpeg-5.1.9.tar.xz",
		sha256: "d9b593bb2ba93d4b50f74177e0cdcd41747e708596367deed0c30348a71dd176",
		provenance: "Homebrew metadata d60feb67e5d9e0f279be47ad5dde0f70ba7d0189; signature pending",
		fingerprint: "FCF986EA15E6E293A5644F10B4322F04D67658D8",
		fingerprintProvenance: "https://ffmpeg.org/download.html",
		signatureUrl: "https://ffmpeg.org/releases/ffmpeg-5.1.9.tar.xz.asc",
	},
	x264: {
		version: "0.164 r3095",
		url: "https://deb.debian.org/debian/pool/main/x/x264/x264_0.164.3095+gitbaee400.orig.tar.gz",
		sha256: "8b237e94b08c196a1da22f2f25875f10be4cff3648df4eeff21e00da8f683fc2",
		provenance: "Debian x264_0.164.3095+gitbaee400-3.dsc; signature/upstream match pending",
		commit: "baee400fa9ced6f5481a728138fed6e867b0ff7f",
	},
} as const;

export const toolNames = [
	"shell",
	"clang",
	"make",
	"ar",
	"ranlib",
	"pkgConfig",
	"gpgv",
	"tar",
	"mv",
	"otool",
	"codesign",
] as const;
export const evidenceNames = [
	"ffmpegSignature",
	"ffmpegKeyring",
	"debianDescriptor",
	"debianKeyring",
	"x264UpstreamMatch",
	"sdkIdentity",
] as const;
export type SuppliedFile = { path: string; sha256: string; identity: string; provenance: string };
export type Manifest = {
	archives: { ffmpeg: string; x264: string };
	tools: Record<(typeof toolNames)[number], SuppliedFile>;
	evidence: Record<(typeof evidenceNames)[number], SuppliedFile>;
	sdk: string;
	runnerIdentity: string;
	sourceDateEpoch: string;
};
export type Input = { manifest: Manifest; work: string; arch: "arm64" | "x64"; deploymentTarget: string };
export type PlannedCommand = Command & { cwd: string };

function path(value: unknown): asserts value is string {
	// Configure/make interpolate some paths internally, even with argv-based invocation.
	if (
		typeof value !== "string" ||
		!isAbsolute(value) ||
		!/^\/[A-Za-z0-9_./+-]+$/.test(value) ||
		value.split("/").includes("..")
	)
		throw new Error("Supply absolute, shell-safe whitespace-free input/build paths.");
}
function record(value: unknown): asserts value is Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value))
		throw new Error("Missing manifest object.");
}
function nonempty(value: unknown): asserts value is string {
	if (typeof value !== "string" || !value.trim() || /[\r\n\0]/.test(value))
		throw new Error("Missing identity/provenance.");
}
export function parseManifest(value: unknown): Manifest {
	record(value);
	record(value.archives);
	path(value.archives.ffmpeg);
	path(value.archives.x264);
	for (const [group, names] of [
		[value.tools, toolNames],
		[value.evidence, evidenceNames],
	] as const) {
		record(group);
		for (const name of names) {
			const file = group[name];
			record(file);
			path(file.path);
			if (typeof file.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(file.sha256))
				throw new Error(`Missing SHA256: ${name}`);
			nonempty(file.identity);
			nonempty(file.provenance);
		}
	}
	path(value.sdk);
	nonempty(value.runnerIdentity);
	if (typeof value.sourceDateEpoch !== "string" || !/^\d{1,12}$/.test(value.sourceDateEpoch))
		throw new Error("Supply SOURCE_DATE_EPOCH.");
	return value as Manifest;
}
// This checks supplied status text, not the signature or the provenance of that text.
export function inspectFfmpegSignatureStatus(status: string, exitCode: number) {
	if (exitCode !== 0) throw new Error("Signature command did not succeed.");
	const records = status
		.split("\n")
		.filter((line) => line.trim())
		.map((line) => {
			if (!line.startsWith("[GNUPG:] ")) throw new Error("Require isolated GnuPG status output.");
			return line.slice(9).split(/\s+/);
		});
	const rejected = new Set([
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
	]);
	if (records.some(([kind]) => rejected.has(kind ?? ""))) throw new Error("Rejected signature status.");
	const signatures = records.filter(([kind]) => kind === "VALIDSIG");
	if (signatures.length !== 1) throw new Error("Require exactly one VALIDSIG.");
	const fields = signatures[0];
	if (
		!fields ||
		![10, 11].includes(fields.length) ||
		!/^[A-F0-9]{40}$/.test(fields[1] ?? "") ||
		!/^\d{4}-\d{2}-\d{2}$/.test(fields[2] ?? "") ||
		!fields.slice(3, 9).every((field) => /^\d+$/.test(field)) ||
		!/^[A-Fa-f0-9]{2}$/.test(fields[9] ?? "")
	)
		throw new Error("Malformed VALIDSIG.");
	const primaryFingerprint = fields[10] ?? fields[1];
	if (primaryFingerprint !== sources.ffmpeg.fingerprint)
		throw new Error("Unexpected FFmpeg primary fingerprint.");
	return {
		primaryFingerprint,
		status:
			"supplied status matches expected signer; authenticity still requires approved tool/key provenance and actual archive verification",
	};
}

// The caller must authenticate the descriptor first; parsing plaintext is not signature verification.
export function bindX264Descriptor(plaintext: string, archiveSize?: number) {
	const archive = "x264_0.164.3095+gitbaee400.orig.tar.gz";
	const lines = plaintext.replace(/\r\n/g, "\n").split("\n");
	if (plaintext.includes("-----BEGIN PGP") || /[\r\0]/.test(lines.join("\n")))
		throw new Error("Supply authenticated descriptor plaintext, not an armored signature.");
	const headers = lines.flatMap((line, index) => (/^Checksums-Sha256:/.test(line) ? [index] : []));
	const start = headers[0];
	if (headers.length !== 1 || start === undefined || lines[start] !== "Checksums-Sha256:")
		throw new Error("Require exactly one Checksums-Sha256 field.");
	const entries = new Map<string, { sha256: string; size: number }>();
	for (let index = start + 1; index < lines.length; index++) {
		const line = lines[index];
		if (!line || !/^[ \t]/.test(line)) break;
		const match = line.match(/^[ \t]+([a-f0-9]{64})[ \t]+(0|[1-9][0-9]*)[ \t]+([^\s/]+)[ \t]*$/);
		if (!match?.[1] || !match[2] || !match[3] || !Number.isSafeInteger(Number(match[2])))
			throw new Error("Malformed Checksums-Sha256 hash/size/name row.");
		if (entries.has(match[3])) throw new Error("Duplicate Checksums-Sha256 archive row.");
		entries.set(match[3], { sha256: match[1], size: Number(match[2]) });
	}
	const entry = entries.get(archive);
	if (!entry || entry.sha256 !== sources.x264.sha256)
		throw new Error("Descriptor does not bind the pinned x264 archive name/digest.");
	if (
		archiveSize !== undefined &&
		(!Number.isSafeInteger(archiveSize) || archiveSize < 0 || archiveSize !== entry.size)
	)
		throw new Error("Supplied archive byte size does not match descriptor.");
	return {
		archive,
		...entry,
		authenticity: "not established by plaintext binding; authenticated descriptor required",
	};
}

export function verifyDigest(bytes: Buffer, expected: string) {
	if (!/^[a-f0-9]{64}$/.test(expected) || createHash("sha256").update(bytes).digest("hex") !== expected)
		throw new Error("SHA256 mismatch; no source extracted or tools executed.");
}
export async function verifyLocalFile(file: string, sha256: string) {
	path(file);
	if (!(await lstat(file)).isFile()) throw new Error("Require regular local input.");
	verifyDigest(await readFile(file), sha256);
}
export async function verifyInputs(manifest: Manifest) {
	parseManifest(manifest);
	const results: Record<string, { sha256: string; trust: string }> = {};
	const check = async (name: string, file: string, sha256: string, trust: string) => {
		await verifyLocalFile(file, sha256);
		results[name] = { sha256, trust };
	};
	for (const name of ["ffmpeg", "x264"] as const)
		await check(
			name,
			manifest.archives[name],
			sources[name].sha256,
			"repository candidate digest; authenticity pending",
		);
	for (const group of [manifest.tools, manifest.evidence])
		for (const [name, file] of Object.entries(group))
			await check(name, file.path, file.sha256, "user-supplied digest; not a repository trust pin");
	return {
		files: results,
		authenticity: "pending",
		nativeExecution: "not performed",
		redistribution: "not authorized",
	};
}

export function validateArchiveEntries(names: string[], verbose: string[]) {
	const root = names[0]?.split("/")[0];
	if (
		!root ||
		root === "." ||
		root === ".." ||
		!names.includes(`${root}/configure`) ||
		names.length !== verbose.length
	)
		throw new Error("Missing single source root/configure or archive listing.");
	for (const name of names)
		if (!name.startsWith(`${root}/`) || name.split("/").includes("..") || /[\r\n\0]/.test(name))
			throw new Error("Unsafe archive member.");
	if (verbose.some((line) => !/^[d-]/.test(line)))
		throw new Error("Archive links/special files not accepted.");
}

export function auditBinary(
	bytes: Buffer,
	links: string,
	loads: string,
	arch: Input["arch"],
	deploymentTarget: string,
) {
	if (
		!["arm64", "x64"].includes(arch) ||
		bytes.length < 16 ||
		bytes.readUInt32LE(0) !== 0xfeedfacf ||
		bytes.readUInt32LE(4) !== (arch === "arm64" ? 0x0100000c : 0x01000007) ||
		bytes.readUInt32LE(12) !== 2
	)
		throw new Error("Require thin native Mach-O executable.");
	auditDeploymentTarget(loads, deploymentTarget);
	for (const link of parseLinks(links))
		if (!/^(\/usr\/lib\/|\/System\/Library\/)/.test(link) || link.split("/").includes(".."))
			throw new Error(`Non-system dependency: ${link}`);
	if (parseRpaths(loads).length) throw new Error("Static-library build must not retain rpaths.");
}

export function buildPlan(input: Input) {
	const m = parseManifest(input.manifest);
	path(input.work);
	if (!["arm64", "x64"].includes(input.arch) || !/^\d+\.\d+(?:\.\d+)?$/.test(input.deploymentTarget))
		throw new Error("Invalid architecture/deployment target.");
	const work = input.work;
	const x264 = join(work, "x264-prefix");
	const prefix = join(work, "ffmpeg-prefix");
	const output = join(work, "relocated runtime/ffmpeg");
	const nativeArch = input.arch === "x64" ? "x86_64" : "arm64";
	const command = (tool: keyof Manifest["tools"], args: string[], cwd = work): PlannedCommand => ({
		tool: m.tools[tool].path,
		args,
		cwd,
	});
	const cflags = `-O2 -arch ${nativeArch} -isysroot ${m.sdk} -mmacosx-version-min=${input.deploymentTarget}`;
	const environment = {
		PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
		HOME: work,
		TMPDIR: "/tmp",
		LANG: "C",
		LC_ALL: "C",
		TZ: "UTC",
		SOURCE_DATE_EPOCH: m.sourceDateEpoch,
		MACOSX_DEPLOYMENT_TARGET: input.deploymentTarget,
		SDKROOT: m.sdk,
		CC: m.tools.clang.path,
		AR: m.tools.ar.path,
		RANLIB: m.tools.ranlib.path,
		CONFIG_SHELL: m.tools.shell.path,
		CFLAGS: cflags,
		LDFLAGS: cflags,
		PKG_CONFIG: m.tools.pkgConfig.path,
		PKG_CONFIG_PATH: "",
		PKG_CONFIG_LIBDIR: join(x264, "lib/pkgconfig"),
		PKG_CONFIG_SYSROOT_DIR: "",
	};
	const signatures = [
		command("gpgv", [
			"--homedir",
			join(work, "empty-gnupg"),
			"--status-fd",
			"1",
			"--keyring",
			m.evidence.ffmpegKeyring.path,
			m.evidence.ffmpegSignature.path,
			m.archives.ffmpeg,
		]),
		command("gpgv", [
			"--homedir",
			join(work, "empty-gnupg"),
			"--status-fd",
			"1",
			"--keyring",
			m.evidence.debianKeyring.path,
			m.evidence.debianDescriptor.path,
		]),
	];
	const archives = (["x264", "ffmpeg"] as const).map((name) => ({
		name,
		inspect: [command("tar", ["-tf", m.archives[name]]), command("tar", ["-tvf", m.archives[name]])],
		extractAfterValidation: command("tar", [
			"-xf",
			m.archives[name],
			"--no-same-owner",
			"--strip-components",
			"1",
			"-C",
			join(work, `${name}-source`),
		]),
	}));
	const commands = [
		command(
			"shell",
			[
				join(work, "x264-source/configure"),
				`--prefix=${x264}`,
				"--enable-static",
				"--enable-pic",
				"--disable-cli",
				"--disable-opencl",
				"--disable-asm",
			],
			join(work, "x264-source"),
		),
		command("make", ["-j2"], join(work, "x264-source")),
		command("make", ["install"], join(work, "x264-source")),
		command(
			"shell",
			[
				join(work, "ffmpeg-source/configure"),
				`--prefix=${prefix}`,
				`--cc=${m.tools.clang.path}`,
				`--ar=${m.tools.ar.path}`,
				`--ranlib=${m.tools.ranlib.path}`,
				`--pkg-config=${m.tools.pkgConfig.path}`,
				"--pkg-config-flags=--static",
				`--extra-cflags=${cflags}`,
				`--extra-ldflags=${cflags}`,
				"--enable-gpl",
				"--enable-libx264",
				"--enable-static",
				"--disable-shared",
				"--disable-autodetect",
				"--disable-asm",
				"--disable-doc",
				"--disable-ffplay",
			],
			join(work, "ffmpeg-source"),
		),
		command("make", ["-j2"], join(work, "ffmpeg-source")),
		command("make", ["install"], join(work, "ffmpeg-source")),
	];
	const audit = ["ffmpeg", "ffprobe"].flatMap((name) => {
		const binary = join(output, "bin", name);
		return [command("otool", ["-L", binary]), command("otool", ["-l", binary])];
	});
	const signingAfterAudit = ["ffmpeg", "ffprobe"].flatMap((name) => [
		command("codesign", ["--force", "--sign", "-", "--timestamp=none", join(output, "bin", name)]),
		command("codesign", ["--verify", "--strict", join(output, "bin", name)]),
	]);
	const media = join(work, "relocated runtime/smoke.mp4");
	const smoke = (name: string, args: string[]): PlannedCommand => ({
		tool: join(output, "bin", name),
		args,
		cwd: output,
	});
	return {
		mode: "read-only plan; execution requires independently approved repository policy",
		sources,
		input,
		prefix,
		output,
		environmentPolicy:
			"Replace environment, do not merge inherited variables. Native requested Mac architecture only.",
		environment,
		smokeEnvironment: { PATH: "/usr/bin:/bin", HOME: work, LANG: "C", LC_ALL: "C" },
		signatures,
		archives,
		commands,
		relocation: command("mv", [prefix, output]),
		audit,
		signingAfterAudit,
		smoke: [
			smoke("ffmpeg", ["-version"]),
			smoke("ffprobe", ["-version"]),
			smoke("ffmpeg", [
				"-nostdin",
				"-n",
				"-f",
				"lavfi",
				"-i",
				"testsrc2=size=64x64:rate=10",
				"-f",
				"lavfi",
				"-i",
				"sine=frequency=1000:sample_rate=48000",
				"-t",
				"1",
				"-c:v",
				"libx264",
				"-pix_fmt",
				"yuv420p",
				"-c:a",
				"aac",
				media,
			]),
			smoke("ffprobe", ["-v", "error", "-show_streams", "-of", "json", media]),
			smoke("ffmpeg", [
				"-nostdin",
				"-v",
				"error",
				"-xerror",
				"-i",
				media,
				"-map",
				"0:v:0",
				"-map",
				"0:a:0",
				"-f",
				"null",
				"-",
			]),
		],
		pending: [
			"Owner approval for acquisition, source execution, native builds, relocation/signing and smoke; no approval inferred from this plan.",
			"Approve supplied build-tool/keyring/SDK identities and their full dependency closure; user hashes are not trusted pins or SDK tree verification.",
			`Verify FFmpeg detached signature and VALIDSIG primary fingerprint ${sources.ffmpeg.fingerprint}; key identity must be independently approved.`,
			`Verify Debian descriptor signature with approved signer/keyring, bind its Checksums-Sha256 archive entry, and independently match x264 commit ${sources.x264.commit}.`,
			"Use fresh empty work/source/empty-gnupg directories; validate both archive listings before extraction; never reuse a build tree.",
			"After moving prefix to absent destination with spaces, make x264/source build prefixes unavailable; run auditBinary on both outputs before signing. Reject non-system dylibs rather than silently bundling them.",
			"Check smoke JSON for h264/aac streams and decoded frames; run application proxy/sequence/native media tests on both Mac architectures. Bit-for-bit reproducibility unproven.",
			"Owner/legal GPL redistribution, corresponding-source/notices/build modifications delivery and patent review; hash final signed assets before staging.",
		],
	};
}

async function main() {
	const args = process.argv.slice(2);
	const values: Record<string, string> = {};
	let verify = false;
	let executeRequested = false;
	let sign = false;
	for (let i = 0; i < args.length; i++) {
		const key = args[i];
		if (key === "--verify-inputs" && !verify) {
			verify = true;
			continue;
		}
		if (key === "--execute" && !executeRequested) {
			executeRequested = true;
			continue;
		}
		if (key === "--sign" && !sign) {
			sign = true;
			continue;
		}
		const value = args[++i];
		if (
			!key ||
			!["--manifest", "--work", "--arch", "--deployment-target", "--electron-info"].includes(key) ||
			!value ||
			value.startsWith("--") ||
			values[key]
		)
			throw new Error(
				"Usage: ffmpeg-runtime.ts --manifest FILE --work /new/build --arch arm64|x64 --deployment-target VERSION [--verify-inputs] [--execute --electron-info FILE [--sign]]; execution requires approved repository trust policy.",
			);
		values[key] = value;
	}
	if (!values["--manifest"] || !values["--work"]) throw new Error("Missing manifest/work.");
	const manifestBytes = await readFile(values["--manifest"]);
	const manifest = parseManifest(JSON.parse(manifestBytes.toString("utf8")));
	const targets = JSON.parse(
		await readFile(new URL("../../apps/desktop/runtime-targets.json", import.meta.url), "utf8"),
	);
	if (!values["--deployment-target"] || values["--deployment-target"] !== targets.minimumDeploymentTarget)
		throw new Error("Deployment target must match shared desktop runtime target.");
	const plan = buildPlan({
		manifest,
		work: values["--work"],
		arch: values["--arch"] as Input["arch"],
		deploymentTarget: values["--deployment-target"],
	});
	if (sign && !executeRequested) throw new Error("--sign requires --execute.");
	if (executeRequested) {
		const info = values["--electron-info"];
		if (!info) throw new Error("--execute requires --electron-info from pinned Electron.");
		const desktop = JSON.parse(
			await readFile(new URL("../../apps/desktop/package.json", import.meta.url), "utf8"),
		);
		if (targets.electronVersion !== desktop.devDependencies.electron)
			throw new Error("Shared target must match pinned Electron.");
		electronEvidence(await readFile(info, "utf8"), desktop.devDependencies.electron);
		const { execute } = await import("./ffmpeg-execution.ts");
		const result = await execute(plan.input, {
			execute: true,
			sign,
			approval: process.env.KINEMA_FFMPEG_BUILD_APPROVAL,
			manifestBytes,
			electronInfo: info,
		});
		process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
		return;
	}
	process.stdout.write(
		`${JSON.stringify({ ...plan, verification: verify ? await verifyInputs(manifest) : "not requested; all hashes/signatures pending" }, null, 2)}\n`,
	);
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
	main().catch((error: unknown) => {
		console.error(error);
		process.exitCode = 1;
	});
