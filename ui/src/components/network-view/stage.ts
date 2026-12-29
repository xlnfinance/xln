/**
 * The network on a canvas. It is told what stands where and what the money is; it draws that, moves
 * the money from the last picture to the next one, and says what a person points at.
 * Nothing is drawn while nothing moves.
 */

import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';
import type { StageWindow } from '@xln/frontend/lib/network3d/model/graphLabels';
import {
	advanceCameraTween, aimAtWindow, currentCameraShot, frameTable, sameShot, TABLE_UP, type CameraShot, type CameraTween,
} from '@xln/frontend/lib/view/panels/graph3d/presentation/graph3d-director';
import { interpolateGraphReplicas } from '@xln/frontend/lib/view/panels/graph3d/presentation/graph3d-tween';
import { besideFrom, type Spot } from './arrange';
import type { Replicas } from './crowd';
import { roomTexture } from './look';
import { FLOOR, Pieces } from './pieces';
import { drawScene, type Picture, type Scene, isPillar } from './scene';
import { WordLayer } from './words';

export type CameraPreset = 'front' | 'iso' | 'top' | 'side';
export type Pointed = { kind: 'entity' | 'account'; id: string } | null;
export type StageEvents = { point(at: Pointed): void; pick(at: Pointed): void; hand(): void };

/** A crowd is read from higher up: near rows would hide the far ones. */
const OVER_A_CROWD = new THREE.Vector3(0, -0.52, 0.85);
const DIRECTIONS: Record<CameraPreset, THREE.Vector3> = {
	front: new THREE.Vector3(0, -0.52, 0.85),
	iso: new THREE.Vector3(-0.42, -0.42, 0.8),
	top: new THREE.Vector3(0, -0.02, 1),
	side: new THREE.Vector3(0, -0.86, 0.51),
};
const READ_FROM_ABOVE = 8;
const CAMERA_MS = 700;
const LENS_DEGREES = 17;
/** At least so much of the table is seen to each side. */
const NEAREST = 46;

const FEW_PEOPLE = 5;
/** So many pixels wider than on its left is the room to the right of a column of people. */
const WORDS_OF_A_COLUMN = 108;

export class NetworkStage {
	private readonly scene = new THREE.Scene();
	private readonly pieces = new Pieces();
	private readonly words = new WordLayer();
	private readonly composer: EffectComposer;
	private readonly bloom = new UnrealBloomPass(new THREE.Vector2(256, 256), 0.12, 0.55, 0.78);
	private readonly camera = new THREE.PerspectiveCamera(LENS_DEGREES, 1, 1, 30_000);
	private readonly controls: OrbitControls;
	private readonly resize: ResizeObserver;
	private shown: Replicas = new Map();
	private target: Scene | null = null;
	private money: { from: Replicas; startMs: number; durationMs: number } | null = null;
	private flight: CameraTween | null = null;
	private request = 0;
	private free: StageWindow = { left: 0, top: 0, right: 0, bottom: 0 };
	private preset: CameraPreset = 'front';
	/** Until a hand turns the table, the picture keeps everything in view. */
	private directed: CameraShot | null = null;
	private byHand = false;
	/** Where a hand turned the picture to; everything stays in view from there too. */
	private direction: THREE.Vector3 | null = null;
	private held: CameraShot | null = null;
	private pressed: { x: number; y: number } | null = null;
	/** From which side the table is seen, in quarter turns and halves of them; the networks stand beside each other from there. */
	private quarter = 0;
	/** Where the networks are on their way to. */
	private moves: { from: ReadonlyMap<string, Spot>; to: ReadonlyMap<string, Spot>; startMs: number } | null = null;
	/** Turns per minute; 0 stands still. */
	private turning = 0;

	static create(host: HTMLElement, events: StageEvents): NetworkStage {
		return new NetworkStage(host, new THREE.WebGLRenderer({ antialias: false, powerPreference: 'high-performance' }), events);
	}

