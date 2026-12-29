import type { GraphState, Vec3 } from './state';

export type Camera3D = Readonly<{
	yaw: number;
	pitch: number;
	distance: number;
}>;

export type ProjectedPoint = Readonly<{
	x: number;
	y: number;
	depth: number;
	scale: number;
}>;

export type Insets = Readonly<{
	left: number;
	top: number;
	right: number;
	bottom: number;
}>;

export type CameraPresetName = 'fit' | 'iso' | 'top' | 'side';

export type Bounds = Readonly<{
	center: Vec3;
	radius: number;
	points: readonly Vec3[];
}>;

export const LOWEST_PITCH = 0.06;
export const HIGHEST_PITCH = 1.42;

/** Compute a bounding box covering all discs, columns, and plane corners. */
export const computeBounds = (state: GraphState): Bounds => {
	const pts: Vec3[] = [];
	for (const plane of state.planes) {
		const hw = plane.width * 0.5;
		const hd = plane.depth * 0.5;
		pts.push(
			{ x: plane.x - hw, y: plane.y, z: plane.z - hd },
			{ x: plane.x + hw, y: plane.y, z: plane.z - hd },
			{ x: plane.x - hw, y: plane.y, z: plane.z + hd },
			{ x: plane.x + hw, y: plane.y, z: plane.z + hd },
		);
	}
	const planeY = new Map(state.planes.map((p, idx) => [idx, p.y]));
	for (const entity of state.entities) {
		const r = Math.max(0.25, entity.radius);
		const colHeight = Math.max(
			0,
			...entity.columns.map(c => c.segments.reduce((s, h) => s + h, 0)),
		);
		const floorY = planeY.get(entity.plane) ?? entity.pos.y - 0.85;
		pts.push(
			{ x: entity.pos.x - r, y: entity.pos.y + r * 0.8, z: entity.pos.z - r },
			{ x: entity.pos.x + r, y: entity.pos.y + r * 0.8, z: entity.pos.z + r },
			{ x: entity.pos.x, y: floorY + colHeight, z: entity.pos.z },
			{ x: entity.pos.x, y: floorY, z: entity.pos.z },
		);
	}
	if (pts.length === 0) return { center: { x: 0, y: 0, z: 0 }, radius: 4, points: [{ x: 0, y: 0, z: 0 }] };
	let minX = Infinity;
	let maxX = -Infinity;
	let minY = Infinity;
	let maxY = -Infinity;
	let minZ = Infinity;
	let maxZ = -Infinity;
	for (const p of pts) {
		if (p.x < minX) minX = p.x;
		if (p.x > maxX) maxX = p.x;
		if (p.y < minY) minY = p.y;
		if (p.y > maxY) maxY = p.y;
		if (p.z < minZ) minZ = p.z;
		if (p.z > maxZ) maxZ = p.z;
	}
	const center = { x: (minX + maxX) * 0.5, y: (minY + maxY) * 0.5, z: (minZ + maxZ) * 0.5 };
	const radius = Math.max(2, Math.hypot(maxX - minX, maxY - minY, maxZ - minZ) * 0.5);
	return { center, radius, points: pts };
};

export const zoomLimitsFor = (radius: number): { min: number; max: number } => ({
	min: Math.max(2.2, radius * 0.55),
	max: Math.max(24, radius * 6.5),
});

export const presetAngles = (preset: CameraPresetName): Pick<Camera3D, 'yaw' | 'pitch'> => {
	switch (preset) {
		case 'iso':
			return { yaw: -0.58, pitch: 0.48 };
		case 'top':
			return { yaw: 0, pitch: 1.38 };
		case 'side':
			return { yaw: 0, pitch: 0.08 };
		case 'fit':
		default:
			return { yaw: -0.34, pitch: 0.5 };
	}
};

export const fitCameraDistance = (
	bounds: Bounds,
	angles: Pick<Camera3D, 'yaw' | 'pitch'>,
	width: number,
	height: number,
	insets: Insets,
	pad = 36,
): number => {
	const freeW = Math.max(120, width - insets.left - insets.right);
	const freeH = Math.max(120, height - insets.top - insets.bottom);
	const halfW = Math.max(40, freeW * 0.5 - pad);
	const halfH = Math.max(40, freeH * 0.5 - pad);
	const fov = Math.min(freeW, freeH) * 0.96;
	const cosY = Math.cos(angles.yaw);
	const sinY = Math.sin(angles.yaw);
	const cosP = Math.cos(angles.pitch);
	const sinP = Math.sin(angles.pitch);
	const limits = zoomLimitsFor(bounds.radius);

	let required = limits.min;
	for (const p of bounds.points) {
		const dx = p.x - bounds.center.x;
		const dy = p.y - bounds.center.y;
		const dz = p.z - bounds.center.z;
		const rx = dx * cosY - dz * sinY;
		const rz = dx * sinY + dz * cosY;
		const ry = dy * cosP - rz * sinP;
		const k = -(dy * sinP + rz * cosP);
		const distX = (Math.abs(rx) * fov) / halfW - k;
		const distY = (Math.abs(ry) * fov) / halfH - k;
		required = Math.max(required, distX, distY);
	}
	return Math.max(limits.min, Math.min(limits.max, required));
};

export const projectPoint = (
	point: Vec3,
	camera: Camera3D,
	target: Vec3,
	width: number,
	height: number,
	insets: Insets,
	pan: { x: number; y: number } = { x: 0, y: 0 },
): ProjectedPoint => {
	const freeW = Math.max(120, width - insets.left - insets.right);
	const freeH = Math.max(120, height - insets.top - insets.bottom);
	const cx = insets.left + freeW * 0.5 + pan.x;
	const cy = insets.top + freeH * 0.5 + pan.y;
	const fov = Math.min(freeW, freeH) * 0.96;

	const cosY = Math.cos(camera.yaw);
	const sinY = Math.sin(camera.yaw);
	const cosP = Math.cos(camera.pitch);
	const sinP = Math.sin(camera.pitch);

	const dx = point.x - target.x;
	const dy = point.y - target.y;
	const dz = point.z - target.z;
	const rx = dx * cosY - dz * sinY;
	const rz = dx * sinY + dz * cosY;
	const ry = dy * cosP - rz * sinP;
	// Camera sits on the +Z (yaw=0, pitch=0) side looking toward `target`, so larger forward dot is closer (smaller depth).
	const depth = camera.distance - (dy * sinP + rz * cosP);
	const safeDepth = Math.max(0.4, depth);
	const scale = fov / safeDepth;
	return {
		x: cx + rx * scale,
		y: cy - ry * scale,
		depth: safeDepth,
		scale,
	};
};
