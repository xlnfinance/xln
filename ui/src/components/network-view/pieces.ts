/** The things in the picture. Each is built once and then only told its numbers. */

import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/examples/jsm/geometries/RoundedBoxGeometry.js';
import { BALL, BELT, castMaterial, glassMaterial, KNOB, LOOKS, MOST_PARTS, RING, softSpot, solidMaterial, TUBE, tubeMaterial, type Theme } from './look';
import { BALL_RADIUS, COLUMN, type Ball, type Picture, type Plate, type Rail, type ReserveShape, type Tube } from './scene';
import { must } from './must';

export const FLOOR = -6.6;
const INGOTS = 12;
/** A cast bar: narrower at the top, with soft edges. */
const INGOT = ((): THREE.BufferGeometry => {
	const [long, wide, high, taper] = [4.4, 1.7, 1.05, 0.27];
	const bar = new RoundedBoxGeometry(long, wide, high, 3, 0.16);
	const at = must(bar.attributes['position'], 'position');
	for (let index = 0; index < at.count; index += 1) {
		const up = at.getZ(index) / high + 0.5;
		at.setXY(index, at.getX(index) * (1 - (up * taper * 2) / long), at.getY(index) * (1 - (up * taper * 2) / wide));
	}
	bar.computeVertexNormals();
	return bar;
})();
const DISC = new THREE.CircleGeometry(1, 96);
const FROM_ABOVE = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), -Math.PI / 2 + 0.42).multiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), 1.16));
const PICK = new THREE.MeshBasicMaterial();

const free = (object: THREE.Object3D): void => {
	object.traverse(child => { if (child instanceof THREE.Mesh) for (const material of [child.material].flat() as THREE.Material[]) if (material !== PICK) material.dispose(); });
	object.removeFromParent();
};
/** Only the pointer finds it. */
const pickable = (geometry: THREE.BufferGeometry, id: string): THREE.Mesh => {
	const mesh = new THREE.Mesh(geometry, PICK);
	mesh.visible = false;
	mesh.userData['pieceId'] = id;
	return mesh;
};

/** The numbers of a tube: where the glass ends, where each part of the money does, and its colour. */
type Filling = { half: number; radius: number; rim: number; /** How far it steps back, 0…1. */ dim: number; parts: ReadonlyArray<{ color: number | null; credit?: boolean; gap?: boolean; held: boolean; cut: boolean; from: number; to: number; run: readonly [number, number] }> };
const fill = (material: THREE.ShaderMaterial, { half, radius, rim, dim, parts }: Filling): void => {
	const { uHalf, uRadius, uCount, uDim, uRim, uEdge, uColor, uKind, uCut, uRun } = material.uniforms as Record<'uHalf' | 'uRadius' | 'uCount' | 'uDim', { value: number }>
		& Record<'uEdge' | 'uKind' | 'uCut' | 'uRun', { value: Float32Array }> & { uColor: { value: THREE.Color[] }; uRim: { value: THREE.Color } };
	if (parts.length > MOST_PARTS) throw new Error('NETWORK_VIEW_TUBE_PARTS');
	uHalf.value = half;
	uRadius.value = radius;
	uDim.value = dim;
	uRim.value.set(rim);
	uCount.value = parts.length;
	parts.forEach(({ color, credit, gap, held, cut, from, to, run }, index) => {
		uRun.value.set(run, index * 2);
		uEdge.value[index] = from;
		uEdge.value[index + 1] = to;
		uKind.value[index] = gap ? -1 : credit ? 3 : color === null ? 0 : held ? 2 : 1;
		uCut.value[index] = cut ? 1 : 0;
		if (color !== null) must(uColor.value[index], 'colour').set(color);
	});
};

