/** The wallet's own Runtime as a recording that grows: every committed frame is read once and kept while the screen is open. */

import { useEffect, useRef, useState } from 'react';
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

export const useLiveRecording = (enabled: boolean): OpenRecording | null => {
	const height = useApp(state => state.height);
	const [recording, setRecording] = useState<OpenRecording | null>(null);
	const [failure, setFailure] = useState<Error | null>(null);
	const newest = useRef(0);
	useEffect(() => {
		const adapter = enabled ? getAdapter() : null;
		if (!adapter) return;
		const order = ++newest.current;
		adapter.read<RuntimeAdapterGraphFrame>('graph-frame').then(
			frame => { if (order === newest.current) setRecording(known => growRecording(known, frame)); },
			cause => setFailure(cause instanceof Error ? cause : new Error(String(cause))),
		);
	}, [enabled, height]);
	if (failure) throw failure;
	return enabled ? recording : null;
};
