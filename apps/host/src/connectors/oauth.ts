import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { type CredentialStore, hostId } from "./credentials.ts";

export const OPENAI_AUTH = "https://auth.openai.com/api/accounts/authorize";
export const OPENAI_TOKEN = "https://auth.openai.com/api/accounts/oauth/token";
export const OPENAI_RESOURCE = "https://api.openai.com/v1";
export const OPENAI_SCOPES = "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct";
export const DRIVE_SCOPE = "https://www.googleapis.com/auth/drive.readonly";
export const DRIVE_DISCLOSURE =
	"Read-only access can view and download all Google Drive files. Kinema restricts reads to your linked folder. Prefer a dedicated viewer account. Imported originals remain available after disconnect.";
export type Provider = "openai" | "drive";
export interface Session {
	clientId: string;
	accessToken: string;
	refreshToken: string;
	idToken?: string;
	subject?: string;
	expiresAt: number;
	scope: string;
	backgroundConsentAt: number;
}
export interface GoogleClient {
	clientId: string;
	clientSecret: string;
}
interface Pending {
	provider: Provider;
	state: string;
	nonce: string;
	verifier: string;
	redirectUri: string;
	clientId: string;
	subject?: string;
	expiresAt: number;
	consentAt: number;
	generation: number;
}
export type VerifyIdentity = (token: string, clientId: string, nonce: string) => Promise<string>;
const jwks = createRemoteJWKSet(new URL("https://auth.openai.com/.well-known/jwks.json"));
const verifyIdentity: VerifyIdentity = async (token, clientId, nonce) => {
	const { payload } = await jwtVerify(token, jwks, { issuer: "https://auth.openai.com", audience: clientId });
	if (!payload.sub || payload.nonce !== nonce || typeof payload.exp !== "number")
		throw new Error("Invalid sign-in identity");
	return payload.sub;
};

