import { useEffect, useMemo, useRef } from 'react';
import { GraphCanvas } from './canvas';
import type { CameraPresetName } from './camera';
import type { Polarity } from './palette';
import { scenarioToGraphState } from './state';
import type { Camera3D, EvaluatedGraphState } from './scenarios';

export type Graph3DPolarity = Polarity;

type Props = {
	state: EvaluatedGraphState;
	polarity: Graph3DPolarity;
	cameraPreset: { key: number; camera: Camera3D } | null;
	selectedId: string | null;
	rightInsetPx?: number;
	fitKey?: string;
	onSelectEntity: (id: string | null) => void;
	onSelectAccount: (id: string | null) => void;
};

const presetNameFromCamera = (camera: Camera3D): CameraPresetName => {
	if (camera.pitch >= 1.1) return 'top';
	if (camera.pitch <= 0.16) return 'side';
	return 'iso';
};

/**
 * React wrapper over the shared architectural Canvas 2D `GraphCanvas`.
 * Routes drawn scenarios through `scenarioToGraphState` so `/graph3d` and
 * `/graph3d/drawn` share one renderer.
 */
export function MonochromeGraph3D({
	state,
	polarity,
	cameraPreset,
	selectedId,
	rightInsetPx = 0,
	fitKey = '',
	onSelectEntity,
	onSelectAccount,
}: Props) {
	const hostRef = useRef<HTMLDivElement | null>(null);
	const canvasRef = useRef<GraphCanvas | null>(null);
	const entityIdsRef = useRef<Set<string>>(new Set());
	const callbacksRef = useRef({ onSelectEntity, onSelectAccount });
	callbacksRef.current = { onSelectEntity, onSelectAccount };

	const graphState = useMemo(
		() => scenarioToGraphState(state, { key: `${fitKey}:${state.entities.map(e => e.id).join(',')}`, selectedId }),
		[state, fitKey, selectedId],
	);
	entityIdsRef.current = new Set(state.entities.map(e => e.id));

	useEffect(() => {
		const host = hostRef.current;
		if (!host) return;
		const view = new GraphCanvas(host, {
			pick: id => {
				if (!id) {
					callbacksRef.current.onSelectEntity(null);
					callbacksRef.current.onSelectAccount(null);
				} else if (entityIdsRef.current.has(id)) {
					callbacksRef.current.onSelectEntity(id);
				} else {
					callbacksRef.current.onSelectAccount(id);
				}
			},
			hover: () => {},
			hand: () => {},
		});
		canvasRef.current = view;
		return () => {
			view.dispose();
			canvasRef.current = null;
		};
	}, []);

	useEffect(() => {
		canvasRef.current?.view({
			polarity,
			selected: selectedId,
			free: { left: 16, top: 68, right: Math.max(16, rightInsetPx + 16), bottom: 56 },
			turning: false,
		});
	}, [polarity, selectedId, rightInsetPx]);

	useEffect(() => {
		canvasRef.current?.show(graphState, 0);
	}, [graphState]);

	useEffect(() => {
		if (!cameraPreset) return;
		canvasRef.current?.look(presetNameFromCamera(cameraPreset.camera));
	}, [cameraPreset]);

	return <div ref={hostRef} className="g3d-canvas" data-testid="graph3d-canvas" />;
}
