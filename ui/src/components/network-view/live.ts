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

/** A live window can use one catalog only if all its local balances belong to the same stack. */
const liveCatalog = (frames: readonly RuntimeAdapterGraphFrame[], registries: readonly Registry[]): RecordingCatalog | undefined => {
	if (!registries.length) return;
	let stack = '';
	for (const frame of frames) {
		for (const { core, summary } of frame.entities) {
			if (!core) continue;
			if (!normalizeStackChainId(summary.jurisdiction?.chainId)) return;
			const key = getJurisdictionStackId(summary.jurisdiction);
			if (!key || (stack && stack !== key)) return;
			stack = key;
		}
	}
	if (!stack) return;
	const matches = registries.filter(({ chainId, depository }) =>
		getJurisdictionStackId({ chainId, depositoryAddress: depository }) === stack);
	const tokens = matches.length === 1 ? matches[0]?.tokens : undefined;
	if (!tokens?.length) return;
	return new Map(tokens.map(({ tokenId, symbol, decimals }) => [tokenId, { symbol, decimals }]));
};

export const growRecording = (
	known: OpenRecording | null, frame: RuntimeAdapterGraphFrame, registries: readonly Registry[] = [],
): OpenRecording => {
	const before = known?.runtimes[0]?.trail;
	const same = before?.runtimeId === frame.runtimeId ? before : undefined;
	const kept = Object.values(same?.frames ?? {}).filter(({ height }) => height !== frame.height);
	const frames = [...kept, frame].sort((left, right) => left.height - right.height).slice(-MOST_FRAMES);
	const catalog = liveCatalog(frames, registries);
	return {
		id: 'live', title: 'My wallet, live', see: 'Your own accounts, redrawn with every change', kind: 'load',
		...(catalog ? { catalog } : {}),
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
