import * as THREE from 'three';
import type WebGPURenderer from 'three/src/renderers/webgpu/WebGPURenderer.js';
import { GRAPH_PALETTE } from '#lib/network3d/model/graphPalette.ts';
import { TABLE_UP } from './presentation/graph3d-director';

export type GraphRenderer = THREE.WebGLRenderer | WebGPURenderer;

/** Every theme has the colours of the paper so far. */
export function getGraphThemeColors(_theme: string) {
  return { background: GRAPH_PALETTE.paper, route: GRAPH_PALETTE.quiet };
}

export async function createGraphRenderer(
  mode: string,
  options: THREE.WebGLRendererParameters,
): Promise<GraphRenderer | null> {
  if (mode === 'webgpu' && typeof navigator !== 'undefined' && navigator.gpu) {
    try {
      const { default: WebGPURenderer } = await import('three/src/renderers/webgpu/WebGPURenderer.js');
      const renderer = new WebGPURenderer({ antialias: options.antialias });
      await renderer.init();
      return renderer;
    } catch (error) {
      console.warn('[Graph3D] WebGPU renderer unavailable, falling back to WebGL:', error);
    }
  }

  try {
    return new THREE.WebGLRenderer(options);
  } catch (error) {
    console.error('[Graph3D] Renderer init failed:', error);
    return null;
  }
}

/** Daylight comes from a window, not from a point: suns side by side make its soft shadow edges. */
const SUN = new THREE.Vector3(-0.48, -0.66, 1);
const SUNS = Array.from({ length: 8 }, (_, index) => {
  const angle = index * 2.4;
  return new THREE.Vector3(Math.cos(angle), Math.sin(angle), 0).multiplyScalar(0.12 * Math.sqrt((index + 0.5) / 8)).add(SUN).normalize();
});
/** The sun's part of the light on the table. Sun and sky add up to one: a face that looks up shows its own colour. */
const SUN_SHARE = 0.27;
const SUNLIGHT = new THREE.Color(1, 0.96, 0.89);

/**
 * Daylight over the table: a cool sky, the window behind the viewer's left shoulder and the
 * shadows on the paper. They are redrawn only by `castOver`, that is when something moved.
 */
export function createDaylight(): {
  lights: THREE.Group;
  paper: THREE.Mesh;
  castOver: (bounds: THREE.Box3, turned: boolean) => void;
  /** After a change of theme: the table takes the new colour of the paper. */
  repaint: () => void;
  placeInRoom: (inRoom: boolean) => void;
} {
  const lights = new THREE.Group();
  lights.name = 'xln-daylight';
  const skylight = new THREE.Color(1, 1, 1).sub(SUNLIGHT.clone().multiplyScalar(SUN_SHARE));
  const sky = new THREE.HemisphereLight(skylight, skylight.clone().multiply(new THREE.Color(GRAPH_PALETTE.paper)), Math.PI);
  sky.position.copy(TABLE_UP);
  lights.add(sky);
  const suns = SUNS.map((from) => {
    const sun = new THREE.DirectionalLight(SUNLIGHT, (Math.PI * SUN_SHARE) / SUNS.length / from.z);
    sun.castShadow = true;
    sun.shadow.mapSize.set(1024, 1024);
    sun.shadow.radius = 6;
    sun.shadow.autoUpdate = false;
    // Without a first map the paper would read a shadow from a texture of another kind, which WebGL refuses.
    sun.shadow.needsUpdate = true;
    sun.shadow.normalBias = 0.12;
    lights.add(sun, sun.target);
    return { sun, from };
  });
  const paper = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshLambertMaterial({ color: GRAPH_PALETTE.paper }));
  paper.receiveShadow = true;
  paper.raycast = () => {};
  return {
    lights,
    paper,
    castOver: (bounds, turned) => {
      const { center, radius } = bounds.getBoundingSphere(new THREE.Sphere());
      for (const { sun, from } of suns) {
        sun.target.position.copy(center);
        sun.position.copy(from).applyAxisAngle(TABLE_UP, turned ? Math.PI / 2 : 0).multiplyScalar(radius * 3).add(center);
        sun.target.updateMatrixWorld();
        const frustum = sun.shadow.camera;
        frustum.left = frustum.bottom = -radius * 1.15;
        frustum.right = frustum.top = radius * 1.15;
        frustum.near = radius;
        frustum.far = radius * 5;
        frustum.updateProjectionMatrix();
        sun.shadow.needsUpdate = true;
      }
      paper.scale.setScalar(radius * 40);
      paper.position.set(center.x, center.y, bounds.min.z);
    },
    repaint: () => void paper.material.color.set(GRAPH_PALETTE.paper),
    // In a room y is up, and there is no paper for a shadow to fall on.
    placeInRoom: (inRoom) => {
      lights.rotation.x = inRoom ? -Math.PI / 2 : 0;
      paper.visible = !inRoom;
      for (const { sun } of suns) sun.castShadow = !inRoom;
    },
  };
}

type Disposable = { dispose?: () => void; userData?: Record<string, unknown>; map?: { dispose?: () => void } | null };

/** Frees what belongs to this object alone; shared geometries and materials stay on the GPU. */
export function disposeGraphObject3D(obj: THREE.Object3D): void {
  obj.traverse((child: THREE.Object3D & { geometry?: Disposable; material?: unknown; dispose?: () => void }) => {
    if (child instanceof THREE.InstancedMesh) child.dispose();
    const materials = Array.isArray(child.material) ? child.material : [child.material];
    for (const owned of [child.geometry, ...(materials as Array<Disposable | undefined>)]) {
      if (!owned || owned.userData?.['shared'] === true) continue;
      owned.map?.dispose?.();
      owned.dispose?.();
    }
  });
}

/** Detach from `parent` and free every GPU resource underneath. Safe on null/undefined. */
export function detachGraphObject3D(parent: THREE.Object3D | null, child: THREE.Object3D | null | undefined): void {
  if (!child) return;
  parent?.remove(child);
  disposeGraphObject3D(child);
}
