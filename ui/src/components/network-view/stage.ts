/**
 * The table on a canvas. It is told what stands where and what the money is; it draws that, moves
 * the money from the last picture to the next one, and says what a person points at.
 * Nothing is drawn while nothing moves.
 */

import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { applyGraphTheme } from '@xln/frontend/lib/network3d/model/graphPalette';
import { GraphLabelLayer, type GraphSolid, type StageWindow } from '@xln/frontend/lib/network3d/model/graphLabels';
import { createDaylight, createGraphRenderer, getGraphThemeColors, type GraphRenderer } from '@xln/frontend/lib/view/panels/graph3d/graph3d-renderer';
import { stageType } from '@xln/frontend/lib/view/panels/graph3d/graph3d-stage';
import {
	advanceCameraTween, aimAtWindow, currentCameraShot, frameTable, LENS_DEGREES, sameShot, TABLE_UP, type CameraShot, type CameraTween,
} from '@xln/frontend/lib/view/panels/graph3d/presentation/graph3d-director';
import { interpolateGraphReplicas } from '@xln/frontend/lib/view/panels/graph3d/presentation/graph3d-tween';
import { PieceTable, pieceIdOf } from '@xln/frontend/lib/view/panels/graph3d/table/graph3d-pieces';
import type { Replicas } from './crowd';
import { drawScene, type Drawing, type Scene } from './scene';

export type CameraPreset = 'front' | 'iso' | 'top' | 'side';
export type Pointed = { kind: 'entity' | 'account' | 'depository'; id: string } | null;
export type StageEvents = { point(at: Pointed): void; pick(at: Pointed): void; hand(): void };

/** A crowd is read from higher up: near rows would hide the far ones. */
const OVER_A_CROWD = new THREE.Vector3(0, -0.52, 0.85);
const DIRECTIONS: Record<CameraPreset, THREE.Vector3> = {
	front: new THREE.Vector3(0, -0.72, 0.69),
	iso: new THREE.Vector3(-0.46, -0.6, 0.65),
	top: new THREE.Vector3(0, -0.02, 1),
	side: new THREE.Vector3(0, -0.94, 0.34),
};
const READ_FROM_ABOVE = 8;
const CAMERA_MS = 700;
const WORDS_AROUND = 26;
const KINDS = { bank: 'entity', account: 'account', depository: 'depository' } as const;

export class NetworkStage {
	private readonly scene = new THREE.Scene();
	private readonly world = new THREE.Group();
	private readonly light = createDaylight();
	private readonly labels = new GraphLabelLayer();
	private readonly pieces = new PieceTable(this.world);
	private readonly camera = new THREE.PerspectiveCamera(LENS_DEGREES, 1, 1, 30_000);
	private readonly controls: OrbitControls;
	private readonly resize: ResizeObserver;
	private shown: Replicas = new Map();
	private target: Scene | null = null;
	private money: { from: Replicas; startMs: number; durationMs: number } | null = null;
	private flight: CameraTween | null = null;
	private solids: GraphSolid[] = [];
	private drawing: Drawing | null = null;
	private request = 0;
	private free: StageWindow = { left: 0, top: 0, right: 0, bottom: 0 };
	private preset: CameraPreset = 'front';
	/** Until a hand turns the table, the picture keeps everything in view. */
	private directed: CameraShot | null = null;
	private byHand = false;
	private pressed: { x: number; y: number } | null = null;
	/** Turns per minute; 0 stands still. */
	private turning = 0;

	static async create(host: HTMLElement, events: StageEvents): Promise<NetworkStage> {
		const renderer = await createGraphRenderer('webgl', { antialias: true });
		if (!renderer) throw new Error('NETWORK_VIEW_WEBGL_UNAVAILABLE');
		return new NetworkStage(host, renderer, events);
	}

