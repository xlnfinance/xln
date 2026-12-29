/** Colours and materials of the network view. Only money has a colour; everything else is glass, light and ink. */

import * as THREE from 'three';

type Look = {
	/** Middle and edge of the room. */
	room: readonly [string, string];
	plate: number; edge: number; rim: number; /** The rim of what the step is about. */ lit: number; knob: number; ink: number; ring: number;
	secured: number; owed: number; hold: number; debt: number; warn: number;
	/** How much a surface shines by itself. */
	glow: number;
	/** How much of the empty glass itself is seen. */
	glass: number;
	/** What lies under a ball: light of its money in the dark, a shadow by day. */
	under: 'light' | 'shadow'; /** How far what the step is not about steps back into the room. */ fade: number;
};

export const LOOKS = {
	dark: {
		room: ['#10151f', '#05070b'], plate: 0x161c28, edge: 0x35415a, rim: 0xa9c0ea, lit: 0xdbe7ff, knob: 0xe4eaf6, ink: 0xffffff, ring: 0x8ea3c8,
		secured: 0x17c97f, owed: 0xf7a428, hold: 0x58aeff, debt: 0xff4a4d, warn: 0xffc24a, glow: 0.3, glass: 0.075, under: 'light', fade: 0.42,
	},
	light: {
		room: ['#ffffff', '#e9edf3'], plate: 0xdfe6f2, edge: 0x7f93b5, rim: 0x1a3468, lit: 0x24365c, knob: 0x141821, ink: 0x141821, ring: 0x51658c,
		secured: 0x0cb870, owed: 0xf08c00, hold: 0x1f7ae8, debt: 0xe83a3e, warn: 0xd98a00, glow: 0.3, glass: 0.24, under: 'shadow', fade: 0.2,
	},
} as const satisfies Record<string, Look>;
export type Theme = keyof typeof LOOKS;

/** The light belongs to the camera, so a surface reads the same from every side. */
const STUDIO = /* glsl */ `
	float rimOf(vec3 n, vec3 v) { return pow(1.0 - clamp(dot(n, v), 0.0, 1.0), 2.4); }
	// The same for a tube: at a slant its whole wall leans away, and only its two sides and its ends are an edge.
	float sideOf(vec3 n, vec3 v, vec3 axis) {
		float level = max(length(v - axis * dot(v, axis)), 0.05);
		return pow(1.0 - clamp(dot(n, v) / mix(level, 1.0, smoothstep(0.0, 0.7, abs(dot(n, axis)))), 0.0, 1.0), 2.4);
	}
	float windowOf(vec3 n, vec3 v) {
		vec3 r = reflect(-v, n);
		float up = smoothstep(0.55, 1.0, dot(r, normalize(vec3(-0.35, 0.86, 0.38))));
		return up * up;
	}
	// n: the surface as it is; s: as the lamps see it.
	vec3 filled(vec3 color, vec3 n, vec3 s, vec3 v, float glow) {
		float day = 0.5 + 0.5 * dot(s, normalize(vec3(-0.3, 0.8, 0.55)));
		return color * (0.3 + 0.62 * day + glow * (0.35 + 0.65 * dot(s, v))) + vec3(1.0) * (windowOf(s, v) * 0.34 + rimOf(n, v) * 0.1);
	}
	vec4 hollow(vec3 rim, float glass, vec3 n, vec3 s, vec3 v) {
		float edge = rimOf(n, v);
		float light = windowOf(s, v);
		return vec4(rim * (0.55 + edge * 0.75) + light * 0.3, clamp(glass + edge * 0.8 + light * 0.22, 0.0, 1.0));
	}
`;
const VARYINGS = /* glsl */ `varying vec3 vNormalV; varying vec3 vToEye;`;
const FACING = /* glsl */ `vec3 n = normalize(vNormalV); vec3 v = normalize(vToEye);`;

const roundVertex = /* glsl */ `
	${VARYINGS}
	void main() {
		#ifdef USE_INSTANCING
			vec4 at = modelViewMatrix * instanceMatrix * vec4(position, 1.0);
			vNormalV = normalMatrix * mat3(instanceMatrix) * normal;
		#else
			vec4 at = modelViewMatrix * vec4(position, 1.0);
			vNormalV = normalMatrix * normal;
		#endif
		vToEye = -at.xyz;
		gl_Position = projectionMatrix * at;
	}
`;