export class HostOAuth {
	private pending = new Map<string, Pending>();
	private refreshes = new Map<Provider, Promise<Session>>();
	private generations = new Map<Provider, number>();
	private writes = new Map<Provider, Promise<void>>();
	private async serialized(provider: Provider, operation: () => Promise<void>) {
		const previous = this.writes.get(provider) ?? Promise.resolve();
		const pending = previous.catch(() => {}).then(operation);
		this.writes.set(provider, pending);
		try {
			await pending;
		} finally {
			if (this.writes.get(provider) === pending) this.writes.delete(provider);
		}
	}
	private save(provider: Provider, generation: number, session: Session) {
		return this.serialized(provider, async () => {
			if ((this.generations.get(provider) ?? 0) !== generation)
				throw new Error("Connection was disconnected");
			await this.store.write(this.key(provider), JSON.stringify(session));
		});
	}
	constructor(
		private readonly store: CredentialStore,
		private readonly google?: GoogleClient,
		private readonly fetcher: (input: string | URL, init?: RequestInit) => Promise<Response> = fetch,
		private readonly verify: VerifyIdentity = verifyIdentity,
	) {}
	private key(provider: Provider) {
		return `oauth-${provider}`;
	}
	private async session(provider: Provider): Promise<Session | null> {
		const value = await this.store.read(this.key(provider));
		return value ? (JSON.parse(value) as Session) : null;
	}
	async begin(provider: Provider, redirectUri: string, backgroundConsent: boolean) {
		if (!backgroundConsent) throw new Error("Explicit background processing consent is required");
		const redirect = new URL(redirectUri);
		if (
			redirect.protocol !== "http:" ||
			redirect.hostname !== "127.0.0.1" ||
			!redirect.port ||
			redirect.pathname !== "/auth/callback" ||
			redirect.search ||
			redirect.hash ||
			redirect.username ||
			redirect.password
		)
			throw new Error("Use a loopback callback");
		const previous = await this.session(provider);
		const clientId =
			previous?.clientId ?? (provider === "openai" ? "dynamic_agent_client" : this.google?.clientId);
		if (!clientId) throw new Error("Google OAuth client configuration is required");
		const state = randomBytes(32).toString("base64url");
		const nonce = randomBytes(32).toString("base64url");
		const verifier = randomBytes(32).toString("base64url");
		for (const [key, pending] of this.pending) if (pending.expiresAt < Date.now()) this.pending.delete(key);
		if (this.pending.size >= 8) throw new Error("Too many pending sign-ins");
		this.pending.set(state, {
			provider,
			state,
			nonce,
			verifier,
			redirectUri,
			clientId,
			subject: previous?.subject,
			expiresAt: Date.now() + 300_000,
			consentAt: Date.now(),
			generation: this.generations.get(provider) ?? 0,
		});
		const url = new URL(provider === "openai" ? OPENAI_AUTH : "https://accounts.google.com/o/oauth2/v2/auth");
		const params: Record<string, string> = {
			client_id: clientId,
			redirect_uri: redirectUri,
			response_type: "code",
			state,
			scope: provider === "openai" ? OPENAI_SCOPES : DRIVE_SCOPE,
		};
		if (provider === "openai") {
			Object.assign(params, {
				nonce,
				resource: OPENAI_RESOURCE,
				ext_agent_host_id: await hostId(this.store),
				code_challenge_method: "S256",
				code_challenge: createHash("sha256").update(verifier).digest("base64url"),
			});
			if (clientId === "dynamic_agent_client") params.agent_name_hint = "Kinema";
			else if (previous?.idToken) params.id_token_hint = previous.idToken;
		} else Object.assign(params, { access_type: "offline", prompt: "consent" });
		url.search = new URLSearchParams(params).toString();
		return url.toString();
	}
	async complete(callback: URL): Promise<void> {
		const state = callback.searchParams.get("state") ?? "";
		const pending = this.pending.get(state);
		if (!pending || pending.expiresAt < Date.now()) throw new Error("Invalid or expired OAuth state");
		this.pending.delete(state);
		if (
			`${callback.origin}${callback.pathname}` !== pending.redirectUri ||
			callback.searchParams.has("error")
		)
			throw new Error("Sign-in was not completed");
		const code = callback.searchParams.get("code");
		if (!code) throw new Error("Missing authorization code");
		const returnedClient = callback.searchParams.get("client_id");
		let clientId = pending.clientId;
		if (pending.provider === "openai") {
			if (clientId === "dynamic_agent_client") {
				if (!returnedClient || returnedClient === clientId)
					throw new Error("Registration did not issue a client ID");
				clientId = returnedClient;
			} else if (returnedClient && returnedClient !== clientId)
				throw new Error("Registration changed during sign-in");
		}
		const fields: Record<string, string> = {
			grant_type: "authorization_code",
			code,
			client_id: clientId,
			redirect_uri: pending.redirectUri,
		};
		if (pending.provider === "openai")
			Object.assign(fields, { code_verifier: pending.verifier, resource: OPENAI_RESOURCE });
		else fields.client_secret = this.google?.clientSecret ?? "";
		const generation = pending.generation;
		const raw = await this.exchange(pending.provider, fields);
		let subject: string | undefined;
		if (pending.provider === "openai") {
			if (typeof raw.id_token !== "string") throw new Error("Missing identity token");
			subject = await this.verify(raw.id_token, clientId, pending.nonce);
			if (pending.subject && pending.subject !== subject)
				throw new Error("Sign-in selected a different account");
		}
		const session = this.parseSession(pending.provider, raw, {
			clientId,
			subject,
			backgroundConsentAt: pending.consentAt,
		});
		if ((this.generations.get(pending.provider) ?? 0) !== generation)
			throw new Error("Connection was disconnected");
		await this.save(pending.provider, generation, session);
	}
	private async exchange(
		provider: Provider,
		fields: Record<string, string>,
	): Promise<Record<string, unknown>> {
		const response = await this.fetcher(
			provider === "openai" ? OPENAI_TOKEN : "https://oauth2.googleapis.com/token",
			{
				method: "POST",
				body: new URLSearchParams(fields),
				signal: AbortSignal.timeout(30_000),
				redirect: "error",
			},
		);
		if (!response.ok) throw new Error(`Sign-in needs attention (${response.status})`);
		return (await response.json()) as Record<string, unknown>;
	}
	private parseSession(
		provider: Provider,
		raw: Record<string, unknown>,
		previous: Partial<Session>,
	): Session {
		const scope = typeof raw.scope === "string" ? raw.scope : previous.scope;
		const required = provider === "openai" ? "chatgpt.tokens.use.direct" : DRIVE_SCOPE;
		if (
			!scope?.split(" ").includes(required) ||
			typeof raw.access_token !== "string" ||
			typeof raw.expires_in !== "number" ||
			raw.expires_in <= 0 ||
			typeof raw.token_type !== "string" ||
			raw.token_type.toLowerCase() !== "bearer"
		)
			throw new Error("Incomplete OAuth grant");
		const refreshToken = typeof raw.refresh_token === "string" ? raw.refresh_token : previous.refreshToken;
		if (!refreshToken || !previous.clientId || !previous.backgroundConsentAt)
			throw new Error("Offline background grant is missing");
		return {
			clientId: previous.clientId,
			subject: previous.subject,
			accessToken: raw.access_token,
			refreshToken,
			idToken: typeof raw.id_token === "string" ? raw.id_token : previous.idToken,
			expiresAt: Date.now() + raw.expires_in * 1000,
			scope,
			backgroundConsentAt: previous.backgroundConsentAt,
		};
	}
	async accessToken(provider: Provider): Promise<string> {
		const generation = this.generations.get(provider) ?? 0;
		const session = await this.session(provider);
		if (!session || (this.generations.get(provider) ?? 0) !== generation)
			throw new Error("Connect the owner's account on this host");
		if (session.expiresAt > Date.now() + 60_000) return session.accessToken;
		let refreshing = this.refreshes.get(provider);
		if (!refreshing) {
			refreshing = (async () => {
				const fields: Record<string, string> = {
					grant_type: "refresh_token",
					client_id: session.clientId,
					refresh_token: session.refreshToken,
				};
				if (provider === "openai") fields.resource = OPENAI_RESOURCE;
				else fields.client_secret = this.google?.clientSecret ?? "";
				const next = this.parseSession(provider, await this.exchange(provider, fields), session);
				if ((this.generations.get(provider) ?? 0) !== generation)
					throw new Error("Connection was disconnected");
				await this.save(provider, generation, next);
				return next;
			})();
			this.refreshes.set(provider, refreshing);
		}
		try {
			const refreshed = await refreshing;
			if ((this.generations.get(provider) ?? 0) !== generation)
				throw new Error("Connection was disconnected");
			return refreshed.accessToken;
		} finally {
			if (this.refreshes.get(provider) === refreshing) this.refreshes.delete(provider);
		}
	}
	/** Provision only through a trusted local channel; never expose this through project APIs. */
	async provisionOpenAI(session: Session) {
		if (
			!session.clientId ||
			session.clientId === "dynamic_agent_client" ||
			!session.scope.split(" ").includes("chatgpt.tokens.use.direct") ||
			!session.backgroundConsentAt ||
			!session.refreshToken ||
			!session.accessToken
		)
			throw new Error("Invalid provisioned grant");
		await hostId(this.store);
		await this.store.write(this.key("openai"), JSON.stringify(session));
	}
	/** Trusted headless provisioning only; never accept credentials from project HTTP requests. */
	async provisionDrive(session: Session) {
		if (
			!this.google ||
			session.clientId !== this.google.clientId ||
			!session.scope.split(" ").includes(DRIVE_SCOPE) ||
			!session.backgroundConsentAt ||
			!session.refreshToken ||
			!session.accessToken ||
			!Number.isFinite(session.expiresAt)
		)
			throw new Error("Invalid provisioned Drive grant");
		await this.save("drive", this.generations.get("drive") ?? 0, session);
	}

