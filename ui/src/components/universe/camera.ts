import type { CameraState, EntityNode, JurisdictionId, ProjectedPoint, Selection, UniverseState, Vec3 } from './types';

export const DEFAULT_CAMERA: CameraState = {
	yaw: -0.44,
	pitch: 0.48,
	distance: 13.8,
	target: { x: 0, y: -0.75, z: 0 },
	velYaw: 0,
	velPitch: 0,
	velZoom: 0,
	fov: 42,
};

export function entityElevation(jurisdiction: JurisdictionId): number {
	return jurisdiction === 'ethereum' ? 0.28 : -0.34;
}

export function jPlaneElevation(jurisdiction: JurisdictionId): number {
	return jurisdiction === 'ethereum' ? -1.75 : -2.65;
}

export function entityWorldPos(entity: EntityNode): Vec3 {
	return { x: entity.x, y: entityElevation(entity.jurisdiction), z: entity.z };
}

export function createCamera(): CameraState {
	return {
		...DEFAULT_CAMERA,
		target: { ...DEFAULT_CAMERA.target },
	};
}

type CameraBasis = {
	readonly eye: Vec3;
	readonly right: Vec3;
	readonly up: Vec3;
	readonly forward: Vec3;
	readonly focal: number;
};

function computeBasis(cam: CameraState, height: number): CameraBasis {
	const cosP = Math.cos(cam.pitch);
	const sinP = Math.sin(cam.pitch);
	const cosY = Math.cos(cam.yaw);
	const sinY = Math.sin(cam.yaw);

	const eye: Vec3 = {
		x: cam.target.x + cam.distance * cosP * sinY,
		y: cam.target.y + cam.distance * sinP,
		z: cam.target.z + cam.distance * cosP * cosY,
	};
	const fx = cam.target.x - eye.x;
	const fy = cam.target.y - eye.y;
	const fz = cam.target.z - eye.z;
	const fLen = Math.hypot(fx, fy, fz) || 1;
	const forward: Vec3 = { x: fx / fLen, y: fy / fLen, z: fz / fLen };

	// right = normalize(cross(forward, worldUp(0,1,0)))
	const rx = -forward.z;
	const rz = forward.x;
	const rLen = Math.hypot(rx, rz) || 1;
	const right: Vec3 = { x: rx / rLen, y: 0, z: rz / rLen };

	// up = cross(right, forward)
	const up: Vec3 = {
		x: right.y * forward.z - right.z * forward.y,
		y: right.z * forward.x - right.x * forward.z,
		z: right.x * forward.y - right.y * forward.x,
	};

	const halfFovRad = ((cam.fov * Math.PI) / 180) * 0.5;
	const focal = (height * 0.5) / Math.tan(halfFovRad);
	return { eye, right, up, forward, focal };
}

export function projectPoint(world: Vec3, cam: CameraState, width: number, height: number): ProjectedPoint {
	const b = computeBasis(cam, height);
	const dx = world.x - b.eye.x;
	const dy = world.y - b.eye.y;
	const dz = world.z - b.eye.z;

	const cx = dx * b.right.x + dy * b.right.y + dz * b.right.z;
	const cy = dx * b.up.x + dy * b.up.y + dz * b.up.z;
	const depth = dx * b.forward.x + dy * b.forward.y + dz * b.forward.z;

	if (depth <= 0.25) {
		return { x: width * 0.5, y: height * 0.5, depth, scale: 0, visible: false };
	}
	const scale = b.focal / depth;
	return {
		x: width * 0.5 + cx * scale,
		y: height * 0.5 - cy * scale,
		depth,
		scale,
		visible: true,
	};
}

/** Intersects a screen pointer ray with the horizontal plane `y = planeY`. */
export function screenToPlane(
	sx: number,
	sy: number,
	planeY: number,
	cam: CameraState,
	width: number,
	height: number,
): Vec3 | null {
	const b = computeBasis(cam, height);
	const nx = (sx - width * 0.5) / b.focal;
	const ny = (height * 0.5 - sy) / b.focal;

	const dirX = b.forward.x + nx * b.right.x + ny * b.up.x;
	const dirY = b.forward.y + nx * b.right.y + ny * b.up.y;
	const dirZ = b.forward.z + nx * b.right.z + ny * b.up.z;

	if (Math.abs(dirY) < 1e-4) return null;
	const t = (planeY - b.eye.y) / dirY;
	if (t <= 0 || t > 80) return null;

	const clamp = (v: number, lim: number): number => Math.max(-lim, Math.min(lim, v));
	return {
		x: clamp(b.eye.x + dirX * t, 5.4),
		y: planeY,
		z: clamp(b.eye.z + dirZ * t, 4.0),
	};
}

export function stepCameraInertia(cam: CameraState, dtSec: number, autoDrift: boolean): void {
	const dt = Math.min(0.05, Math.max(0, dtSec));
	const damp = Math.exp(-7.5 * dt);
	cam.yaw += cam.velYaw * dt;
	cam.pitch = Math.max(0.14, Math.min(1.32, cam.pitch + cam.velPitch * dt));
	cam.distance = Math.max(6.2, Math.min(26, cam.distance + cam.velZoom * dt));
	cam.velYaw *= damp;
	cam.velPitch *= damp;
	cam.velZoom *= damp;
	if (Math.abs(cam.velYaw) < 1e-4) cam.velYaw = 0;
	if (Math.abs(cam.velPitch) < 1e-4) cam.velPitch = 0;
	if (Math.abs(cam.velZoom) < 1e-4) cam.velZoom = 0;
	if (autoDrift && cam.velYaw === 0) {
		cam.yaw += 0.055 * dt;
	}
}

function distToSegment(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
	const abx = bx - ax;
	const aby = by - ay;
	const lenSq = abx * abx + aby * aby;
	if (lenSq < 1e-4) return Math.hypot(px - ax, py - ay);
	const t = Math.max(0, Math.min(1, ((px - ax) * abx + (py - ay) * aby) / lenSq));
	return Math.hypot(px - (ax + abx * t), py - (ay + aby * t));
}

export function hitTestScene(
	sx: number,
	sy: number,
	state: UniverseState,
	cam: CameraState,
	width: number,
	height: number,
): Selection {
	let bestEntity: { id: string; depth: number } | null = null;
	const posMap = new Map<string, ProjectedPoint>();

	for (const entity of state.entities) {
		const p = projectPoint(entityWorldPos(entity), cam, width, height);
		posMap.set(entity.id, p);
		if (!p.visible) continue;
		const hitRadius = Math.max(22, (entity.role === 'hub' ? 0.56 : 0.44) * p.scale);
		const d = Math.hypot(sx - p.x, sy - p.y);
		if (d <= hitRadius && (!bestEntity || p.depth < bestEntity.depth)) {
			bestEntity = { id: entity.id, depth: p.depth };
		}
	}
	if (bestEntity) return { kind: 'entity', id: bestEntity.id };

	let bestEdge: { id: string; dist: number } | null = null;
	for (const edge of state.accounts) {
		const a = posMap.get(edge.leftId);
		const b = posMap.get(edge.rightId);
		if (!a || !b || !a.visible || !b.visible) continue;
		const dist = distToSegment(sx, sy, a.x, a.y, b.x, b.y);
		if (dist <= 16 && (!bestEdge || dist < bestEdge.dist)) {
			bestEdge = { id: edge.id, dist };
		}
	}
	return bestEdge ? { kind: 'account', id: bestEdge.id } : null;
}
