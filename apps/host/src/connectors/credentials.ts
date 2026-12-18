import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { type FileHandle, lstat, mkdir, open, rename, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";

/** Host-only storage: never implement this with the project database or client storage. */
export interface CredentialStore {
	read(key: string): Promise<string | null>;
	write(key: string, value: string): Promise<void>;
	remove(key: string): Promise<void>;
}

function safeKey(key: string) {
	if (!/^[a-zA-Z0-9_-]{1,128}$/.test(key)) throw new Error("Invalid credential key");
	return key;
}

export class LinuxCredentialStore implements CredentialStore {
	private readonly directory: string;
	constructor(directory: string) {
		this.directory = resolve(directory);
	}
	private async prepare() {
		await mkdir(this.directory, { recursive: true, mode: 0o700 });
		const stat = await lstat(this.directory);
		if (
			!stat.isDirectory() ||
			stat.isSymbolicLink() ||
			stat.mode & 0o077 ||
			stat.uid !== process.getuid?.()
		) {
			throw new Error("Credential directory must be owned by the host user with mode 0700");
		}
	}
	private async syncDirectory() {
		const directory = await open(
			this.directory,
			constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
		);
		try {
			await directory.sync();
		} finally {
			await directory.close();
		}
	}
	async read(key: string) {
		await this.prepare();
		let file: FileHandle;
		try {
			file = await open(join(this.directory, safeKey(key)), constants.O_RDONLY | constants.O_NOFOLLOW);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
			throw error;
		}
		try {
			const stat = await file.stat();
			if (!stat.isFile() || stat.mode & 0o077 || stat.uid !== process.getuid?.())
				throw new Error("Unsafe credential file");
			return await file.readFile("utf8");
		} finally {
			await file.close();
		}
	}
	async write(key: string, value: string) {
		await this.prepare();
		const target = join(this.directory, safeKey(key));
		const temporary = `${target}.${randomUUID()}`;
		const file = await open(temporary, "wx", 0o600);
		try {
			await file.writeFile(value);
			await file.sync();
		} finally {
			await file.close();
		}
		try {
			await rename(temporary, target);
			await this.syncDirectory();
		} finally {
			await unlink(temporary).catch(() => {});
		}
	}
	async remove(key: string) {
		await this.prepare();
		await unlink(join(this.directory, safeKey(key))).catch((error: NodeJS.ErrnoException) => {
			if (error.code !== "ENOENT") throw error;
		});
		await this.syncDirectory();
	}
}

/** Implement with SecItemCopyMatching/SecItemAdd in the trusted Mac shell, not argv. */
export interface SystemKeychain {
	get(service: string, account: string): Promise<string | null>;
	set(service: string, account: string, secret: string): Promise<void>;
	delete(service: string, account: string): Promise<void>;
}
export class MacCredentialStore implements CredentialStore {
	constructor(private readonly keychain: SystemKeychain) {}
	read(key: string) {
		return this.keychain.get("Kinema.Host", safeKey(key));
	}
	write(key: string, value: string) {
		return this.keychain.set("Kinema.Host", safeKey(key), value);
	}
	remove(key: string) {
		return this.keychain.delete("Kinema.Host", safeKey(key));
	}
}

const hostIds = new WeakMap<CredentialStore, Promise<string>>();
export function hostId(store: CredentialStore): Promise<string> {
	let pending = hostIds.get(store);
	if (!pending) {
		pending = (async () => {
			const existing = await store.read("host-id");
			if (existing) return existing;
			const id = `urn:uuid:${randomUUID()}`;
			await store.write("host-id", id);
			return id;
		})();
		hostIds.set(store, pending);
		pending.catch(() => hostIds.delete(store));
	}
	return pending;
}
