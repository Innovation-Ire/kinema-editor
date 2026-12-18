import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import { machine } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import {
	auditBinary,
	bindX264Descriptor,
	buildPlan,
	type Input,
	inspectFfmpegSignatureStatus,
	type PlannedCommand,
	type SuppliedFile,
	sources,
	validateArchiveEntries,
	verifyDigest,
	verifyInputs,
} from "./ffmpeg-runtime.ts";
import { electronEvidence } from "./postgres-runtime.ts";

export const acknowledgement = "approved-ffmpeg-5.1.9-build-relocate-smoke";
export const signingAcknowledgement = "approved-ffmpeg-5.1.9-build-relocate-sign-smoke";
export type TrustPolicy = {
	manifestSha256: string;
	debianPrimaryFingerprint: string;
	ffmpegPrimaryFingerprint: typeof sources.ffmpeg.fingerprint;
	electronPlist: SuppliedFile;
	electronVersion: string;
	deploymentTarget: string;
	sdkTreeSha256: string;
	// Independently reviewed closure of shell/build utilities and their dependencies.
	executionClosure: SuppliedFile[];
	approvalReference: string;
};
// No caller-supplied manifest or CLI option can populate this repository trust anchor.
export const approvedPolicy: TrustPolicy | null = null;
export type ExecutionOptions = {
	execute?: boolean;
	approval?: string;
	sign?: boolean;
	manifestBytes?: Buffer;
	electronInfo?: string;
};
type Result = { stdout: string; stderr: string; status: number };
export type Dependencies = {
	fs: Pick<typeof fs, "readFile" | "lstat" | "realpath" | "readdir" | "rename" | "writeFile"> & {
		mkdir: (path: string, options?: { mode?: number }) => Promise<unknown>;
	};
	verifyInputs: typeof verifyInputs;
	platform: string;
	arch: string;
	machine: string;
	run: (command: PlannedCommand, env: NodeJS.ProcessEnv) => Promise<Result>;
};
const digest = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
export const nativeDependencies: Dependencies = {
	fs,
	verifyInputs,
	platform: process.platform,
	arch: process.arch,
	machine: machine(),
	async run(command, env) {
		const result = spawnSync(command.tool, command.args, {
			cwd: command.cwd,
			env,
			encoding: "utf8",
			maxBuffer: 64 * 1024 * 1024,
		});
		if (result.error) throw result.error;
		return { stdout: result.stdout, stderr: result.stderr, status: result.status ?? -1 };
	},
};

export function inspectDebianSignatureStatus(status: string, exitCode: number, primary: string) {
	if (!/^[A-F0-9]{40}$/.test(primary))
		throw new Error("Missing independently approved Debian primary signer fingerprint.");
	// Reuse the strict status parser, substituting only the already-pinned primary field.
	const lines = status.split("\n");
	const valid = lines.filter((line) => line.startsWith("[GNUPG:] VALIDSIG "));
	if (valid.length !== 1) throw new Error("Require exactly one Debian VALIDSIG.");
	const fields = valid[0]?.split(/\s+/) ?? [];
	const index = fields.length === 12 ? 11 : 2;
	if (fields[index] !== primary) throw new Error("Unexpected Debian primary fingerprint.");
	fields[index] = sources.ffmpeg.fingerprint;
	inspectFfmpegSignatureStatus(
		lines.map((line) => (line === valid[0] ? fields.join(" ") : line)).join("\n"),
		exitCode,
	);
	return { primaryFingerprint: primary };
}

export function inspectSmokeJson(text: string) {
	const data = JSON.parse(text);
	const streams = data.streams;
	if (!Array.isArray(streams) || streams.length !== 2) throw new Error("Require exactly two smoke streams.");
	const video = streams.find((s) => s.codec_type === "video");
	const audio = streams.find((s) => s.codec_type === "audio");
	const positive = (value: unknown) =>
		(typeof value === "number" || typeof value === "string") &&
		Number.isFinite(Number(value)) &&
		Number(value) > 0;
	if (
		video?.codec_name !== "h264" ||
		video.width !== 64 ||
		video.height !== 64 ||
		video.pix_fmt !== "yuv420p" ||
		audio?.codec_name !== "aac" ||
		Number(audio.sample_rate) !== 48000 ||
		!positive(audio.channels) ||
		!streams.every((s) => positive(s.duration) && positive(s.nb_frames)) ||
		!positive(data.format?.duration) ||
		Number(data.format.duration) < 0.9 ||
		Number(data.format.duration) > 1.3 ||
		!positive(data.format?.size)
	)
		throw new Error("Invalid h264/aac smoke streams, duration, frames or size.");
	return data;
}

