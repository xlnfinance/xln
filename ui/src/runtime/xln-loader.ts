import type { XLNModule } from '@xln/core/node/api/public/runtime-module';
import { isXLNModuleLoaded } from '@xln/core/node/api/public/runtime-module-guard';

let loaded: XLNModule | null = null;
let loadPromise: Promise<XLNModule> | null = null;

/** Synchronous access after getXLN() resolved; null before. */
export function peekXLN(): XLNModule | null {
	return loaded;
}

/**
 * The canonical browser runtime bundle for this page load. Values come from
 * /runtime.js (built by scripts/build-runtime.sh before every dev/build run);
 * types come from ../runtime source. A release names the digest of the bundle it
 * was built with, so the page never runs another release's core.
 */
declare const __XLN_RUNTIME_DIGEST__: string;
let runtimeUrl: string | null = null;

const resolveRuntimeUrl = (): string =>
	(runtimeUrl ??= new URL(
		`${import.meta.env.BASE_URL}runtime.js?v=${__XLN_RUNTIME_DIGEST__ || Date.now()}`,
		window.location.origin,
	).href);

/**
 * Evaluate the bundle before the caller needs it (while Gate is shown), so the
 * multi-megabyte download and compile are already done before password unlock.
 * A failure is reported here and raised again by the next getXLN() with a fresh URL.
 */
export function warmXLN(): void {
	getXLN().catch(error => console.error('[xln-loader] runtime bundle failed to load', error));
}

export async function getXLN(): Promise<XLNModule> {
	if (loaded) return loaded;
	if (loadPromise) return loadPromise;

	loadPromise = (async () => {
		// The account transition must run the same way as every other runtime on the network
		// (worker pool); an inline-only shim here produced bilateral prev-hash mismatches against the hub.
		const module: unknown = await import(/* @vite-ignore */ resolveRuntimeUrl());
		if (!isXLNModuleLoaded(module)) {
			throw new Error('RUNTIME_API_MISMATCH: runtime.js is missing required bootstrap exports or valid RUNTIME_SCHEMA_VERSION');
		}
		loaded = module;
		return module;
	})();

	try {
		return await loadPromise;
	} catch (error) {
		loadPromise = null;
		runtimeUrl = null;
		throw error;
	}
}