	async disconnect(provider: Provider): Promise<{ revoked: boolean }> {
		this.generations.set(provider, (this.generations.get(provider) ?? 0) + 1);
		for (const [state, pending] of this.pending)
			if (pending.provider === provider) this.pending.delete(state);
		const disconnected: { session: Session | null } = { session: null };
		await this.serialized(provider, async () => {
			disconnected.session = await this.session(provider);
			await this.store.remove(this.key(provider));
		});
		const session = disconnected.session;
		if (!session) return { revoked: true };
		try {
			let endpoint = "https://oauth2.googleapis.com/revoke";
			if (provider === "openai") {
				const discovery = await this.fetcher("https://auth.openai.com/.well-known/openid-configuration", {
					signal: AbortSignal.timeout(10_000),
					redirect: "error",
				});
				if (!discovery.ok) return { revoked: false };
				const metadata = (await discovery.json()) as { revocation_endpoint?: string };
				const url = new URL(metadata.revocation_endpoint ?? "");
				if (url.origin !== "https://auth.openai.com") return { revoked: false };
				endpoint = url.toString();
			}
			const fields: Record<string, string> = { token: session.refreshToken };
			if (provider === "openai")
				Object.assign(fields, { token_type_hint: "refresh_token", client_id: session.clientId });
			for (let attempt = 0; attempt < 3; attempt++) {
				try {
					const response = await this.fetcher(endpoint, {
						method: "POST",
						body: new URLSearchParams(fields),
						signal: AbortSignal.timeout(10_000),
						redirect: "error",
					});
					if (response.ok) return { revoked: true };
					if (response.status < 500) return { revoked: false };
				} catch {
					/* Retry only while the token remains in this call. */
				}
				if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 250 * 2 ** attempt));
			}
		} catch {
			/* Local disconnect remains effective when remote revocation fails. */
		}
		return { revoked: false };
	}
}