/** A participant: glass, and in it the reserve as a ball, as a stack of ingots or as the level in a column. */
class BallPiece {
	readonly object = new THREE.Group();
	readonly pick: THREE.Mesh;
	private readonly reserve: { object: THREE.Object3D; show(share: number, radius: number, bars: number): void };
	private readonly spot: THREE.Mesh<THREE.PlaneGeometry, THREE.MeshBasicMaterial>;
	/** Everything round about a ball turns to the viewer: a circle from every side. */
	private readonly rings = new THREE.Group();
	private readonly marks = new THREE.Group();
	private readonly board = new THREE.Group();
	/** The glass and the ring, one wide: a hub grows with its accounts. */
	private readonly shells = new THREE.Group();
	private belt: THREE.Mesh | null = null;
	private readonly disc: THREE.Mesh<THREE.CircleGeometry, THREE.MeshBasicMaterial>;
	private seated = '[]';
	private marked = '[]';
	/** A column stands straight on the screen, wherever in the picture it is. */
	private upright: THREE.Object3D | null = null;
	/** A stack of ingots shows its long side. */
	private stacked: THREE.Object3D | null = null;

	constructor(ball: Ball, private readonly theme: Theme, shape: ReserveShape, spot: THREE.Texture) {
		const look = LOOKS[theme];
		this.reserve = shape === 'sphere' ? this.core() : shape === 'ingots' ? this.stack() : this.column();
		this.pick = pickable(BALL, ball.id);
		this.spot = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshBasicMaterial({ map: spot, transparent: true, depthWrite: false }));
		this.spot.position.z = -BALL_RADIUS[ball.look];
		this.disc = new THREE.Mesh(DISC, new THREE.MeshBasicMaterial({ color: look.edge, transparent: true, opacity: theme === 'dark' ? 0.34 : 0.2, depthWrite: false }));
		this.disc.position.z = -BALL_RADIUS.hub;
		this.object.add(this.disc, this.shells, this.spot, this.reserve.object, this.pick, this.rings);
		this.rings.add(this.marks, this.board);
		const glass = (size: number, x = 0, y = 0): void => {
			const shell = new THREE.Mesh(BALL, glassMaterial(look));
			shell.scale.setScalar(size);
			shell.position.set(x, y, 0);
			shell.renderOrder = x === 0 ? 2 : 1;
			this.shells.add(shell);
		};
		if (shape !== 'stick') glass(1);
		if (ball.look === 'hub') {
			const belt = new THREE.Mesh(BELT, solidMaterial(look.rim, 0.1));
			this.belt = belt;
			this.rings.add(belt);
		}
		if (ball.look === 'crowd') { glass(0.62, 0.95, 0.62); glass(0.52, -0.98, 0.5); }
	}

	update({ at, radius, ring: wide, disc, reserve, bars, marks, board }: Ball): void {
		this.shells.scale.setScalar(radius);
		this.belt?.scale.setScalar(wide);
		this.disc.visible = disc > 0;
		if (disc > 0) this.disc.scale.setScalar(disc);
		this.pick.scale.setScalar(radius * 1.1);
		this.object.position.set(at.x, at.y, 0);
		this.reserve.show(reserve, Math.min(radius, BALL_RADIUS.hub), bars);
		const { under, secured, ink } = LOOKS[this.theme];
		this.spot.scale.setScalar(radius * (under === 'light' ? 1.9 + Math.cbrt(reserve) * 0.9 : 3));
		this.spot.material.color.set(under === 'light' ? secured : ink);
		this.spot.material.opacity = under === 'light' ? 0.12 * Math.cbrt(reserve) : 0.14;
		this.seat(board, radius, marks.length > 0);
		if (JSON.stringify(marks) === this.marked) return;
		this.marked = JSON.stringify(marks);
		for (const ring of [...this.marks.children]) free(ring);
		marks.forEach((color, index) => {
			const ring = new THREE.Mesh(RING, new THREE.MeshBasicMaterial({ color }));
			// A ring at a distance is the sign of a hub: whoever else the step is about has a bright edge.
			ring.scale.setScalar(wide > radius ? wide + radius * 0.16 * (index + 1) : radius * (1.04 + 0.12 * index));
			this.marks.add(ring);
		});
	}

	/** The members of a board stand in a row over their company: bright with the newest state, hollow while behind. */
	private seat(board: readonly boolean[], radius: number, acting: boolean): void {
		if (JSON.stringify([acting, board]) === this.seated) return;
		this.seated = JSON.stringify([acting, board]);
		for (const member of [...this.board.children]) free(member);
		const look = LOOKS[this.theme];
		board.forEach((signed, index) => {
			const aside = (index - (board.length - 1) / 2) * 0.46;
			const member = new THREE.Mesh(BALL, signed ? solidMaterial(acting ? look.ink : look.rim, acting ? 0.1 : 0) : glassMaterial(look));
			member.scale.setScalar(radius * 0.16);
			member.position.set(aside * radius, radius * 1.36, 0);
			this.board.add(member);
		});
	}

	face(camera: THREE.Camera): void {
		// Every stack is seen from a little above, the same way wherever it stands.
		this.rings.quaternion.copy(camera.quaternion);
		// It turns to the eye itself, or stacks at the edges of the picture would lean.
		const [ahead, toStack] = [camera.getWorldDirection(new THREE.Vector3()), this.object.position.clone().sub(camera.position).normalize()];
		this.stacked?.quaternion.setFromUnitVectors(ahead, toStack).multiply(camera.quaternion).multiply(FROM_ABOVE);
		this.upright?.quaternion.setFromUnitVectors(new THREE.Vector3(1, 0, 0), new THREE.Vector3().setFromMatrixColumn(camera.matrixWorld, 1));
	}

	private core(): BallPiece['reserve'] {
		const { secured, glow } = LOOKS[this.theme];
		const object = new THREE.Mesh(BALL, solidMaterial(secured, glow));
		// Volume is money: eight times the reserve is a ball twice as wide.
		return { object, show: share => {
			object.visible = share > 0;
			// The same money is the same size in everybody's glass, a hub's too.
			object.scale.setScalar(Math.max(BALL_RADIUS.person * 0.9 * Math.cbrt(share), BALL_RADIUS.person * 0.08));
		} };
	}

	private stack(): BallPiece['reserve'] {
		const { secured } = LOOKS[this.theme];
		const object = new THREE.InstancedMesh(INGOT, castMaterial(secured), INGOTS);
		object.frustumCulled = false;
		this.stacked = object;
		return { object, show: (_, __, bars) => {
			// A part of a bar is a shorter bar.
			object.count = Math.min(INGOTS, Math.ceil(bars));
			// The full stack fits in the ball with its corners, and a bar is as large in everybody's.
			object.scale.setScalar((BALL_RADIUS.person * 0.9) / Math.hypot(2.2, 2.75, 2.3));
			// Each layer has one bar less than the one under it.
			let base = 1;
			while ((base * (base + 1)) / 2 < object.count) base += 1;
			const rows = Array.from({ length: base }, (_, layer) => base - layer).reduce<number[]>((kept, most) => [...kept, Math.min(most, object.count - kept.reduce((sum, bars) => sum + bars, 0))], []).filter(bars => bars > 0);
			const places = rows.flatMap((inRow, layer) => Array.from({ length: inRow }, (_, at) => ({ layer, place: at - (inRow - 1) / 2 })));
			const layers = rows.length;
			for (let index = 0; index < object.count; index += 1) {
				const { layer, place } = must(places[index], 'place');
				const long = Math.min(1, Math.max(0.12, bars - index));
				object.setMatrixAt(index, new THREE.Matrix4().compose(new THREE.Vector3((long - 1) * 2.2, place * 1.86, (layer - (layers - 1) / 2) * 1.18), new THREE.Quaternion(), new THREE.Vector3(long, 1, 1)));
			}
			object.instanceMatrix.needsUpdate = true;
		} };
	}

	private column(): BallPiece['reserve'] {
		const look = LOOKS[this.theme];
		const object = new THREE.Mesh(TUBE, tubeMaterial(look));
		this.upright = object;
		must(object.material.uniforms['uLiquid'], 'liquid').value = 1;
		object.frustumCulled = false;
		object.renderOrder = 2;
		return { object, show: (share, radius) => {
			const half = radius * 1.02;
			const level = share > 0 ? -half + Math.max(0.2, half * 2 * share) : -half - 1;
			fill(object.material, { half, radius: radius * COLUMN, rim: look.rim, dim: 0, parts: [{ color: look.secured, held: false, cut: false, from: -half - 1, to: level, run: [-half, half] }, { color: null, held: false, cut: false, from: level, to: half + 1, run: [-half, half] }] });
		} };
	}
}

