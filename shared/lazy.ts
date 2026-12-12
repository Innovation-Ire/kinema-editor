// Schemas built on first use, not at module load.
//
// Every module-scope zod schema in shared/ used to be constructed when the
// Worker isolate started, a large share of a cold start, although a request
// touches only its own operation's query and body schemas, and response
// schemas are read only by the docs, OpenAPI and MCP.
// `lazySchema(() => z.object(...))` returns a stand-in with the schema's exact
// type that becomes the schema on first access (any property: `.parse`,
// `.shape`, `._zod`, `instanceof`).
//
// The stand-in is the schema itself, not a wrapper: zod keys its metadata
// registry and its JSON Schema conversion by object identity, and schemas
// keep references to themselves in closures. So on first access the built
// schema's constructor initializes the stand-in with the built schema's
// definition (what `clone` does), its parent and metadata (`.meta({ id })`,
// `.describe()`) move over, and the built object is dropped. From then on the
// stand-in is an ordinary zod schema behind a forwarding Proxy.
import { globalRegistry } from "zod";

type Internals = {
	def: unknown;
	parent?: object;
	deferred?: (() => void)[];
	constr: { init(inst: object, def: unknown): void };
};

export function lazySchema<T extends object>(build: () => T): T {
	const target = {} as T;
	let state: "lazy" | "building" | "ready" = "lazy";
	const ensure = () => {
		if (state !== "lazy") return;
		state = "building";
		const built = build() as T & { _zod: Internals };
		const internals = built._zod;
		Object.setPrototypeOf(target, Object.getPrototypeOf(built));
		internals.constr.init(proxy, internals.def);
		const own = (proxy as unknown as { _zod: Internals })._zod;
		// What the zod constructor does after init.
		if (own.deferred) {
			for (const fn of own.deferred) fn();
			own.deferred = undefined;
		}
		if (internals.parent) own.parent = internals.parent;
		const meta = globalRegistry.get(built as never);
		if (meta) {
			globalRegistry.remove(built as never);
			globalRegistry.add(proxy as never, meta as never);
		}
		state = "ready";
	};
	const proxy: T = new Proxy(target, {
		get(t, key, receiver) {
			ensure();
			return Reflect.get(t, key, receiver);
		},
		set(t, key, value, receiver) {
			ensure();
			return Reflect.set(t, key, value, receiver);
		},
		has(t, key) {
			ensure();
			return Reflect.has(t, key);
		},
		deleteProperty(t, key) {
			ensure();
			return Reflect.deleteProperty(t, key);
		},
		defineProperty(t, key, descriptor) {
			ensure();
			return Reflect.defineProperty(t, key, descriptor);
		},
		ownKeys(t) {
			ensure();
			return Reflect.ownKeys(t);
		},
		getOwnPropertyDescriptor(t, key) {
			ensure();
			return Reflect.getOwnPropertyDescriptor(t, key);
		},
		getPrototypeOf(t) {
			ensure();
			return Reflect.getPrototypeOf(t);
		},
	});
	return proxy;
}