	private constructor(private readonly host: HTMLElement, private readonly renderer: THREE.WebGLRenderer, private readonly events: StageEvents) {
		// Thin glass is mostly edges: always two samples a pixel each way.
		renderer.setPixelRatio(2);
		this.scene.add(this.pieces.world);
		this.composer = new EffectComposer(renderer, new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, samples: 4 }));
		this.composer.addPass(new RenderPass(this.scene, this.camera));
		this.composer.addPass(this.bloom);
		this.composer.addPass(new OutputPass());
		this.camera.up.copy(TABLE_UP);
		this.camera.position.set(0, -400, 380);
		host.replaceChildren(renderer.domElement, this.words.element);
		this.controls = new OrbitControls(this.camera, renderer.domElement);
		this.controls.screenSpacePanning = true;
		this.controls.maxPolarAngle = Math.PI * 0.26;
		this.controls.addEventListener('change', this.invalidate);
		this.controls.addEventListener('start', () => { this.flight = null; this.held = currentCameraShot(this.camera, this.controls.target); });
		this.controls.addEventListener('end', this.released);
		renderer.domElement.addEventListener('pointermove', this.onMove);
		renderer.domElement.addEventListener('pointerdown', this.onDown);
		renderer.domElement.addEventListener('pointerup', this.onUp);
		renderer.domElement.addEventListener('pointerleave', this.onLeave);
		this.resize = new ResizeObserver(() => this.fit());
		this.resize.observe(host);
	}

	/** Shows a scene. With `glideMs` the money moves there from what is on the table now. */
	show(scene: Scene, glideMs: number): Picture {
		const grown = scene.key !== this.target?.key;
		if (scene.theme !== this.target?.theme) {
			if (this.scene.background instanceof THREE.Texture) this.scene.background.dispose();
			this.scene.background = roomTexture(scene.theme);
			this.bloom.enabled = scene.theme === 'dark';
		}
		this.target = scene;
		if (grown) { this.byHand = false; this.direction = null; this.directed = null; this.quarter = 0; this.moves = null; }
		this.money = glideMs > 0 && !grown && this.shown.size > 0 ? { from: this.shown, startMs: performance.now(), durationMs: glideMs } : null;
		this.shown = this.money ? this.shown : scene.replicas;
		this.settle(!grown);
		const landed = this.landed(scene);
		// A few people have the whole table: their words are larger.
		this.words.element.classList.toggle('is-large', scene.standees.length <= FEW_PEOPLE);
		this.words.set(landed);
		this.draw();
		if (!this.byHand) this.frame(landed, !grown);
		this.invalidate();
		return landed;
	}

	look(preset: CameraPreset): void {
		this.preset = preset;
		this.direction = null;
		this.byHand = false;
		this.directed = null;
		if (this.target) { this.settle(true); this.frame(this.landed(this.target), true); }
	}

	turn(turnsPerMinute: number): void { this.turning = turnsPerMinute; this.invalidate(); }

	/** The part of the canvas that no panel covers, as margins in CSS pixels. */
	keepFree(margins: StageWindow): void {
		if (JSON.stringify(margins) === JSON.stringify(this.free)) return;
		this.free = margins;
		this.fit();
	}

	/** What is written where: for tests and for people who measure legibility. */
	written(): ReturnType<WordLayer['snapshot']> { return this.words.snapshot(); }

	dispose(): void {
		cancelAnimationFrame(this.request);
		this.resize.disconnect();
		this.controls.dispose();
		this.pieces.dispose();
		if (this.scene.background instanceof THREE.Texture) this.scene.background.dispose();
		this.bloom.dispose();
		this.composer.dispose();
		this.renderer.dispose();
		// Only its own canvas: another stage may already stand in the same place.
		this.renderer.domElement.remove();
		this.words.element.remove();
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
		this.composer.setPixelRatio(this.renderer.getPixelRatio());
		this.composer.setSize(size.width, size.height);
		this.words.measure();
		this.directed = null;
		if (this.target && !this.byHand) this.frame(this.landed(this.target), false);
		cancelAnimationFrame(this.request);
		this.render();
	}

	/** The nearest place, in the direction of the picture, from which everything is seen beside the panels. */
	private shot({ balls, tubes, plates, words }: Picture): CameraShot | null {
		const { width } = this.size();
		// People one under the other on a narrow screen: their words all stand to the right of them.
		const pillar = width < 700 && isPillar(balls);
		// The camera looks straight down the column: from beside it the column would lean.
		const window = this.window();
		if (pillar) window.right -= WORDS_OF_A_COLUMN;
		aimAtWindow(this.camera, this.size(), window);
		// The most lines over a ground.
		const over = Math.max(0, ...words.filter(({ rank }) => rank < 0).map(({ lines }) => lines.length));
		const room = width < 700 ? { left: pillar ? 84 : 14, top: plates.length === 0 ? 24 : over > 3 ? 92 : 72, right: pillar ? 84 : 14, bottom: plates.length > 0 ? 12 : 36 } : { left: 56, top: plates.length === 0 ? 44 : over > 3 ? 108 : over > 2 ? 84 : 64, right: 56, bottom: plates.length > 0 ? 44 : this.size().height < 760 ? 92 : 128 };
		const outline = [
			...balls.flatMap(({ at, ring: radius }) => [-1, 1].flatMap(x => [-1, 1].flatMap(y => [-1, 1].map(z => new THREE.Vector3(at.x + x * radius, at.y + y * radius, z * radius))))),
			...(tubes.length === 0 ? [] : tubes.map(({ from, to }) => new THREE.Vector3((from.x + to.x) / 2, (from.y + to.y) / 2, 0))),
			...plates.flatMap(({ x, y, width: wide, depth }) => [[-0.5, 0], [0.5, 0], [0, -0.5], [0, 0.5], [-0.4, -0.4], [0.4, -0.4], [-0.4, 0.4], [0.4, 0.4]].map(([right = 0, up = 0]) => new THREE.Vector3(x + right * wide * (width < 700 ? 0.88 : 1), y + up * depth, FLOOR))),
		];
		// Two people alone are not looked at from closer than a small network.
		const [xs, ys] = [balls.map(({ at }) => at.x), balls.map(({ at }) => at.y)];
		const [x, y] = [(Math.min(...xs) + Math.max(...xs)) / 2, (Math.min(...ys) + Math.max(...ys)) / 2];
		if (balls.length > 0 && !pillar) outline.push(new THREE.Vector3(x - NEAREST, y, 0), new THREE.Vector3(x + NEAREST, y, 0));
		const preset = this.preset === 'front' && (this.target?.standees.length ?? 0) > READ_FROM_ABOVE ? OVER_A_CROWD : DIRECTIONS[this.preset];
		return frameTable({ inside: outline, around: [] }, LENS_DEGREES, this.direction ?? preset, this.size(), window, room);
	}

	private frame(picture: Picture, glide: boolean): void {
		const shot = this.shot(picture);
		if (!shot || (this.directed && sameShot(shot, this.directed))) return;
		this.directed = shot;
		this.flight = { from: currentCameraShot(this.camera, this.controls.target), to: shot, startMs: performance.now(), durationMs: glide ? CAMERA_MS : 1 };
		this.invalidate();
	}

	/** A hand that only turned the picture gets all of it in view again; one that came closer or moved aside is left alone. */
	private readonly released = (): void => {
		const [before, now] = [this.held, currentCameraShot(this.camera, this.controls.target)];
		this.held = null;
		if (!before) return;
		const away = (shot: CameraShot): number => shot.position.distanceTo(shot.target);
		if (before.target.distanceTo(now.target) > 0.01 || Math.abs(away(before) - away(now)) > away(before) * 0.001) { this.byHand = true; this.events.hand(); return; }
		if (before.position.distanceTo(now.position) < 0.01) return;
		this.events.hand();
		if (this.byHand || !this.target) return;
		this.direction = now.position.clone().sub(now.target).normalize();
		this.directed = null;
		this.settle(true);
		this.frame(this.landed(this.target), true);
	};

	/** Picks the side the table is seen from; near a corner it stays with the one it had. */
	private settle(glide: boolean): void {
		if (!this.target) return;
		const { x, y } = this.direction ?? DIRECTIONS[this.preset];
		const quarters = Math.atan2(x, -y) / (Math.PI / 2);
		const off = ((((quarters - this.quarter + 2) % 4) + 4) % 4) - 2;
		if (Math.abs(off) > 0.3) this.quarter = (((this.quarter + Math.round(off * 2) / 2) % 4) + 4) % 4;
		const to = besideFrom(this.quarter, this.target.standees, this.target.narrow);
		if (JSON.stringify([...to]) === JSON.stringify([...(this.moves?.to ?? [])])) return;
		this.moves = { from: glide ? this.offsets() : to, to, startMs: performance.now() };
	}

	/** How far every network is moved at this moment. */
	private offsets(): ReadonlyMap<string, Spot> {
		if (!this.moves) return new Map();
		const { from, to, startMs } = this.moves;
		const share = Math.min(1, (performance.now() - startMs) / CAMERA_MS);
		const eased = share * share * (3 - 2 * share);
		return new Map([...to].map(([name, { x, y }]): [string, Spot] => { const was = from.get(name) ?? { x: 0, y: 0 }; return [name, { x: was.x + (x - was.x) * eased, y: was.y + (y - was.y) * eased }]; }));
	}

	private standing(scene: Scene, offsets = this.offsets()): Scene {
		if (offsets.size === 0) return scene;
		return { ...scene, turned: this.quarter !== 0, standees: scene.standees.map(standee => { const by = offsets.get(standee.network); return by ? { ...standee, spot: { x: standee.spot.x + by.x, y: standee.spot.y + by.y } } : standee; }) };
	}

	/** The picture everything is on its way to. */
	private landed(scene: Scene): Picture { return drawScene(this.standing(scene, this.moves?.to ?? new Map()), scene.replicas); }

	private draw(): void {
		if (this.target) this.pieces.show(drawScene(this.standing(this.target), this.shown), this.target.theme, this.target.reserves);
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
		const walking = this.moves !== null && now - this.moves.startMs < CAMERA_MS + 50;
		if (walking && this.target) { this.draw(); this.words.set(drawScene(this.standing(this.target), this.target.replicas)); }
		if (this.flight && advanceCameraTween(this.flight, now, this.camera, this.controls.target)) this.flight = null;
		if (this.turning !== 0 && !this.held && !this.flight) {
			const around = this.camera.position.clone().sub(this.controls.target).applyAxisAngle(TABLE_UP, (this.turning * Math.PI * 2) / 3600);
			this.direction = around.clone().normalize();
			this.settle(true);
			const shot = this.byHand || !this.target ? null : this.shot(drawScene(this.standing(this.target), this.shown));
			if (shot) { this.camera.position.copy(shot.position); this.controls.target.copy(shot.target); this.directed = shot; }
			else this.camera.position.copy(this.controls.target).add(around);
		}
		this.controls.update();
		this.camera.updateMatrixWorld();
		this.pieces.face(this.camera);
		this.words.place(this.camera, this.size(), this.window(), walking || this.flight !== null || this.held !== null || this.turning !== 0);
		this.composer.render();
		// For tests and screenshots: the picture stands still and its words are written.
		this.renderer.domElement.dataset['still'] = String(!(this.money || this.flight || walking) && this.target !== null);
		if (this.money || this.flight || walking || this.turning !== 0) this.invalidate();
	}

	private pointed(event: PointerEvent): Pointed {
		const rect = this.renderer.domElement.getBoundingClientRect();
		const ray = new THREE.Raycaster();
		ray.setFromCamera(new THREE.Vector2(((event.clientX - rect.left) / rect.width) * 2 - 1, 1 - ((event.clientY - rect.top) / rect.height) * 2), this.camera);
		return this.pieces.at(ray);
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