/** Turns a group so that x runs from one ball to the other and z stays up. */
const lay = (object: THREE.Object3D, { from, to }: Pick<Tube, 'from' | 'to'>): void => {
	object.position.set(from.x, from.y, 0);
	object.rotation.z = Math.atan2(to.y - from.y, to.x - from.x);
};

class TubePiece {
	readonly object = new THREE.Group();
	readonly pick: THREE.Mesh;
	private readonly tube: THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial>;
	private readonly knob: THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial>;

	constructor(tube: Tube, private readonly theme: Theme) {
		const look = LOOKS[theme];
		this.pick = pickable(TUBE, tube.account);
		this.knob = new THREE.Mesh(KNOB, solidMaterial(look.knob, theme === 'dark' ? 0.02 : 0.05));
		this.tube = new THREE.Mesh(TUBE, tubeMaterial(look));
		this.tube.frustumCulled = false;
		this.tube.renderOrder = 3;
		this.object.add(this.tube, this.knob, this.pick);
	}

	update(tube: Tube): void {
		const look = LOOKS[this.theme];
		lay(this.object, tube);
		const { middle, aside, half, radius, parts, knob, disputed, debt, dim, marks } = tube;
		for (const mesh of [this.tube, this.pick]) mesh.position.set(middle, aside, 0);
		this.pick.scale.set(half / 2, radius * 1.5, radius * 1.5);
		this.knob.visible = knob !== null;
		this.knob.position.set(middle + (knob ?? 0), aside, 0);
		this.knob.scale.setScalar(radius * 1.32);
		// What the step is about, or a person points at, has a bright edge. What is in the glass keeps its colour.
		must(this.tube.material.uniforms['uLine'], 'line').value = disputed ? 1 : 0;
		must(this.tube.material.uniforms['uLit'], 'edge').value = marks.length > 0 && !disputed ? 1 : 0;
		fill(this.tube.material, {
			half, radius, dim: dim * look.fade, rim: disputed || (debt && parts.length === 1) ? look.debt : marks[0] === undefined ? look.rim : marks[0] === look.ink ? look.lit : marks[0],
			parts: parts.map(({ kind, held, from, to, cut, run }) => ({ held, from, to, cut, run, credit: kind === 'credit' && !held, gap: kind === 'gap', color: kind === 'empty' || kind === 'gap' ? null : debt ? look.debt : held ? look.hold : kind === 'credit' ? null : kind === 'collateral' ? look.secured : look.owed })),
		});
	}
}

