import { describe, expect, it } from "vitest";
import { assertTrustedSender, isTrustedSender, UntrustedSenderError } from "../src/main/ipc-security.ts";

function fixture(url = "https://kinema.example.com/t/acme") {
	const session = {};
	const mainFrame = { url };
	const webContents = { isDestroyed: () => false, mainFrame, session };
	const window = { isDestroyed: () => false, webContents };
	return { session, mainFrame, webContents, window };
}

describe("IPC sender check", () => {
	it("accepts the main window's main frame on a Kinema origin", () => {
		const f = fixture();
		expect(isTrustedSender({ sender: f.webContents, senderFrame: f.mainFrame }, f.window, f.session)).toBe(
			true,
		);
		const api = fixture("https://kinema-api.example.com/docs");
		expect(
			isTrustedSender({ sender: api.webContents, senderFrame: api.mainFrame }, api.window, api.session),
		).toBe(true);
	});

	it("rejects subframes, other windows, other sessions and other origins", () => {
		const f = fixture();
		const iframe = { url: "https://kinema.example.com/embed" };
		expect(isTrustedSender({ sender: f.webContents, senderFrame: iframe }, f.window, f.session)).toBe(false);
		expect(isTrustedSender({ sender: f.webContents, senderFrame: null }, f.window, f.session)).toBe(false);
		const other = fixture();
		expect(
			isTrustedSender({ sender: other.webContents, senderFrame: other.mainFrame }, f.window, f.session),
		).toBe(false);
		expect(isTrustedSender({ sender: f.webContents, senderFrame: f.mainFrame }, f.window, {})).toBe(false);
		expect(isTrustedSender({ sender: f.webContents, senderFrame: f.mainFrame }, null, f.session)).toBe(false);
		for (const url of [
			"https://example.cloudflareaccess.com/cdn-cgi/access/login",
			"https://evil.example/",
			"http://kinema.example.com/",
			"https://kinema.example.com.evil.example/",
			"https://user:pw@kinema.example.com/",
			"kinema-local://api/whoami",
		]) {
			const bad = fixture(url);
			expect(
				isTrustedSender({ sender: bad.webContents, senderFrame: bad.mainFrame }, bad.window, bad.session),
				url,
			).toBe(false);
		}
	});

	it("rejects destroyed windows and throws from assert", () => {
		const f = fixture();
		const dead = { ...f.window, isDestroyed: () => true };
		expect(isTrustedSender({ sender: f.webContents, senderFrame: f.mainFrame }, dead, f.session)).toBe(false);
		expect(() =>
			assertTrustedSender({ sender: f.webContents, senderFrame: f.mainFrame }, dead, f.session),
		).toThrow(UntrustedSenderError);
	});
});