	private constructor(private readonly host: HTMLElement, private readonly renderer: GraphRenderer, private readonly events: StageEvents) {
		renderer.shadowMap.enabled = true;
		renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
		this.world.add(this.light.paper, this.labels.group);
		this.scene.add(this.world, this.light.lights);
		this.camera.up.copy(TABLE_UP);
		this.camera.position.set(0, -400, 380);
		host.replaceChildren(renderer.domElement);
		this.controls = new OrbitControls(this.camera, renderer.domElement);
		this.controls.enableDamping = true;
		this.controls.dampingFactor = 0.08;
		this.controls.screenSpacePanning = true;
		this.controls.maxPolarAngle = Math.PI * 0.48;
		this.controls.addEventListener('change', this.invalidate);
		this.controls.addEventListener('start', () => { this.flight = null; this.byHand = true; events.hand(); });
		renderer.domElement.addEventListener('pointermove', this.onMove);
		renderer.domElement.addEventListener('pointerdown', this.onDown);
		renderer.domElement.addEventListener('pointerup', this.onUp);
		renderer.domElement.addEventListener('pointerleave', this.onLeave);
		this.resize = new ResizeObserver(() => this.fit());
		this.resize.observe(host);
	}

	/** Shows a scene. With `glideMs` the money moves there from what is on the table now. */
	show(scene: Scene, glideMs: number): void {
		const grown = scene.key !== this.target?.key;
		if (scene.theme !== this.target?.theme) {
			applyGraphTheme(scene.theme);
			this.scene.background = new THREE.Color(getGraphThemeColors(scene.theme).background);
			this.light.repaint();
		}
		this.target = scene;
		this.money = glideMs > 0 && !grown && this.shown.size > 0 ? { from: this.shown, startMs: performance.now(), durationMs: glideMs } : null;
		this.shown = this.money ? this.shown : scene.replicas;
		const landed = drawScene(scene, scene.replicas);
		this.solids = landed.solids;
		this.labels.set(landed.labels, stageType(this.size().width, 0.94, false), this.renderer.getPixelRatio());
		this.draw();
		if (grown) { this.byHand = false; this.directed = null; }
		if (!this.byHand) this.frame(landed.outline, !grown);
		this.invalidate();
	}

	look(preset: CameraPreset): void {
		this.preset = preset;
		this.byHand = false;
		this.directed = null;
		if (this.target) this.frame(drawScene(this.target, this.target.replicas).outline, true);
	}

	turn(turnsPerMinute: number): void { this.turning = turnsPerMinute; this.invalidate(); }

	/** The part of the canvas that no panel covers, as margins in CSS pixels. */
	keepFree(margins: StageWindow): void {
		if (JSON.stringify(margins) === JSON.stringify(this.free)) return;
		this.free = margins;
		this.fit();
	}

	/** What is written where: for tests and for people who measure legibility. */
	words(): ReturnType<GraphLabelLayer['snapshot']> { return this.labels.snapshot(); }

	dispose(): void {
		cancelAnimationFrame(this.request);
		this.resize.disconnect();
		this.controls.dispose();
		this.pieces.show([]);
		this.labels.set([], { strong: 1, plain: 1 }, 1);
		this.renderer.dispose();
		// Only its own canvas: another stage may already stand in the same place.
		this.renderer.domElement.remove();
	}

	private size(): { width: number; height: number } {
		return { width: Math.max(1, this.host.clientWidth), height: Math.max(1, this.host.clientHeight) };
	}

	private window(): StageWindow {
		const { width, height } = this.size();
		return { left: this.free.left, top: this.free.top, right: width - this.free.right, bottom: height - this.free.bottom };
	}

	private fit(): void {
		const size = this.size();
		this.renderer.setSize(size.width, size.height);
		aimAtWindow(this.camera, size, this.window());
		this.directed = null;
		if (this.target && !this.byHand) this.frame(drawScene(this.target, this.target.replicas).outline, false);
		cancelAnimationFrame(this.request);
		this.render();
	}