/** Something that is there: money, or a mark of ink. */
export const solidMaterial = (color: number, glow: number): THREE.ShaderMaterial => new THREE.ShaderMaterial({
	uniforms: { uColor: { value: new THREE.Color(color) }, uGlow: { value: glow } },
	vertexShader: roundVertex,
	fragmentShader: `uniform vec3 uColor; uniform float uGlow; ${VARYINGS} ${STUDIO}
		void main() { ${FACING} gl_FragColor = vec4(filled(uColor, n, n, v, uGlow), 1.0); }`,
});

/** Cast metal: each face of a bar has its own light, and its edges shine. */
export const castMaterial = (color: number): THREE.ShaderMaterial => new THREE.ShaderMaterial({
	uniforms: { uColor: { value: new THREE.Color(color) } },
	vertexShader: roundVertex,
	fragmentShader: `uniform vec3 uColor; ${VARYINGS} ${STUDIO}
		void main() {
			${FACING}
			float up = clamp(dot(n, normalize(vec3(-0.15, 0.9, 0.42))), 0.0, 1.0);
			float side = clamp(dot(n, normalize(vec3(-0.85, 0.1, 0.5))), 0.0, 1.0);
			vec3 metal = uColor * (0.16 + 0.95 * up * up + 0.42 * side * side);
			float edge = clamp(length(fwidth(n)) * 1.6, 0.0, 1.0);
			gl_FragColor = vec4(metal + mix(uColor, vec3(1.0), 0.6) * (0.3 * pow(up, 10.0) + 0.35 * edge * (0.3 + up)), 1.0);
		}`,
});

export const glassMaterial = ({ rim, glass }: Look): THREE.ShaderMaterial => new THREE.ShaderMaterial({
	uniforms: { uRim: { value: new THREE.Color(rim) }, uGlass: { value: glass } },
	vertexShader: roundVertex, transparent: true, depthWrite: false,
	fragmentShader: `uniform vec3 uRim; uniform float uGlass; ${VARYINGS} ${STUDIO} void main() { ${FACING} gl_FragColor = hollow(uRim, uGlass, n, n, v); }`,
});

export const MOST_PARTS = 13;

/**
 * One account in one currency: a glass tube with coloured money in it. The ends stay round at any length,
 * and the borders between the parts are numbers, so money moves without building anything again.
 */