/** One dash. */
class RailPiece {
	readonly object = new THREE.Group();
	private readonly dash: THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial>;
	constructor(rail: Rail, private readonly theme: Theme) {
		this.dash = new THREE.Mesh(TUBE, tubeMaterial(LOOKS[theme]));
		this.dash.frustumCulled = false;
		this.object.add(this.dash);
		this.update(rail);
	}
	update(rail: Rail): void {
		lay(this.object, rail);
		const color = LOOKS[this.theme].ring;
		const half = Math.max(rail.radius, (rail.end - rail.start) / 2);
		this.dash.position.set((rail.start + rail.end) / 2, rail.aside, 0);
		fill(this.dash.material, { half, radius: rail.radius, rim: color, dim: 0, parts: [{ color, held: false, cut: false, from: -half - 1, to: half + 1, run: [-half, half] }] });
	}
}

/** The ground of a network: a quiet field with a clean edge. */
const platePiece = ({ x, y, width, depth }: Plate, theme: Theme): THREE.Group => {
	const object = new THREE.Group();
	const soft = 0.6;
	const ground = new THREE.Mesh(new THREE.PlaneGeometry(width + soft * 2, depth + soft * 2), new THREE.ShaderMaterial({
		uniforms: { uColor: { value: new THREE.Color(LOOKS[theme].plate) }, uHalf: { value: new THREE.Vector2(width / 2, depth / 2) }, uCorner: { value: Math.min(36, width / 2, depth / 2) }, uAlpha: { value: theme === 'dark' ? 0.62 : 0.6 } },
		// It is painted before everything else: a wide ring leans through the ground and must not be veiled by it.
		blending: THREE.CustomBlending, blendSrcAlpha: THREE.OneFactor, blendDstAlpha: THREE.OneMinusSrcAlphaFactor, depthTest: false, depthWrite: false,
		vertexShader: 'varying vec2 vAt; void main() { vAt = position.xy; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
		fragmentShader: `uniform vec3 uColor; uniform vec2 uHalf; uniform float uCorner; uniform float uAlpha; varying vec2 vAt;
			void main() { vec2 q = abs(vAt) - uHalf + uCorner; float away = length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - uCorner; gl_FragColor = vec4(uColor, uAlpha * (1.0 - smoothstep(-${soft.toFixed(1)}, ${soft.toFixed(1)}, away))); }`,
	}));
	object.add(ground);
	object.position.set(x, y, FLOOR);
	object.renderOrder = -1;
	return object;
};

