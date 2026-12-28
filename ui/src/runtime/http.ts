import { siteOrigin } from '@xln/core/support/site-origin';
import { useApp } from './store';

declare const __XLN_STACK_ORIGIN__: string;

/**
 * HTTP origin of the runtime this wallet talks to. A remote vault derives it
 * from the WebSocket URL the way the SvelteKit frontend does; an embedded
 * runtime (brainvault, mnemonic) uses the site of this page, the stack that serves it, so the
 * site is the only candidate and callers must expect 404s there.
 */
export function resolveApiBase(): string {
	const state = useApp.getState();
	const vault = state.vaults.find(entry => entry.id === state.activeVaultId) ?? null;
	const wsUrl = vault?.remote?.wsUrl;
	if (wsUrl) {
		const parsed = new URL(wsUrl);
		parsed.protocol = parsed.protocol === 'wss:' ? 'https:' : 'http:';
		parsed.pathname = '/';
		parsed.search = '';
		parsed.hash = '';
		return parsed.origin;
	}
	// Embedded wallets use the serving stack's proxy. This also preserves the
	// browser's same-origin authority for compiler and AI requests.
	return siteOrigin();
}

/**
 * HTTP origin of the site that serves this wallet. The hub directory and the network catalog with
 * its labels are the site's: a remote runtime's own node has no directory and names only its
 * primary network, under its own label.
 */
export function resolveSiteBase(): string {
	return siteOrigin();
}

const NO_API = 'The runtime has no HTTP API at this address';

export async function readJson(response: Response): Promise<Record<string, unknown>> {
	// A dev server or static host answers unknown paths with the SPA's index.html: that is "no API", not a reply.
	if (!String(response.headers.get('content-type') || '').toLowerCase().includes('json')) throw new Error(NO_API);
	const text = await response.text();
	if (!text.trim()) return {};
	try {
		const parsed: unknown = JSON.parse(text);
		return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
	} catch {
		if (response.ok) throw new Error('Invalid JSON response from server');
		return { error: text.slice(0, 200) };
	}
}

async function fetchJsonChecked(
	url: URL,
	init: RequestInit,
	timeoutMs: number,
): Promise<Record<string, unknown>> {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	let response: Response;
	let result: Record<string, unknown>;
	try {
		response = await fetch(url, { ...init, signal: controller.signal });
	} catch (error) {
		const aborted = controller.signal.aborted || (error instanceof DOMException && error.name === 'AbortError');
		if (aborted) throw new Error(`Request timed out after ${timeoutMs} ms`);
		throw new Error(error instanceof Error && error.message ? error.message : 'Failed to fetch');
	}
	try {
		result = await readJson(response);
	} catch (error) {
		const aborted = controller.signal.aborted || (error instanceof DOMException && error.name === 'AbortError');
		if (aborted) throw new Error(`Request timed out after ${timeoutMs} ms`);
		if (error instanceof Error && error.message === NO_API) throw error;
		throw new Error(NO_API);
	} finally {
		clearTimeout(timer);
	}
	if (!response.ok || result['success'] !== true) {
		throw new Error(String(result['error'] || `Request failed (${response.status})`));
	}
	return result;
}

/** POST a JSON body and return the parsed reply; throws with the server's error text. */
export async function postJson(path: string, body: Record<string, unknown>, timeoutMs = 20_000, apiBase = resolveApiBase()): Promise<Record<string, unknown>> {
	return fetchJsonChecked(
		new URL(path, apiBase),
		{
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(body),
		},
		timeoutMs,
	);
}

export async function getJson(path: string, params: Record<string, string>, apiBase = resolveApiBase(), timeoutMs = 20_000): Promise<Record<string, unknown>> {
	const url = new URL(path, apiBase);
	for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
	return fetchJsonChecked(url, { cache: 'no-store' }, timeoutMs);
}