/** The Mac shell opens the system browser; headless Linux provisions a local sign-in instead. */
export async function signInWithSystemBrowser(
	oauth: HostOAuth,
	provider: Provider,
	openBrowser: (url: string) => Promise<void>,
	consent: boolean,
	signal: AbortSignal,
	loopbackPort = 0,
): Promise<void> {
	if (!Number.isInteger(loopbackPort) || loopbackPort < 0 || loopbackPort > 65535)
		throw new Error("Invalid loopback port");
	const server = createServer();
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(loopbackPort, "127.0.0.1", resolve);
	});
	const address = server.address();
	if (!address || typeof address === "string") {
		server.close();
		throw new Error("Loopback listener unavailable");
	}
	const redirect = `http://127.0.0.1:${address.port}/auth/callback`;
	const timeout = AbortSignal.any([signal, AbortSignal.timeout(300_000)]);
	try {
		const url = await oauth.begin(provider, redirect, consent);
		await new Promise<void>((resolve, reject) => {
			const abort = () => reject(new Error("Sign-in cancelled or expired"));
			timeout.addEventListener("abort", abort, { once: true });
			server.on("request", (request, response) => {
				if (request.method !== "GET" || !request.url?.startsWith("/auth/callback?")) {
					response.writeHead(404).end();
					return;
				}
				void oauth.complete(new URL(request.url, redirect)).then(
					() => {
						response
							.writeHead(200, { "content-type": "text/plain", "cache-control": "no-store" })
							.end("Connected. You can close this window.");
						timeout.removeEventListener("abort", abort);
						resolve();
					},
					() => {
						response.writeHead(400, { "content-type": "text/plain" }).end("Sign-in was not completed.");
					},
				);
			});
			if (timeout.aborted) abort();
			else void openBrowser(url).catch(reject);
		});
	} finally {
		server.closeAllConnections();
		server.close();
	}
}
