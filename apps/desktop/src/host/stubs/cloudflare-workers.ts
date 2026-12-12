// `cloudflare:workers` is a workerd built-in module. The host bundle aliases it
// here (vite.host.config.ts) so apps/worker/rooms/*.ts can extend DurableObject.
export class DurableObject<Env = unknown> {
	protected ctx: unknown;
	protected env: Env;
	constructor(ctx: unknown, env: Env) {
		this.ctx = ctx;
		this.env = env;
	}
}

export class WorkerEntrypoint<Env = unknown> {
	protected ctx: unknown;
	protected env: Env;
	constructor(ctx: unknown, env: Env) {
		this.ctx = ctx;
		this.env = env;
	}
}

export class RpcTarget {}

/** The live env, set by the host before the Worker handles anything. */
export const env: Record<string, unknown> = {};

export function waitUntil(promise: Promise<unknown>): void {
	promise.catch(() => undefined);
}