export const tubeMaterial = ({ glass, glow, room, rim }: Look): THREE.ShaderMaterial => new THREE.ShaderMaterial({
	uniforms: {
		uHalf: { value: 1 }, uRadius: { value: 1 }, uCount: { value: 0 }, uGlow: { value: glow }, uGlass: { value: glass }, uLine: { value: 0 }, uLit: { value: 0 }, uLiquid: { value: 0 }, uDim: { value: 0 }, uFar: { value: new THREE.Color(room[1]) }, uRim: { value: new THREE.Color() }, uBody: { value: new THREE.Color(rim) },
		uEdge: { value: new Float32Array(MOST_PARTS + 1) }, uColor: { value: Array.from({ length: MOST_PARTS }, () => new THREE.Color()) },
		/** 0 empty glass, 1 money, 2 money on hold, 3 unused credit. */
		uKind: { value: new Float32Array(MOST_PARTS) }, uCut: { value: new Float32Array(MOST_PARTS) }, uRun: { value: new Float32Array(MOST_PARTS * 2) },
	},
	transparent: true,
	vertexShader: /* glsl */ `
		uniform float uHalf; uniform float uRadius; varying float vAlong; varying float vTurn; varying vec3 vAxis; ${VARYINGS}
		void main() {
			vAxis = normalMatrix * vec3(1.0, 0.0, 0.0);
			float body = max(uHalf - uRadius, 0.0);
			float side = sign(position.x);
			float x = abs(position.x) >= 1.0 ? side * (body + (abs(position.x) - 1.0) * uRadius) : position.x * body;
			vAlong = x;
			vTurn = atan(position.z, position.y);
			vec4 at = modelViewMatrix * vec4(x, position.yz * uRadius, 1.0);
			vNormalV = normalMatrix * normal;
			vToEye = -at.xyz;
			gl_Position = projectionMatrix * at;
		}
	`,
	fragmentShader: /* glsl */ `
		uniform float uRadius; uniform int uCount; uniform float uGlow; uniform float uDim; uniform vec3 uFar; uniform vec3 uRim; uniform vec3 uBody; uniform float uGlass; uniform float uLine; uniform float uLit; uniform float uLiquid;
		uniform float uEdge[${MOST_PARTS + 1}]; uniform vec3 uColor[${MOST_PARTS}]; uniform float uKind[${MOST_PARTS}]; uniform float uCut[${MOST_PARTS}]; uniform vec2 uRun[${MOST_PARTS}];
		varying float vAlong; varying float vTurn; varying vec3 vAxis; ${VARYINGS} ${STUDIO}
		void main() {
			${FACING}
			// A colour of its own is an outline: the glass inside stays empty.
			vec3 axis = normalize(vAxis);
			float outline = sideOf(n, v, axis);
			vec3 body = mix(uBody, uRim, smoothstep(0.03, 0.3, outline));
			// The lamps run on over the round ends: a highlight that stops short would look like a second, smaller piece.
			vec3 s = normalize(n - axis * dot(n, axis) * 0.8);
			vec4 glass = hollow(body, uGlass, n, s, v);
			glass.a *= 0.8;
			// Two ends apart: outside of them there is no glass.
			for (int i = 0; i < ${MOST_PARTS}; i++) if (i < uCount && uKind[i] < -0.5) glass.a = 0.0;
			vec4 shown = glass;
			// How far from the axis this point is seen, in radii: with it a flat cut becomes a round end.
			float across = dot(n, normalize(cross(vAxis, v)));
			for (int i = 0; i < ${MOST_PARTS}; i++) {
				if (i >= uCount) break;
				if (vAlong < uEdge[i] || vAlong > uEdge[i + 1]) continue;
				float bend = max(min(uRadius, (uRun[i].y - uRun[i].x) * 0.5), 0.001);
				float past = max(max(uRun[i].x + bend - vAlong, vAlong - uRun[i].y + bend) / bend, 0.0);
				float beyond = past * past + across * across * step(0.0001, past);
				if (uKind[i] < -0.5) {
					// Only the axis is left between the two ends.
					shown = vec4(uBody, 0.55 * (1.0 - smoothstep(0.05, 0.12, abs(across))));
				} else if (uKind[i] > 2.5) {
					// Credit nobody uses yet: fuller glass, with an end of its own.
					shown = hollow(body, uGlass * 1.6 + 0.17, n, s, v);
					shown = mix(shown, vec4(uBody, 0.85), 0.7 * smoothstep(0.72, 0.94, beyond));
				} else if (uKind[i] > 0.5) {
					vec3 color = uColor[i];
					if (uKind[i] > 1.5) color = mix(color, vec3(1.0), 0.32 * smoothstep(0.42, 0.5, abs(fract(vAlong / uRadius * 0.8 + vTurn * 0.159) - 0.5) * 2.0 - 0.1));
					shown = vec4(filled(color, n, s, v, uGlow) + uRim * rimOf(n, v) * 0.25, 1.0);
					// A dispute runs round the money as well.
					float edge = outline;
					shown.rgb = mix(shown.rgb * (1.0 - uLine * 0.85 * smoothstep(0.02, 0.05, edge)), uRim, uLine * smoothstep(0.2, 0.3, edge));
				}
				shown = mix(shown, glass, smoothstep(0.98, 1.06, beyond));
				if (uCut[i] > 0.5) {
					// Two clean cuts straight across the middle: the part is longer than it is drawn.
					float seam = vAlong - (uEdge[i] + uEdge[i + 1]) * 0.5;
					if (abs(abs(seam) - uRadius * 0.4) < uRadius * 0.15) discard;
				}
			}
			if (uLiquid > 0.5) {
				// Money poured into a column has a surface of its own, seen a little from above.
				float dip = uRadius * 0.22 * sqrt(max(1.0 - across * across, 0.0));
				float over = vAlong - uEdge[1];
				vec3 poured = filled(uColor[0], n, s, v, uGlow);
				float soft = fwidth(over);
				vec4 top = vec4(mix(uColor[0], vec3(1.0), 0.3 + 0.16 * across + 0.3 * smoothstep(dip - uRadius * 0.07, dip, abs(over))), 1.0);
				shown = mix(mix(vec4(poured, 1.0), top, smoothstep(-dip - soft, -dip + soft, over)), glass, smoothstep(dip - soft, dip + soft, over));
				if (uKind[0] < 0.5 || uEdge[1] < uEdge[0]) shown = glass;
				shown.rgb = mix(shown.rgb, uRim, 0.5 * smoothstep(0.2, 0.5, rimOf(n, v)));
				shown.a = max(shown.a, smoothstep(0.2, 0.5, rimOf(n, v)) * 0.8);
			}
			// What the step is about has a bright edge all around, whatever is in it.
			shown = mix(shown, vec4(uRim, 1.0), uLit * smoothstep(0.1, 0.34, outline));
			// What the step is not about steps back into the room and keeps its hue.
			vec3 far = mix(sqrt(max(shown.rgb, 0.0)), sqrt(uFar), uDim);
			gl_FragColor = vec4(mix(shown.rgb, far * far, min(uDim * 3.0, 1.0)), shown.a * (1.0 - uDim * 0.42));
		}
	`,
});

