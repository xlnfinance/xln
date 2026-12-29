import type { GraphState, Vec3 } from './state';

export type Quat = Readonly<{
	x: number;
	y: number;
	z: number;
	w: number;
}>;

export type Camera3D = Readonly<{
	yaw: number;
	pitch: number;
	distance: number;
	/** Optional full 3-axis orientation (prevents gimbal lock and pitch clamping). */
	q?: Quat;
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

export const quatNormalize = (q: Quat): Quat => {
	const len = Math.hypot(q.x, q.y, q.z, q.w);
	if (len < 1e-12) return { x: 0, y: 0, z: 0, w: 1 };
	return { x: q.x / len, y: q.y / len, z: q.z / len, w: q.w / len };
};

export const quatMul = (a: Quat, b: Quat): Quat => ({
	x: a.w * b.x + a.x * b.w + a.y * b.z - a.z * b.y,
	y: a.w * b.y - a.x * b.z + a.y * b.w + a.z * b.x,
	z: a.w * b.z + a.x * b.y - a.y * b.x + a.z * b.w,
	w: a.w * b.w - a.x * b.x - a.y * b.y - a.z * b.z,
});

export const quatFromAxisAngle = (axis: Vec3, angleRad: number): Quat => {
	const len = Math.hypot(axis.x, axis.y, axis.z);
	if (len < 1e-12 || Math.abs(angleRad) < 1e-12) return { x: 0, y: 0, z: 0, w: 1 };
	const half = angleRad * 0.5;
	const s = Math.sin(half) / len;
	return { x: axis.x * s, y: axis.y * s, z: axis.z * s, w: Math.cos(half) };
};

export const quatFromYawPitch = (yaw: number, pitch: number): Quat => {
	const qY: Quat = { x: 0, y: Math.sin(yaw * 0.5), z: 0, w: Math.cos(yaw * 0.5) };
	const qX: Quat = { x: -Math.sin(pitch * 0.5), y: 0, z: 0, w: Math.cos(pitch * 0.5) };
	return quatNormalize(quatMul(qY, qX));
};

export const quatRotateVec = (q: Quat, v: Vec3): Vec3 => {
	const tx = 2 * (q.y * v.z - q.z * v.y);
	const ty = 2 * (q.z * v.x - q.x * v.z);
	const tz = 2 * (q.x * v.y - q.y * v.x);
	return {
		x: v.x + q.w * tx + (q.y * tz - q.z * ty),
		y: v.y + q.w * ty + (q.z * tx - q.x * tz),
		z: v.z + q.w * tz + (q.x * ty - q.y * tx),
	};
};

export const quatBasis = (q: Quat): { right: Vec3; up: Vec3; back: Vec3 } => ({
	right: quatRotateVec(q, { x: 1, y: 0, z: 0 }),
	up: quatRotateVec(q, { x: 0, y: 1, z: 0 }),
	back: quatRotateVec(q, { x: 0, y: 0, z: 1 }),
});

export const quatSlerp = (a: Quat, b: Quat, t: number): Quat => {
	let dot = a.x * b.x + a.y * b.y + a.z * b.z + a.w * b.w;
	let bx = b.x;
	let by = b.y;
	let bz = b.z;
	let bw = b.w;
	if (dot < 0) {
		dot = -dot;
		bx = -bx;
		by = -by;
		bz = -bz;
		bw = -bw;
	}
	if (dot > 0.9995) {
		return quatNormalize({
			x: a.x + (bx - a.x) * t,
			y: a.y + (by - a.y) * t,
			z: a.z + (bz - a.z) * t,
			w: a.w + (bw - a.w) * t,
		});
	}
	const theta0 = Math.acos(Math.min(1, dot));
	const theta = theta0 * t;
	const sin0 = Math.sin(theta0);
	const s0 = Math.cos(theta) - (dot * Math.sin(theta)) / sin0;
	const s1 = Math.sin(theta) / sin0;
	return quatNormalize({
		x: a.x * s0 + bx * s1,
		y: a.y * s0 + by * s1,
		z: a.z * s0 + bz * s1,
		w: a.w * s0 + bw * s1,
	});
};

export const quatAngle = (a: Quat, b: Quat): number => {
	const dot = Math.abs(a.x * b.x + a.y * b.y + a.z * b.z + a.w * b.w);
	return 2 * Math.acos(Math.min(1, dot));
};

export const cameraQuat = (cam: Pick<Camera3D, 'yaw' | 'pitch' | 'q'>): Quat =>
	cam.q ? quatNormalize(cam.q) : quatFromYawPitch(cam.yaw, cam.pitch);

export const cameraPosition = (target: Vec3, cam: Camera3D): Vec3 => {
	const { back } = quatBasis(cameraQuat(cam));
	return {
		x: target.x + back.x * cam.distance,
		y: target.y + back.y * cam.distance,
		z: target.z + back.z * cam.distance,
	};
};

/** Shoemake arcball projection combining a sphere near center with a hyperbolic sheet at the rim for natural Z roll. */
export const trackballPoint = (
	localX: number,
	localY: number,
	centerX: number,
	centerY: number,
	radius: number,
): Vec3 => {
	const r = Math.max(1, radius);
	const nx = (localX - centerX) / r;
	const ny = -(localY - centerY) / r;
	const d2 = nx * nx + ny * ny;
	const nz = d2 <= 0.5 ? Math.sqrt(1 - d2) : 0.5 / Math.sqrt(d2);
	const len = Math.hypot(nx, ny, nz);
	return { x: nx / len, y: ny / len, z: nz / len };
};

/** Camera-local rotation axis & angle that rolls the scene with the pointer (`v1 × v0`). */
export const trackballDelta = (
	v0: Vec3,
	v1: Vec3,
	sensitivity = 1.65,
): { axis: Vec3; angle: number } | null => {
	const ax = v1.y * v0.z - v1.z * v0.y;
	const ay = v1.z * v0.x - v1.x * v0.z;
	const az = v1.x * v0.y - v1.y * v0.x;
	const sinLen = Math.hypot(ax, ay, az);
	if (sinLen < 1e-6) return null;
	const dot = v0.x * v1.x + v0.y * v1.y + v0.z * v1.z;
	const angle = Math.atan2(sinLen, dot) * sensitivity;
	return {
		axis: { x: ax / sinLen, y: ay / sinLen, z: az / sinLen },
		angle,
	};
};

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

export const freeRect = (
	width: number,
	height: number,
	insets: Insets,
): { freeW: number; freeH: number; cx: number; cy: number } => {
	const freeW = Math.max(120, width - insets.left - insets.right);
	const freeH = Math.max(120, height - insets.top - insets.bottom);
	return { freeW, freeH, cx: insets.left + freeW * 0.5, cy: insets.top + freeH * 0.5 };
};

export const fitCameraDistance = (
	bounds: Bounds,
	angles: Pick<Camera3D, 'yaw' | 'pitch' | 'q'>,
	width: number,
	height: number,
	insets: Insets,
	pad = 36,
): number => {
	const { freeW, freeH } = freeRect(width, height, insets);
	const halfW = Math.max(40, freeW * 0.5 - pad);
	const halfH = Math.max(40, freeH * 0.5 - pad);
	const fov = Math.min(freeW, freeH) * 0.96;
	const { right, up, back } = quatBasis(cameraQuat(angles));
	const limits = zoomLimitsFor(bounds.radius);

	let required = limits.min;
	for (const p of bounds.points) {
		const dx = p.x - bounds.center.x;
		const dy = p.y - bounds.center.y;
		const dz = p.z - bounds.center.z;
		const rx = dx * right.x + dy * right.y + dz * right.z;
		const ry = dx * up.x + dy * up.y + dz * up.z;
		const k = -(dx * back.x + dy * back.y + dz * back.z);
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
	const { freeW, freeH, cx: baseCx, cy: baseCy } = freeRect(width, height, insets);
	const cx = baseCx + pan.x;
	const cy = baseCy + pan.y;
	const fov = Math.min(freeW, freeH) * 0.96;
	const { right, up, back } = quatBasis(cameraQuat(camera));

	const dx = point.x - target.x;
	const dy = point.y - target.y;
	const dz = point.z - target.z;
	const rx = dx * right.x + dy * right.y + dz * right.z;
	const ry = dx * up.x + dy * up.y + dz * up.z;
	// Camera sits along +back relative to `target`, so larger dot(d, back) is closer (smaller depth).
	const depth = camera.distance - (dx * back.x + dy * back.y + dz * back.z);
	const safeDepth = Math.max(0.4, depth);
	const scale = fov / safeDepth;
	return {
		x: cx + rx * scale,
		y: cy - ry * scale,
		depth: safeDepth,
		scale,
	};
};
