import assert from "node:assert/strict";
import { test } from "node:test";
import type { Pool } from "../db/pool.ts";
import { hashPassword, SessionService, tokenHash, verifyPassword } from "./sessions.ts";

const pool = {} as Pool;
const config = { origin: "https://kinema.example", setupToken: "x".repeat(32) };

test("scrypt passwords are salted, verified, bounded, and malformed hashes fail closed", async () => {
	const password = "correct horse battery staple";
	const first = await hashPassword(password);
	const second = await hashPassword(password);
	assert.notEqual(first, second);
	assert.equal(await verifyPassword(password, first), true);
	assert.equal(await verifyPassword("incorrect", first), false);
	assert.equal(await verifyPassword(password, "scrypt$1073741824$8$1$abcd$efgh"), false);
	assert.equal(await verifyPassword("x".repeat(1025), first), false);
	await assert.rejects(hashPassword("short"), /at least 12/);
});
test("remote sessions require an exact HTTPS origin, with explicit loopback-only development exception", () => {
	assert.throws(() => new SessionService(pool, { ...config, origin: "http://kinema.example" }), /HTTPS/);
	assert.throws(
		() => new SessionService(pool, { ...config, origin: "https://kinema.example/path" }),
		/exact trusted origin/,
	);
	assert.throws(() => new SessionService(pool, { ...config, origin: "http://localhost:5555" }), /HTTPS/);
	const local = new SessionService(pool, {
		...config,
		origin: "http://localhost:5555",
		allowLoopbackHttp: true,
	});
	assert.equal(local.secure, false);
	const remote = new SessionService(pool, config);
	assert.equal(remote.cookieName, "__Host-kinema");
	assert.match(remote.clearCookie(), /Secure/);
	assert.match(remote.securityHeaders()["Content-Security-Policy"] ?? "", /frame-ancestors 'none'/);
});
test("CSRF requires both the trusted origin and the session-specific random token", () => {
	const service = new SessionService(pool, config);
	const session = { id: "s", userId: "u", csrfHash: tokenHash("csrf-secret"), expiresAt: new Date() };
	const request = (origin: string, token: string) =>
		new Request(config.origin, { method: "POST", headers: { origin, "x-csrf-token": token } });
	assert.doesNotThrow(() => service.assertCsrf(request(config.origin, "csrf-secret"), session));
	assert.throws(
		() => service.assertCsrf(request("https://evil.example", "csrf-secret"), session),
		/not trusted/,
	);
	assert.throws(() => service.assertCsrf(request(config.origin, "wrong"), session), /CSRF/);
	assert.throws(() => service.assertOrigin(new Request(config.origin, { method: "POST" })), /not trusted/);
});
test("a duplicate cookie cannot choose a different device identity", async () => {
	const service = new SessionService(pool, config);
	await assert.rejects(
		service.authenticate(
			new Request(config.origin, { headers: { cookie: "__Host-kinema=a; __Host-kinema=b" } }),
		),
		/Sign in/,
	);
});
