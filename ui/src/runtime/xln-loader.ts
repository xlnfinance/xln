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
 * types come from ../runtime source. Versioned by deployVersion when known so
 * repeat logins hit HTTP + V8 bytecode cache while redeploys bust immediately.
 */
let runtimeUrl: string | null = null;
let deployVersion: string | null = null;

const readStoredDeployVersion = (): string | null => {
	try {
		const stored = typeof localStorage !== 'undefined' ? String(localStorage.getItem('xln-deploy-version') || '').trim() : '';
		return stored || null;
	} catch {
		return null;
	}
};

export function setRuntimeDeployVersion(version: string): void {
	const clean = version.trim();
	if (clean && !runtimeUrl) deployVersion = clean;
}

const resolveRuntimeUrl = (): string => {
	const version = deployVersion ?? readStoredDeployVersion();
	const tag = version ? encodeURIComponent(version) : String(Date.now());
	return (runtimeUrl ??= new URL(`${import.meta.env.BASE_URL}runtime.js?v=${tag}`, window.location.origin).href);
};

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
			throw new Error('RUNTIME_API_MISMATCH: runtime.js is missing required bootstrap exports');
		}
		const schema = Number((module as { RUNTIME_SCHEMA_VERSION?: unknown }).RUNTIME_SCHEMA_VERSION ?? NaN);
		if (!Number.isFinite(schema) || schema < 1) {
			throw new Error(`RUNTIME_VERSION_MISMATCH: invalid runtime schema=${String(schema)}`);
		}
		loaded = module;
		return module;
	})();

	try {
		return await loadPromise;
	} catch (error) {
		// A module map may retain a failed fetch; a retry asks for a fresh URL.
		loadPromise = null;
		runtimeUrl = null;
		deployVersion = null;
		throw error;
	}
}