// Dependency/policy injection is for offline fixtures; the public execute entry never accepts a policy.
export function createFixtureExecutor(policy: TrustPolicy | null, deps: Dependencies) {
	return async (suppliedInput: Input, options: ExecutionOptions = {}) => {
		const input: Input = structuredClone(suppliedInput);
		const plan = buildPlan(input);
		if (!options.execute) return plan;
		if (!policy)
			throw new Error(
				"No independently approved repository trust policy: pin manifest SHA256, Debian primary signer, keyrings/tools/SDK closure, upstream-match evidence and Electron Info.plist before execution.",
			);
		if (options.approval !== (options.sign ? signingAcknowledgement : acknowledgement))
			throw new Error("Explicit execution approval acknowledgement missing.");
		if (
			deps.platform !== "darwin" ||
			deps.arch !== input.arch ||
			deps.machine !== (input.arch === "arm64" ? "arm64" : "x86_64")
		)
			throw new Error("Native requested macOS architecture required; no Rosetta.");
		if (
			!policy.approvalReference.trim() ||
			!policy.executionClosure.length ||
			!/^[A-F0-9]{40}$/.test(policy.debianPrimaryFingerprint) ||
			policy.ffmpegPrimaryFingerprint !== sources.ffmpeg.fingerprint
		)
			throw new Error("Incomplete independently approved trust policy.");
		if (!options.manifestBytes) throw new Error("Execution requires raw manifest bytes.");
		const manifestBytes = Buffer.from(options.manifestBytes);
		verifyDigest(manifestBytes, policy.manifestSha256);
		if (JSON.stringify(JSON.parse(manifestBytes.toString("utf8"))) !== JSON.stringify(input.manifest))
			throw new Error("Input differs from pinned raw manifest.");
		if (options.electronInfo !== policy.electronPlist.path)
			throw new Error("Electron Info.plist path differs from approved policy.");
		if (input.deploymentTarget !== policy.deploymentTarget)
			throw new Error("Deployment target differs from approved policy.");
		const io = deps.fs;
		const canonical = async (path: string, directory = false) => {
			const stat = await io.lstat(path);
			if ((directory ? !stat.isDirectory() : !stat.isFile()) || (await io.realpath(path)) !== resolve(path))
				throw new Error(`Noncanonical/symlink input: ${path}`);
			return stat;
		};
		const pinnedFile = async (file: SuppliedFile) => {
			await canonical(file.path);
			verifyDigest(await io.readFile(file.path), file.sha256);
		};
		const allInputs = [
			...Object.values(input.manifest.archives),
			...Object.values(input.manifest.tools).map((f) => f.path),
			...Object.values(input.manifest.evidence).map((f) => f.path),
			...policy.executionClosure.map((f) => f.path),
			policy.electronPlist.path,
			input.manifest.sdk,
		];
		const overlaps = (a: string, b: string) =>
			a === b || a.startsWith(`${b}${sep}`) || b.startsWith(`${a}${sep}`);
		if (allInputs.some((path) => overlaps(resolve(input.work), resolve(path))))
			throw new Error("Work must be isolated from all inputs.");
		await canonical(dirname(input.work), true);
		try {
			await io.lstat(input.work);
			throw new Error("Work directory must be absent.");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
		for (const path of allInputs) await canonical(path, path === input.manifest.sdk);
		const verification = await deps.verifyInputs(input.manifest);
		for (const file of policy.executionClosure) await pinnedFile(file);
		await pinnedFile(policy.electronPlist);
		const electron = electronEvidence(
			await io.readFile(policy.electronPlist.path, "utf8"),
			policy.electronVersion,
		);
		const version = (value: string) => value.split(".").map(Number);
		const target = version(input.deploymentTarget),
			minimum = version(electron.electronMinimum);
		const comparison = [0, 1, 2].map((i) => (target[i] ?? 0) - (minimum[i] ?? 0)).find((n) => n !== 0) ?? 0;
		if (comparison < 0) throw new Error("Electron minimum exceeds deployment target.");
		const tree: Array<[string, string]> = [];
		const scan = async (directory: string, prefix = ""): Promise<void> => {
			for (const name of (await io.readdir(directory)).sort()) {
				const path = join(directory, name),
					relative = `${prefix}${name}`;
				const stat = await io.lstat(path);
				if (stat.isDirectory()) {
					await canonical(path, true);
					await scan(path, `${relative}/`);
				} else {
					await canonical(path);
					tree.push([relative, digest(await io.readFile(path))]);
				}
			}
		};
		await scan(input.manifest.sdk);
		verifyDigest(Buffer.from(JSON.stringify(tree)), policy.sdkTreeSha256);
		// Every read-only gate above must pass before creating directories or invoking any tool.
		await io.mkdir(input.work, { mode: 0o700 });
		for (const name of ["empty-gnupg", "x264-source", "ffmpeg-source", "relocated runtime", "tmp"])
			await io.mkdir(join(input.work, name), { mode: 0o700 });
		const environment = { ...plan.environment, TMPDIR: join(input.work, "tmp") };
		const transcript: Array<{ command: PlannedCommand; result: Result }> = [];
		const run = async (command: PlannedCommand | undefined, env: NodeJS.ProcessEnv = environment) => {
			if (!command) throw new Error("Missing planned command.");
			const result = await deps.run(command, env);
			transcript.push({ command, result });
			if (result.status !== 0)
				throw new Error(`Command failed (${result.status}): ${command.tool}: ${result.stderr}`);
			return result.stdout.trimEnd();
		};
		const ffmpegSignature = inspectFfmpegSignatureStatus(await run(plan.signatures[0]), 0);
		const descriptorPath = join(input.work, "authenticated-x264.dsc");
		const debianCommand = plan.signatures[1];
		if (!debianCommand) throw new Error("Missing Debian signature command.");
		const debianSignature = inspectDebianSignatureStatus(
			await run({ ...debianCommand, args: ["--output", descriptorPath, ...debianCommand.args] }),
			0,
			policy.debianPrimaryFingerprint,
		);
		const descriptor = bindX264Descriptor(
			await io.readFile(descriptorPath, "utf8"),
			(await io.lstat(input.manifest.archives.x264)).size,
		);
		for (const archive of plan.archives) {
			const names = (await run(archive.inspect[0])).split("\n");
			const verbose = (await run(archive.inspect[1])).split("\n");
			validateArchiveEntries(names, verbose);
		}
		for (const archive of plan.archives) await run(archive.extractAfterValidation);
		for (const command of plan.commands) await run(command);
		await run(plan.relocation);
		for (const name of ["x264-source", "ffmpeg-source", "x264-prefix"]) {
			const path = join(input.work, name);
			await canonical(path, true);
			await io.rename(path, join(input.work, `isolated-${name}`));
		}
		try {
			await io.lstat(plan.prefix);
			throw new Error("Original FFmpeg prefix remains available.");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
		for (const [index, name] of ["ffmpeg", "ffprobe"].entries()) {
			const binary = join(plan.output, "bin", name);
			await canonical(binary);
			auditBinary(
				await io.readFile(binary),
				await run(plan.audit[index * 2]),
				await run(plan.audit[index * 2 + 1]),
				input.arch,
				input.deploymentTarget,
			);
		}
		if (options.sign) for (const command of plan.signingAfterAudit) await run(command);
		let smoke: unknown;
		for (const [index, command] of plan.smoke.entries()) {
			const actual = index === 3 ? { ...command, args: ["-show_format", ...command.args] } : command;
			const stdout = await run(actual, plan.smokeEnvironment);
			if (index === 3) smoke = inspectSmokeJson(stdout);
		}
		const files: Record<string, string> = {};
		for (const name of ["ffmpeg", "ffprobe"])
			files[name] = digest(await io.readFile(join(plan.output, "bin", name)));
		const evidence = {
			manifestSha256: policy.manifestSha256,
			approvalReference: policy.approvalReference,
			verification,
			electron,
			ffmpegSignature,
			debianSignature,
			descriptor,
			upstreamMatch:
				"independently approved evidence bound by pinned manifest; no git verification performed",
			smoke,
			decode: "passed",
			signing: options.sign ? "ad-hoc" : "not requested",
			files,
			transcript,
			redistribution: "not authorized",
		};
		await io.writeFile(join(plan.output, "build-manifest.json"), `${JSON.stringify(evidence, null, 2)}\n`, {
			flag: "wx",
		});
		return { output: plan.output, evidence };
	};
}
export async function execute(input: Input, options: ExecutionOptions = {}) {
	return createFixtureExecutor(approvedPolicy, nativeDependencies)(input, options);
}
