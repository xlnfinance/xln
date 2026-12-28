/** The wallet's own Runtime as a recording that grows: every committed frame is read once and kept while the screen is open. */

import { useEffect, useState } from 'react';
import type { RuntimeAdapterGraphFrame } from '@xln/core/node/api/public/runtime-module';
import { getAdapter } from '../../runtime/adapter';
import { useApp } from '../../runtime/store';
import type { OpenRecording } from './recordings';

/** Older frames fall off: this is a window on the present, the journal keeps the past. */
const MOST_FRAMES = 300;

export const growRecording = (known: OpenRecording | null, frame: RuntimeAdapterGraphFrame): OpenRecording => {
	const before = known?.runtimes[0]?.trail;
	const same = before?.runtimeId === frame.runtimeId ? before : undefined;
	const kept = Object.values(same?.frames ?? {}).filter(({ height }) => height !== frame.height);
	const frames = [...kept, frame].sort((left, right) => left.height - right.height).slice(-MOST_FRAMES);
	return {
		id: 'live', title: 'My wallet, live', see: 'Your own accounts, redrawn with every change', kind: 'load',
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
				setSnapshot(previous => ({
					vaultId,
					recording: growRecording(previous?.vaultId === vaultId ? previous?.recording ?? null : null, frame),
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
