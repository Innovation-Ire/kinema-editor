import { spawn } from "node:child_process";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { type CredentialStore, LinuxCredentialStore } from "./credentials.ts";
import { NativeMacCredentialStore } from "./native-credentials.ts";
import { type GoogleClient, HostOAuth, type Provider, signInWithSystemBrowser } from "./oauth.ts";
import { HEADLESS_DISCLOSURE } from "./service.ts";

export function defaultCredentialStore(dataDir: string, platform = process.platform): CredentialStore {
	if (platform === "darwin") return new NativeMacCredentialStore(join(dataDir, "credentials"));
	if (platform === "linux") return new LinuxCredentialStore(join(dataDir, "credentials"));
	throw new Error("This host supports protected credentials on Linux and macOS only");
}
export async function openSystemBrowser(url: string) {
	const parsed = new URL(url);
	if (
		parsed.protocol !== "https:" ||
		!["auth.openai.com", "accounts.google.com"].includes(parsed.hostname) ||
		parsed.username ||
		parsed.password
	)
		throw new Error("Invalid sign-in destination");
	await new Promise<void>((resolve, reject) => {
		const child = spawn(process.platform === "darwin" ? "/usr/bin/open" : "xdg-open", [url], {
			stdio: "ignore",
		});
		child.once("error", () => reject(new Error("System browser unavailable; use protected provisioning")));
		child.once("exit", (code) => (code === 0 ? resolve() : reject(new Error("System browser did not open"))));
	});
}
const sessionSchema = z
	.object({
		clientId: z.string().min(1),
		accessToken: z.string().min(1),
		refreshToken: z.string().min(1),
		idToken: z.string().optional(),
		subject: z.string().optional(),
		expiresAt: z.number().finite(),
		scope: z.string().min(1),
		backgroundConsentAt: z.number().positive(),
	})
	.strict();
/** Invoke locally over an authenticated administrator channel, not through project HTTP. */
export async function provisionSession(
	oauth: HostOAuth,
	provider: Provider,
	input: AsyncIterable<Uint8Array | string>,
) {
	let bytes = 0;
	const chunks: Buffer[] = [];
	for await (const chunk of input) {
		const data = Buffer.from(chunk);
		bytes += data.length;
		if (bytes > 128_000) throw new Error("Provisioning input exceeds limit");
		chunks.push(data);
	}
	const session = sessionSchema.parse(JSON.parse(Buffer.concat(chunks).toString("utf8")));
	if (provider === "openai") await oauth.provisionOpenAI(session);
	else await oauth.provisionDrive(session);
}
export async function runSignInCommand(
	args: string[],
	input: AsyncIterable<Uint8Array | string> = process.stdin,
) {
	const [command, provider, dataDir, reference, consent] = args;
	if (
		command === "configure-google" &&
		provider === "drive" &&
		dataDir &&
		reference === "host" &&
		consent === "--consent" &&
		args.length === 5
	) {
		let raw = "";
		for await (const chunk of input) {
			raw += Buffer.from(chunk).toString();
			if (Buffer.byteLength(raw) > 16_000) throw new Error("Client configuration exceeds limit");
		}
		const field = z.string().min(1).max(2048);
		const client = z
			.union([
				z.object({ clientId: field, clientSecret: field }).strict(),
				z
					.object({ installed: z.object({ client_id: field, client_secret: field }) })
					.transform(({ installed }) => ({
						clientId: installed.client_id,
						clientSecret: installed.client_secret,
					})),
			])
			.parse(JSON.parse(raw));
		await defaultCredentialStore(dataDir).write("google-client", JSON.stringify(client));
		return "Registered Google client saved in protected host storage. Restart the host to load it.";
	}
	if (
		!["sign-in", "provision"].includes(command ?? "") ||
		!["openai", "drive"].includes(provider ?? "") ||
		!dataDir ||
		consent !== "--consent" ||
		args.length !== 5
	)
		throw new Error(
			"Usage: sign-in.ts <sign-in|provision> <openai|drive> <data-directory> <host|drive-credential-reference> --consent. Provisioning reads session JSON from stdin only.",
		);
	const store = defaultCredentialStore(dataDir);
	if (
		!reference ||
		(provider === "openai" ? reference !== "host" : !/^drive-[a-zA-Z0-9-]{1,70}$/.test(reference))
	)
		throw new Error("Use the host credential reference or the linked Drive connection's credential_ref");
	const scoped =
		provider === "openai"
			? store
			: {
					read: (key: string) => store.read(`${reference}-${key}`),
					write: (key: string, value: string) => store.write(`${reference}-${key}`, value),
					remove: (key: string) => store.remove(`${reference}-${key}`),
				};
	let google: GoogleClient | undefined;
	if (provider === "drive") {
		const raw = await store.read("google-client");
		if (!raw) throw new Error("Provision the registered Google client in protected host storage first");
		google = z
			.object({ clientId: z.string().min(1), clientSecret: z.string().min(1) })
			.strict()
			.parse(JSON.parse(raw));
	}
	const oauth = new HostOAuth(scoped, google);
	if (command === "provision") await provisionSession(oauth, provider as Provider, input);
	else
		await signInWithSystemBrowser(
			oauth,
			provider as Provider,
			openSystemBrowser,
			true,
			new AbortController().signal,
		);
	return `Credentials saved locally. Use the owner's Verify model access or Resume Drive control. ${HEADLESS_DISCLOSURE}`;
}
if (
	process.argv[1] &&
	["sign-in.ts", "sign-in.js", "sign-in.mjs"].includes(basename(process.argv[1])) &&
	import.meta.url === pathToFileURL(process.argv[1]).href
) {
	runSignInCommand(process.argv.slice(2)).then(
		(message) => process.stdout.write(`${message}\n`),
		() => {
			process.stderr.write(
				"Sign-in/provisioning failed. Check consent, protected client configuration and session format; credentials were not printed.\n",
			);
			process.exitCode = 1;
		},
	);
}
