// The one Node API the Worker uses (nodejs_compat provides it): AsyncLocalStorage
// for per-request timing (apps/worker/timing.ts). Declared here rather than pulling
// in @types/node for the whole Worker.
declare module "node:async_hooks" {
	export class AsyncLocalStorage<T> {
		getStore(): T | undefined;
		run<R>(store: T, fn: () => R): R;
	}
}
