import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import type { CredentialStore } from "./credentials.ts";

export type NativeRunner = (script: string) => Promise<string>;
/** JXA's Security.framework bridge keeps credentials off argv and out of shell interpolation. */
export const runKeychainScript: NativeRunner = (script) =>
	new Promise((resolveResult, reject) => {
		const child = spawn("/usr/bin/osascript", ["-l", "JavaScript"], { stdio: ["pipe", "pipe", "pipe"] });
		let output = "";
		const timeout = setTimeout(() => {
			child.kill();
			reject(new Error("System Keychain timed out"));
		}, 30_000);
		child.stdout.on("data", (chunk: Buffer) => {
			output += chunk.toString();
			if (output.length > 256_000) {
				child.kill();
				reject(new Error("Invalid Keychain response"));
			}
		});
		child.stderr.resume();
		child.once("error", () => {
			clearTimeout(timeout);
			reject(new Error("System Keychain helper unavailable"));
		});
		child.once("close", (code) => {
			clearTimeout(timeout);
			if (code === 0) resolveResult(output.trim());
			else reject(new Error("System Keychain operation failed or access was denied"));
		});
		child.stdin.on("error", () => {});
		child.stdin.end(script);
	});
export class NativeMacCredentialStore implements CredentialStore {
	private readonly service: string;
	constructor(
		directory: string,
		private readonly run: NativeRunner = runKeychainScript,
	) {
		this.service = `Kinema.Host.${createHash("sha256").update(resolve(directory)).digest("hex").slice(0, 32)}`;
	}
	private async operation(action: "read" | "write" | "remove", key: string, value?: string) {
		if (!/^[a-zA-Z0-9_-]{1,128}$/.test(key)) throw new Error("Invalid credential key");
		if (value && Buffer.byteLength(value) > 128_000) throw new Error("Credential exceeds storage limit");
		const input = JSON.stringify({
			action,
			key,
			service: this.service,
			value: value === undefined ? undefined : Buffer.from(value).toString("base64"),
		});
		const output = await this.run(`ObjC.import('Foundation'); ObjC.import('Security');
const input = ${input};
function key(value) { return ObjC.unwrap(ObjC.castRefToObject(value)); }
const query = {};
query[key($.kSecClass)] = key($.kSecClassGenericPassword);
query[key($.kSecAttrService)] = input.service;
query[key($.kSecAttrAccount)] = input.key;
let status;
let result = null;
if (input.action === 'read') {
 query[key($.kSecReturnData)] = true;
 query[key($.kSecMatchLimit)] = key($.kSecMatchLimitOne);
 const found = Ref(); status = $.SecItemCopyMatching($(query), found);
 if (status === 0) result = ObjC.unwrap(ObjC.castRefToObject(found[0]).base64EncodedStringWithOptions(0));
} else if (input.action === 'remove') {
 status = $.SecItemDelete($(query));
} else {
 const attributes = {};
 attributes[key($.kSecValueData)] = $.NSData.alloc.initWithBase64EncodedStringOptions(input.value, 0);
 status = $.SecItemUpdate($(query), $(attributes));
 if (status === -25300) {
  query[key($.kSecValueData)] = attributes[key($.kSecValueData)];
  query[key($.kSecAttrAccessible)] = key($.kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly);
  status = $.SecItemAdd($(query), null);
 }
}
if (status !== 0 && !(status === -25300 && input.action !== 'write')) throw new Error('Keychain denied');
JSON.stringify({value:result});`);
		const parsed = JSON.parse(output) as { value: unknown };
		if (parsed.value !== null && typeof parsed.value !== "string")
			throw new Error("Invalid Keychain response");
		return parsed.value === null ? null : Buffer.from(parsed.value as string, "base64").toString();
	}
	read(key: string) {
		return this.operation("read", key);
	}
	async write(key: string, value: string) {
		await this.operation("write", key, value);
	}
	async remove(key: string) {
		await this.operation("remove", key);
	}
}
