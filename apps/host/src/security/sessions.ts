import { createHash, createHmac, randomBytes, randomUUID, scrypt, timingSafeEqual } from "node:crypto";
import { type Pool, type Row, requiredRow, transaction } from "../db/pool.ts";
import { HostError } from "../db/repository.ts";

const SCRYPT_N = 32768;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const MAX_PASSWORD_BYTES = 1024;
export function tokenHash(token: string): string {
	return createHash("sha256").update(token).digest("hex");
}
function equal(a: string, b: string): boolean {
	const left = Buffer.from(a);
	const right = Buffer.from(b);
	return left.length === right.length && timingSafeEqual(left, right);
}
function derive(password: string, salt: Buffer): Promise<Buffer> {
	return new Promise((resolve, reject) =>
		scrypt(
			password,
			salt,
			64,
			{ N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P, maxmem: 64 * 1024 * 1024 },
			(error, key) => (error ? reject(error) : resolve(key)),
		),
	);
}
export async function hashPassword(password: string): Promise<string> {
	if (password.length < 12 || Buffer.byteLength(password) > MAX_PASSWORD_BYTES)
		throw new HostError(
			"invalid_password",
			"Use a password of at least 12 characters and at most 1024 bytes",
			400,
		);
	const salt = randomBytes(16);
	const key = await derive(password, salt);
	return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString("hex")}$${key.toString("hex")}`;
}
export async function verifyPassword(password: string, encoded: string): Promise<boolean> {
	if (Buffer.byteLength(password) > MAX_PASSWORD_BYTES) return false;
	const [algorithm, n, r, p, salt, key, ...extra] = encoded.split("$");
	if (
		!salt ||
		!key ||
		extra.length ||
		algorithm !== "scrypt" ||
		n !== String(SCRYPT_N) ||
		r !== String(SCRYPT_R) ||
		p !== String(SCRYPT_P) ||
		!/^[a-f0-9]{32}$/.test(salt ?? "") ||
		!/^[a-f0-9]{128}$/.test(key ?? "")
	)
		return false;
	return equal((await derive(password, Buffer.from(salt, "hex"))).toString("hex"), key);
}

export type AuthenticatedSession = { id: string; userId: string; csrfHash: string; expiresAt: Date };
export type SessionGrant = {
	session: AuthenticatedSession;
	token: string;
	csrfToken: string;
	cookie: string;
};
export type SecurityConfig = {
	origin: string;
	setupToken: string;
	allowLoopbackHttp?: boolean;
	sessionDays?: number;
	csrfSecret?: string;
};

export class SessionService {
	readonly origin: string;
	readonly secure: boolean;
	readonly cookieName: string;
	readonly pool: Pool;
	private readonly config: SecurityConfig;
	constructor(pool: Pool, config: SecurityConfig) {
		this.pool = pool;
		this.config = config;
		const url = new URL(config.origin);
		if (url.origin !== config.origin || url.username || url.password)
			throw new Error("Configure one exact trusted origin without a path");
		const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
		if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback && config.allowLoopbackHttp))
			throw new Error("Remote host access requires HTTPS");
		if (config.setupToken.length < 32)
			throw new Error("The host setup token must contain at least 32 characters");
		if (config.csrfSecret !== undefined && config.csrfSecret.length < 32)
			throw new Error("CSRF secret must contain at least 32 characters");
		if (
			config.sessionDays !== undefined &&
			(!Number.isFinite(config.sessionDays) || config.sessionDays <= 0 || config.sessionDays > 90)
		)
			throw new Error("Invalid session lifetime");
		this.origin = url.origin;
		this.secure = url.protocol === "https:";
		this.cookieName = this.secure ? "__Host-kinema" : "kinema-local";
	}

	assertOrigin(request: Request): void {
		const origin = request.headers.get("origin");
		if (origin !== this.origin) throw new HostError("origin_denied", "Request origin is not trusted", 403);
		const site = request.headers.get("sec-fetch-site");
		if (site && site !== "same-origin" && site !== "none")
			throw new HostError("origin_denied", "Cross-site requests are not allowed", 403);
	}

	assertCsrf(request: Request, session: AuthenticatedSession): void {
		this.assertOrigin(request);
		const token = request.headers.get("x-csrf-token");
		if (!token || !equal(tokenHash(token), session.csrfHash))
			throw new HostError("csrf_denied", "CSRF token is missing or invalid", 403);
	}

	securityHeaders(): Record<string, string> {
		return {
			"Content-Security-Policy":
				"default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
			"X-Content-Type-Options": "nosniff",
			"Referrer-Policy": "no-referrer",
			"Cross-Origin-Resource-Policy": "same-origin",
			"Cache-Control": "no-store",
			...(this.secure ? { "Strict-Transport-Security": "max-age=31536000" } : {}),
		};
	}

	/** key must use the socket peer, or a configured trusted proxy's verified peer; never arbitrary X-Forwarded-For. */
	async rateLimit(key: string, limit: number, windowSeconds: number): Promise<void> {
		if (!Number.isInteger(limit) || limit < 1 || !Number.isInteger(windowSeconds) || windowSeconds < 1)
			throw new Error("Invalid rate limit");
		const row = requiredRow(
			await this.pool.query(
				`INSERT INTO host_rate_limits(bucket,hits,reset_at) VALUES($1,1,clock_timestamp()+($2*interval '1 second'))
   ON CONFLICT(bucket) DO UPDATE SET hits=CASE WHEN host_rate_limits.reset_at<=clock_timestamp() THEN 1 ELSE host_rate_limits.hits+1 END,
   reset_at=CASE WHEN host_rate_limits.reset_at<=clock_timestamp() THEN clock_timestamp()+($2*interval '1 second') ELSE host_rate_limits.reset_at END RETURNING hits`,
				[tokenHash(key), windowSeconds],
			),
		);
		if (Number(row.hits) > limit)
			throw new HostError("rate_limited", "Too many requests; try again later", 429);
	}

	/** Stable across reloads and tabs; keep csrfSecret (or setupToken fallback) durable on the host. */
	csrf(session: Pick<AuthenticatedSession, "id" | "userId">): string {
		return createHmac("sha256", this.config.csrfSecret ?? this.config.setupToken)
			.update(`kinema-csrf-v1\0${session.id}\0${session.userId}`)
			.digest("base64url");
	}

	async bootstrap(
		input: { setupToken: string; email: string; name: string; password: string },
		peer: string,
	): Promise<string> {
		await this.rateLimit(`bootstrap:${peer}`, 5, 900);
		if (!equal(tokenHash(input.setupToken), tokenHash(this.config.setupToken)))
			throw new HostError("setup_denied", "Setup token is invalid", 403);
		const email = input.email.trim().toLowerCase();
		if (
			!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
			email.length > 254 ||
			!input.name.trim() ||
			input.name.length > 200
		)
			throw new HostError("invalid_owner", "Invalid owner details", 400);
		const passwordHash = await hashPassword(input.password);
		return transaction(this.pool, async (db) => {
			await db.query("SELECT pg_advisory_xact_lock(1381191253)");
			if ((await db.query("SELECT user_id FROM host_owner")).rows.length)
				throw new HostError("setup_closed", "Owner is already configured");
			const id = randomUUID();
			const now = Date.now();
			await db.query(
				"INSERT INTO users(id,email,name,role,created_at,updated_at,email_verified) VALUES($1,$2,$3,'admin',$4,$4,false)",
				[id, email, input.name.trim(), now],
			);
			await db.query("INSERT INTO host_owner(user_id,password_hash) VALUES($1,$2)", [id, passwordHash]);
			const teamId = randomUUID();
			const projectId = randomUUID();
			await db.query("INSERT INTO teams(id,name,slug,created_at) VALUES($1,'My workspace','personal',$2)", [
				teamId,
				now,
			]);
			await db.query(
				"INSERT INTO projects(id,team_id,name,created_at,updated_at) VALUES($1,$2,'My project',$3,$3)",
				[projectId, teamId, now],
			);
			await db.query(
				"INSERT INTO host_project_members(project_id,user_id,role,can_download) VALUES($1,$2,'owner',true)",
				[projectId, id],
			);
			await db.query(
				"INSERT INTO users(id,email,name,role,created_at,updated_at,removed_at,email_verified) VALUES('kinema-agent','kinema-agent@invalid.local','Kinema Agent','viewer',$1,$1,$1,false) ON CONFLICT(id) DO NOTHING",
				[now],
			);
			return id;
		});
	}

	async login(email: string, password: string, deviceName: string, peer: string): Promise<SessionGrant> {
		await this.rateLimit(`login:peer:${peer}`, 20, 900);
		const normalized = email.trim().toLowerCase();
		await this.rateLimit(`login:account:${normalized}`, 10, 900);
		if (!deviceName.trim() || deviceName.length > 200)
			throw new HostError("invalid_device", "Device name is required", 400);
		const owner = (
			await this.pool.query(
				"SELECT o.user_id,o.password_hash FROM host_owner o JOIN users u ON u.id=o.user_id WHERE lower(u.email)=$1 AND u.removed_at IS NULL",
				[normalized],
			)
		).rows[0];
		const dummy = `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${"0".repeat(32)}$${"0".repeat(128)}`;
		const verified = await verifyPassword(password, String(owner?.password_hash ?? dummy));
		if (!owner || !verified)
			throw new HostError("invalid_credentials", "Email or password is incorrect", 401);
		return this.issueDevice(owner, deviceName, this.config.sessionDays ?? 30);
	}

	async localControl() {
		const owner = (await this.pool.query("SELECT user_id FROM host_owner")).rows[0];
		if (!owner) throw new Error("Complete owner setup before starting local control");
		return this.issueDevice(owner, "Local agent API", 1);
	}

	private async issueDevice(owner: Row, deviceName: string, days: number): Promise<SessionGrant> {
		const token = randomBytes(32).toString("base64url");
		const id = randomUUID();
		const csrfToken = this.csrf({ id, userId: String(owner.user_id) });
		const expiresAt = new Date(Date.now() + days * 86400000);
		await transaction(this.pool, async (db) => {
			const active = (
				await db.query("SELECT id FROM users WHERE id=$1 AND removed_at IS NULL FOR SHARE", [owner.user_id])
			).rows[0];
			if (!active) throw new HostError("invalid_credentials", "Email or password is incorrect", 401);
			await db.query(
				"INSERT INTO host_device_sessions(id,user_id,token_hash,csrf_hash,device_name,expires_at) VALUES($1,$2,$3,$4,$5,$6)",
				[id, owner.user_id, tokenHash(token), tokenHash(csrfToken), deviceName.trim(), expiresAt],
			);
		});
		const session = { id, userId: String(owner.user_id), csrfHash: tokenHash(csrfToken), expiresAt };
		return {
			session,
			token,
			csrfToken,
			cookie: `${this.cookieName}=${token}; Path=/; HttpOnly; SameSite=Strict; Expires=${expiresAt.toUTCString()}${this.secure ? "; Secure" : ""}`,
		};
	}

	async authenticate(request: Request): Promise<AuthenticatedSession> {
		const matches = (request.headers.get("cookie") ?? "")
			.split(";")
			.map((part) => part.trim())
			.filter((part) => part.startsWith(`${this.cookieName}=`));
		const cookie = matches[0];
		if (matches.length !== 1 || !cookie) throw new HostError("unauthenticated", "Sign in to this host", 401);
		const token = cookie.slice(this.cookieName.length + 1);
		if (!/^[A-Za-z0-9_-]{43}$/.test(token))
			throw new HostError("unauthenticated", "Sign in to this host", 401);
		return this.authenticateToken(token);
	}

	/** Recheck before every live-event poll/send; an open socket is not ongoing authorization. */
	async authenticateToken(token: string): Promise<AuthenticatedSession> {
		const row = (
			await this.pool.query(
				`SELECT s.id,s.user_id,s.csrf_hash,s.expires_at FROM host_device_sessions s JOIN users u ON u.id=s.user_id
   WHERE s.token_hash=$1 AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp() AND u.removed_at IS NULL`,
				[tokenHash(token)],
			)
		).rows[0];
		if (!row) throw new HostError("unauthenticated", "Session expired or revoked", 401);
		return {
			id: String(row.id),
			userId: String(row.user_id),
			csrfHash: String(row.csrf_hash),
			expiresAt: new Date(String(row.expires_at)),
		};
	}

	async list(userId: string): Promise<Row[]> {
		return (
			await this.pool.query(
				"SELECT id,device_name,created_at,expires_at,revoked_at FROM host_device_sessions WHERE user_id=$1 ORDER BY created_at,id",
				[userId],
			)
		).rows;
	}
	async revoke(userId: string, sessionId: string): Promise<void> {
		const result = await this.pool.query(
			"UPDATE host_device_sessions SET revoked_at=COALESCE(revoked_at,clock_timestamp()) WHERE id=$1 AND user_id=$2",
			[sessionId, userId],
		);
		if (result.rowCount !== 1) throw new HostError("not_found", "Device session not found", 404);
	}
	clearCookie(): string {
		return `${this.cookieName}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${this.secure ? "; Secure" : ""}`;
	}
}