/** A straight middle from −1 to 1 along x and a half ball at each end: `tubeMaterial` stretches only the middle. */
export const TUBE = new THREE.CapsuleGeometry(1, 2, 14, 36).rotateZ(Math.PI / 2);
export const BALL = new THREE.SphereGeometry(1, 56, 40);
export const RING = new THREE.TorusGeometry(1, 0.03, 12, 96);
export const BELT = new THREE.TorusGeometry(1, 0.026, 16, 128);

/** The handle of the slider: a thick round coin across the tube. */
export const KNOB = ((): THREE.BufferGeometry => {
	const [half, corner] = [0.15, 0.1];
	const round = Array.from({ length: 7 }, (_, index) => (index / 6) * (Math.PI / 2));
	const profile = [
		new THREE.Vector2(0, -half),
		...round.map(turn => new THREE.Vector2(1 - corner + Math.sin(turn) * corner, -half + corner - Math.cos(turn) * corner)),
		...round.map(turn => new THREE.Vector2(1 - corner + Math.cos(turn) * corner, half - corner + Math.sin(turn) * corner)),
		new THREE.Vector2(0, half),
	];
	return new THREE.LatheGeometry(profile, 56).rotateZ(Math.PI / 2);
})();

const painted = (size: number, paint: (context: CanvasRenderingContext2D) => void): THREE.CanvasTexture => {
	const canvas = document.createElement('canvas');
	canvas.width = canvas.height = size;
	const context = canvas.getContext('2d');
	if (!context) throw new Error('NETWORK_VIEW_CANVAS_UNAVAILABLE');
	paint(context);
	const texture = new THREE.CanvasTexture(canvas);
	texture.colorSpace = THREE.SRGBColorSpace;
	return texture;
};

export const roomTexture = (theme: Theme): THREE.Texture => painted(512, context => {
	const [middle, edge] = LOOKS[theme].room;
	const fall = context.createRadialGradient(256, 236, 20, 256, 256, 370);
	fall.addColorStop(0, middle);
	fall.addColorStop(1, edge);
	context.fillStyle = fall;
	context.fillRect(0, 0, 512, 512);
});

/** White in the middle, nothing at the edge. */
export const softSpot = (): THREE.Texture => painted(128, context => {
	const fall = context.createRadialGradient(64, 64, 0, 64, 64, 64);
	for (const [at, alpha] of [[0, 1], [0.35, 0.55], [0.7, 0.14], [1, 0]] as const) fall.addColorStop(at, `rgba(255,255,255,${alpha})`);
	context.fillStyle = fall;
	context.fillRect(0, 0, 128, 128);
});
