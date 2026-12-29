/** The wallet's own Runtime as a recording that grows: every committed frame is read once and kept while the screen is open. */

import { useEffect, useState } from 'react';
import type { RuntimeAdapterGraphFrame } from '@xln/core/node/api/public/runtime-module';
import { getJurisdictionStackId, normalizeStackChainId } from '@xln/core/jurisdiction/machine/jurisdiction-stack';
import { getAdapter, getEmbeddedEnv } from '../../runtime/adapter';
import { useApp } from '../../runtime/store';
import type { OpenRecording, RecordingCatalog } from './recordings';

/** Older frames fall off: this is a window on the present, the journal keeps the past. */
const MOST_FRAMES = 300;

type Registry = {
	chainId?: number | undefined;
	depository?: string | undefined;
	tokens?: readonly { tokenId: number; symbol: string; decimals: number }[] | undefined;
};

const liveRegistries = (runtimeId: string): Registry[] => {
	const env = getEmbeddedEnv();
	if (env) {
		if (env.runtimeId?.toLowerCase() !== runtimeId.toLowerCase()) return [];
		return Array.from(env.state.jReplicas.values(), replica => ({
			chainId: replica.chainId, depository: replica.contracts?.depository, tokens: replica.tokenRegistry,
		}));
	}
	const wallet = useApp.getState().externalWallet;
	return wallet ? [{ chainId: wallet.chainId, depository: wallet.depository, tokens: wallet.catalog }] : [];
};

/** Only local Entities with one confirmed registry can give units to their own balances. */
const liveCatalogs = (
	frames: readonly RuntimeAdapterGraphFrame[], registries: readonly Registry[],
): Pick<OpenRecording, 'catalog' | 'catalogFor'> => {
	if (!registries.length) return {};
	const byStack = new Map<string, RecordingCatalog | undefined>();
	for (const { chainId, depository, tokens } of registries) {
		const stack = getJurisdictionStackId({ chainId, depositoryAddress: depository });
		if (!stack || !normalizeStackChainId(chainId)) continue;
		// Missing or duplicate registries leave the stack in base units.
		byStack.set(stack, byStack.has(stack) || !tokens?.length ? undefined
			: new Map(tokens.map(({ tokenId, symbol, decimals }) => [tokenId, { symbol, decimals }])));
	}
	const local = new Map<string, RecordingCatalog | undefined>();
	for (const frame of frames) {
		for (const { core, summary } of frame.entities) {
			if (!core) continue;
			const id = summary.entityId.toLowerCase();
			const catalog = normalizeStackChainId(summary.jurisdiction?.chainId)
				? byStack.get(getJurisdictionStackId(summary.jurisdiction)) : undefined;
			local.set(id, local.has(id) && local.get(id) !== catalog ? undefined : catalog);
		}
	}
	const units = new Set(local.values());
	const [catalog] = units;
	if (units.size <= 1) return catalog ? { catalog } : {};

	// The source of an account is its two endpoints. Only local observations count.
	return { catalogFor(source) {
		const ids = source.toLowerCase().split(':').filter(id => local.has(id));
		const matches = new Set(ids.map(id => local.get(id)));
		return matches.size === 1 ? [...matches][0] : undefined;
	} };
};

export const growRecording = (
	known: OpenRecording | null, frame: RuntimeAdapterGraphFrame, registries: readonly Registry[] = [],
): OpenRecording => {
	const before = known?.runtimes[0]?.trail;
	const same = before?.runtimeId === frame.runtimeId ? before : undefined;
	const kept = Object.values(same?.frames ?? {}).filter(({ height }) => height !== frame.height);
	const frames = [...kept, frame].sort((left, right) => left.height - right.height).slice(-MOST_FRAMES);
	return {
		id: 'live', title: 'My wallet, live', see: 'Your own accounts, redrawn with every change', kind: 'load',
		...liveCatalogs(frames, registries),
		runtimes: [{ name: 'this wallet', trail: {
			version: 1, runtimeId: frame.runtimeId, activity: [], frames: Object.fromEntries(frames.map(one => [String(one.height), one])),
			index: { runtimeId: frame.runtimeId, frames: frames.map(({ height, timestamp, stateHash }) => ({ runtimeId: frame.runtimeId, height, timestamp, stateHash, materialized: true })) },
		} }],
	};
};

export function useLiveRecording(enabled: boolean, retry: number) {
	const height = useApp(state => state.height);
	const vaultId = useApp(state => state.activeVaultId);
	const [snapshot, setSnapshot] = useState<{ vaultId: typeof vaultId; recording: OpenRecording } | null>(null);
	const [error, setError] = useState('');
	useEffect(() => {
		setSnapshot(null);
		setError('');
	}, [enabled, vaultId, retry]);
	useEffect(() => {
		if (!enabled) return;
		let active = true;
		const read = async () => {
			try {
				const adapter = getAdapter();
				if (!adapter) throw new Error('Wallet disconnected');
				const frame = await adapter.read<RuntimeAdapterGraphFrame>('graph-frame');
				if (!active) return;
				const registries = liveRegistries(frame.runtimeId);
				setSnapshot(previous => ({
					vaultId,
					recording: growRecording(previous?.vaultId === vaultId ? previous?.recording ?? null : null, frame, registries),
				}));
				setError('');
			} catch (cause) {
				if (active) setError(cause instanceof Error ? cause.message : String(cause));
			}
		};
		void read();
		return () => { active = false; };
	}, [enabled, vaultId, height, retry]);
	return { recording: enabled && snapshot?.vaultId === vaultId ? snapshot?.recording ?? null : null, error };
}
