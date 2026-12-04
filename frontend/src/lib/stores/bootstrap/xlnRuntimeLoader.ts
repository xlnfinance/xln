import { writable } from 'svelte/store';
import type { XLNModule } from '@xln/core/node/api/public/runtime-module';
import { isXLNModuleLoaded } from '@xln/core/node/api/public/runtime-module-guard';
import { registerDebugSurface } from '#lib/utils/runtime/debugSurface.ts';
import '#lib/utils/runtime/wireDebug.ts';

let XLN: XLNModule | null = null;
let xlnLoadPromise: Promise<XLNModule> | null = null;

export const xlnInstance = writable<XLNModule | null>(null);
registerDebugSurface('instance', () => XLN);

export async function getXLN(): Promise<XLNModule> {
	if (XLN) return XLN;
	if (xlnLoadPromise) return xlnLoadPromise;

	xlnLoadPromise = (async () => {
		// Version by deployVersion when known so repeat loads hit HTTP + V8 bytecode cache while redeploys bust immediately.
		let version = '';
		try {
			version = typeof localStorage !== 'undefined' ? String(localStorage.getItem('xln-deploy-version') || '').trim() : '';
		} catch {
			version = '';
		}
		const tag = version ? encodeURIComponent(version) : String(Date.now());
		const runtimeUrl = new URL(`/runtime.js?v=${tag}`, window.location.origin).href;
		const loaded: unknown = await import(/* @vite-ignore */ runtimeUrl);
		if (!isXLNModuleLoaded(loaded)) {
			throw new Error('RUNTIME_API_MISMATCH: runtime.js is missing required bootstrap exports');
		}
		const runtimeMeta = loaded as XLNModule & { RUNTIME_SCHEMA_VERSION?: number };
		const loadedSchema = Number(runtimeMeta.RUNTIME_SCHEMA_VERSION ?? NaN);
		if (!Number.isFinite(loadedSchema) || loadedSchema < 1) {
			throw new Error(
				`RUNTIME_VERSION_MISMATCH: invalid runtime schema=${String(runtimeMeta.RUNTIME_SCHEMA_VERSION ?? 'undefined')}`,
			);
		}
		XLN = loaded;
		xlnInstance.set(XLN);
		return XLN;
	})();

	try {
		return await xlnLoadPromise;
	} catch (err) {
		xlnLoadPromise = null;
		throw err;
	}
}