type Kept = { object: THREE.Object3D; update(spec: never): void };

/** Keeps every thing that stays, tells it its new numbers and frees what is gone. */
export class Pieces {
	readonly world = new THREE.Group();
	private readonly spot = softSpot();
	private readonly kept = new Map<string, Kept>();
	private plates: { key: string; objects: THREE.Group[] } = { key: '', objects: [] };
	private theme: Theme = 'dark';
	private shape: ReserveShape = 'sphere';

	show(picture: Picture, theme: Theme, shape: ReserveShape): void {
		if (theme !== this.theme || shape !== this.shape) this.clear();
		this.theme = theme;
		this.shape = shape;
		const wanted = new Set<string>();
		const keep = <Spec extends { id: string }>(kind: string, specs: readonly Spec[], make: (spec: Spec) => { object: THREE.Object3D; update(spec: Spec): void }): void => {
			for (const spec of specs) {
				const id = `${kind}:${spec.id}`;
				wanted.add(id);
				let piece = this.kept.get(id) as { object: THREE.Object3D; update(spec: Spec): void } | undefined;
				if (!piece) { piece = make(spec); this.kept.set(id, piece); this.world.add(piece.object); }
				piece.update(spec);
			}
		};
		keep('ball', picture.balls, ball => new BallPiece(ball, theme, shape, this.spot));
		keep('tube', picture.tubes, tube => new TubePiece(tube, theme));
		keep('rail', picture.rails, rail => new RailPiece(rail, theme));
		for (const [id, { object }] of this.kept) if (!wanted.has(id)) { free(object); this.kept.delete(id); }
		const key = JSON.stringify(picture.plates);
		if (key === this.plates.key) return;
		this.freePlates();
		this.plates = { key, objects: picture.plates.map(plate => platePiece(plate, theme)) };
		for (const object of this.plates.objects) this.world.add(object);
	}

	face(camera: THREE.Camera): void { for (const piece of this.kept.values()) if (piece instanceof BallPiece) piece.face(camera); }

	/** What the ray meets first; a ball before the end of its account. */
	at(ray: THREE.Raycaster): { kind: 'entity' | 'account'; id: string } | null {
		for (const [kind, Piece] of [['entity', BallPiece], ['account', TubePiece]] as const) {
			const targets = [...this.kept.values()].flatMap(piece => (piece instanceof Piece ? [piece.pick] : []));
			const id = ray.intersectObjects(targets, false)[0]?.object.userData['pieceId'] as string | undefined;
			if (id) return { kind, id };
		}
		return null;
	}

	dispose(): void { this.clear(); this.spot.dispose(); }

	private clear(): void {
		for (const { object } of this.kept.values()) free(object);
		this.kept.clear();
		this.freePlates();
	}
	private freePlates(): void {
		for (const object of this.plates.objects) { for (const child of object.children) (child as THREE.Mesh).geometry.dispose(); free(object); }
		this.plates = { key: '', objects: [] };
	}
}
