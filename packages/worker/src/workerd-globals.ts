/**
 * The two globals workerd does not provide that bundled dependencies reach for at load
 * time. `pi-schema` keeps its shared-regex cache in a `WeakRef` map cleaned up by a
 * `FinalizationRegistry`; unguarded, the missing constructor ends the isolate before
 * the first request. The shims below are deliberately weak: a `WeakRef` that holds its
 * target strongly, and a registry whose cleanup never fires. The cache then keeps its
 * few schema patterns for the isolate's life — the price of loading at all, and a
 * bounded one. Nothing else reads these globals.
 *
 * This module must be the first import of the entry (`index.ts`): module initialization
 * runs in import order, so the shims stand before any dependency's top level executes.
 */
const globals = globalThis as Record<string, unknown>;

if (typeof globals.FinalizationRegistry !== "function") {
	globals.FinalizationRegistry = class FinalizationRegistry {
		register(): void {}
		unregister(): boolean {
			return true;
		}
	};
}
if (typeof globals.WeakRef !== "function") {
	globals.WeakRef = class WeakRef<T extends object> {
		constructor(private readonly target: T) {}
		deref(): T {
			return this.target;
		}
	};
}

export {};
