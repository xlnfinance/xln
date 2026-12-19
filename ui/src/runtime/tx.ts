import { haltSentence, sendRuntimeInput, type SendRuntimeInputOptions } from './commands';
import type { EntityTx, RuntimeInput } from '@xln/core/node/api/public/runtime-module';
import type { RuntimeAdapterSendResult } from '@xln/core/node/api/runtime-adapter/types';
import { getAdapter, getEmbeddedEnv } from './adapter';

export function buildEntityInput(entityId: string, signerId: string, entityTxs: EntityTx[]): RuntimeInput {
	return {
		runtimeTxs: [],
		entityInputs: [{ entityId, signerId, entityTxs }],
	};
}

export async function sendEntityTxs(
	entityId: string,
	signerId: string,
	entityTxs: EntityTx[],
	options?: SendRuntimeInputOptions,
): Promise<RuntimeAdapterSendResult> {
	return sendRuntimeInput(buildEntityInput(entityId, signerId, entityTxs), options);
}

export async function waitFor(
	predicate: () => boolean | Promise<boolean>,
	label: string,
	timeoutMs = 30_000,
	pollMs = 20,
): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		if (getEmbeddedEnv()?.infrastructure?.halted) throw new Error(haltSentence());
		if (await predicate()) return;
		if (Date.now() > deadline) throw new Error(`TIMEOUT: ${label}`);
		await new Promise<void>(resolve => {
			let settled = false;
			let off: (() => void) | undefined;
			const timer = setTimeout(finish, pollMs);
			function finish(): void {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				off?.();
				resolve();
			}
			const unsubscribe = getAdapter()?.onChange(finish);
			if (settled) unsubscribe?.();
			else off = unsubscribe;
		});
	}
}