	private frame(outline: readonly THREE.Vector3[], glide: boolean): void {
		const { width } = this.size();
		const room = width < 700 ? { left: 14, top: 26, right: 14, bottom: 26 } : { left: 60, top: 64, right: 60, bottom: WORDS_AROUND + 20 };
		const shot = frameTable({ inside: outline, around: [] }, LENS_DEGREES, this.preset === 'front' && (this.target?.standees.length ?? 0) > READ_FROM_ABOVE ? OVER_A_CROWD : DIRECTIONS[this.preset], this.size(), this.window(), room);
		if (!shot || (this.directed && sameShot(shot, this.directed))) return;
		this.directed = shot;
		this.flight = { from: currentCameraShot(this.camera, this.controls.target), to: shot, startMs: performance.now(), durationMs: glide ? CAMERA_MS : 1 };
		this.invalidate();
	}

	private draw(): void {
		if (!this.target) return;
		this.drawing = drawScene(this.target, this.shown);
		if (this.pieces.show(this.drawing.pieces)) this.light.castOver(new THREE.Box3().setFromPoints(this.drawing.outline), false);
	}

	private readonly invalidate = (): void => { this.request ||= requestAnimationFrame(() => this.render()); };

	private render(): void {
		this.request = 0;
		const now = performance.now();
		if (this.money && this.target) {
			const { from, startMs, durationMs } = this.money;
			const share = Math.min(1, (now - startMs) / durationMs);
			this.shown = share >= 1 ? this.target.replicas : interpolateGraphReplicas(from, this.target.replicas, share);
			if (share >= 1) this.money = null;
			this.draw();
		}
		if (this.flight && advanceCameraTween(this.flight, now, this.camera, this.controls.target)) this.flight = null;
		if (this.turning !== 0) {
			const offset = this.camera.position.clone().sub(this.controls.target).applyAxisAngle(TABLE_UP, (this.turning * Math.PI * 2) / 3600);
			this.camera.position.copy(this.controls.target).add(offset);
		}
		this.controls.update();
		this.camera.updateMatrixWorld();
		const appearing = this.labels.place({
			camera: this.camera, ...this.size(), pixelRatio: this.renderer.getPixelRatio(), window: this.window(), beside: 1, solids: this.solids, flying: this.flight !== null,
		}, now);
		this.renderer.render(this.scene, this.camera);
		// For tests and screenshots: the picture stands still and its words are written.
		this.renderer.domElement.dataset['still'] = String(!(this.money || this.flight || appearing) && this.target !== null);
		if (this.money || this.flight || appearing || this.turning !== 0) this.invalidate();
	}

	private pointed(event: PointerEvent): Pointed {
		const rect = this.renderer.domElement.getBoundingClientRect();
		const ray = new THREE.Raycaster();
		ray.setFromCamera(new THREE.Vector2(((event.clientX - rect.left) / rect.width) * 2 - 1, 1 - ((event.clientY - rect.top) / rect.height) * 2), this.camera);
		for (const kind of ['bank', 'account', 'depository'] as const) {
			const id = pieceIdOf(ray.intersectObjects(this.pieces.objects(kind), true)[0]?.object);
			if (id) return { kind: KINDS[kind], id };
		}
		return null;
	}

	private readonly onMove = (event: PointerEvent): void => {
		if (event.buttons !== 0 || event.pointerType === 'touch') return;
		const at = this.pointed(event);
		this.renderer.domElement.style.cursor = at ? 'pointer' : '';
		this.events.point(at);
	};
	private readonly onDown = (event: PointerEvent): void => { this.pressed = { x: event.clientX, y: event.clientY }; };
	private readonly onUp = (event: PointerEvent): void => {
		const from = this.pressed;
		this.pressed = null;
		if (from && Math.hypot(event.clientX - from.x, event.clientY - from.y) < 5) this.events.pick(this.pointed(event));
	};
	private readonly onLeave = (): void => this.events.point(null);
}

