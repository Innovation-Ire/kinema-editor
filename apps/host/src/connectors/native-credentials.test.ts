import { expect, it } from "vitest";
import { NativeMacCredentialStore } from "./native-credentials.ts";
import { HostOAuth, OPENAI_SCOPES } from "./oauth.ts";
import { defaultCredentialStore, provisionSession } from "./sign-in.ts";

it("uses Security.framework generic passwords and passes secrets only through the stdin script", async () => {
	const scripts: string[] = [];
	const store = new NativeMacCredentialStore("/fixture/host", async (script) => {
		scripts.push(script);
		return JSON.stringify({
			value: script.includes('"action":"read"') ? Buffer.from("fixture-secret").toString("base64") : null,
		});
	});
	await store.write("oauth-openai", "fixture-secret");
	expect(await store.read("oauth-openai")).toBe("fixture-secret");
	await store.remove("oauth-openai");
	expect(scripts[0]).toContain("SecItemUpdate");
	expect(scripts[0]).toContain("kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly");
	expect(scripts[0]).not.toContain("fixture-secret");
	expect(scripts[2]).toContain("SecItemDelete");
	await expect(store.read("../escape")).rejects.toThrow("Invalid credential key");
});
it("selects a concrete macOS store without an injected native adapter", () => {
	expect(defaultCredentialStore("/fixture", "darwin")).toBeInstanceOf(NativeMacCredentialStore);
});
it("provisions bounded session JSON into protected storage without logging credentials", async () => {
	const values = new Map<string, string>();
	const oauth = new HostOAuth({
		async read(key) {
			return values.get(key) ?? null;
		},
		async write(key, value) {
			values.set(key, value);
		},
		async remove(key) {
			values.delete(key);
		},
	});
	const session = {
		clientId: "issued",
		accessToken: "fixture-access",
		refreshToken: "fixture-refresh",
		scope: OPENAI_SCOPES,
		expiresAt: Date.now() + 3600000,
		backgroundConsentAt: Date.now(),
	};
	async function* input() {
		yield JSON.stringify(session);
	}
	await provisionSession(oauth, "openai", input());
	expect(await oauth.accessToken("openai")).toBe("fixture-access");
	async function* oversized() {
		yield "x".repeat(128001);
	}
	await expect(provisionSession(oauth, "openai", oversized())).rejects.toThrow("exceeds limit");
});
