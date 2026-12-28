/** The solid parts the scale model is made of: matte, few, and with materials shared by colour. */
import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/examples/jsm/geometries/RoundedBoxGeometry.js';
import { GRAPH_PALETTE, type GraphColor } from './graphPalette';

/** 0 is a piece in its own colour, 1 a piece the step does not touch: most of the way to the paper. */
export type Fade = number;
/** White card stays card. */
const fadeReach = (color: GraphColor): number => (color === GRAPH_PALETTE.model ? 0.3 : 0.7);
const shownColor = (color: GraphColor, fade: Fade): THREE.Color => (
  new THREE.Color(color).lerp(new THREE.Color(GRAPH_PALETTE.paper), fade * fadeReach(color))
);

const materials = new Map<string, THREE.MeshStandardMaterial>();

/** One material per look. `inFade` finds the same look at another fade. */
function shared(key: string, make: () => THREE.MeshStandardMaterialParameters, inFade: (fade: Fade) => THREE.Material): THREE.MeshStandardMaterial {
  const known = materials.get(key);
  if (known) return known;
  const material = new THREE.MeshStandardMaterial({ ...make(), roughness: 0.95, metalness: 0 });
  material.userData = { shared: true, inFade };
  materials.set(key, material);
  return material;
}

export function matte(color: GraphColor, fade: Fade = 0): THREE.MeshStandardMaterial {
  return shared(`${GRAPH_PALETTE.paper}:${color}:${fade}`, () => ({ color: shownColor(color, fade) }), (other) => matte(color, other));
}

/** White card with slanted lines: one tile, repeated by the texture coordinates of `hatchedBlock`. */
function hatched(color: GraphColor, fade: Fade = 0): THREE.MeshStandardMaterial {
  return shared(`hatched:${GRAPH_PALETTE.paper}:${color}:${fade}`, () => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 64;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('GRAPH_HATCH_CONTEXT_UNAVAILABLE');
    context.fillStyle = `#${shownColor(GRAPH_PALETTE.model, fade).getHexString()}`;
    context.fillRect(0, 0, 64, 64);
    context.strokeStyle = `#${shownColor(color, fade).getHexString()}`;
    context.lineWidth = 20;
    for (const x of [-64, 0, 64]) {
      context.beginPath();
      context.moveTo(x - 16, 80);
      context.lineTo(x + 80, -16);
      context.stroke();
    }
    const map = new THREE.CanvasTexture(canvas);
    map.colorSpace = THREE.SRGBColorSpace;
    map.wrapS = map.wrapT = THREE.RepeatWrapping;
    map.anisotropy = 8;
    return { map };
  }, (other) => hatched(color, other));
}

/** `standing`: a building stays solid when it is pale; anything else is then only a drawing, without a shadow. */
export function fadeObject<T extends THREE.Object3D>(object: T, fade: Fade, standing: boolean): T {
  if (fade > 0) object.traverse((child) => {
    const inFade = child instanceof THREE.Mesh ? (child.material as THREE.Material).userData['inFade'] as ((fade: Fade) => THREE.Material) | undefined : undefined;
    if (inFade) (child as THREE.Mesh).material = inFade(fade);
    if (!standing && fade > 0.5) child.castShadow = false;
  });
  return object;
}

const unitBox = new THREE.BoxGeometry(1, 1, 1);
unitBox.userData = { shared: true };

const casting = <T extends THREE.Mesh>(mesh: T): T => {
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  return mesh;
};

type Size = { length: number; depth: number; height: number };

/** Money that is there: solid blocks of one size, length along x, one at every place. */
export function solidBlocks({ length, depth, height }: Size, places: readonly THREE.Vector3[], color: GraphColor): THREE.InstancedMesh {
  const mesh = casting(new THREE.InstancedMesh(new RoundedBoxGeometry(length, depth, height, 2, height * 0.05), matte(color), places.length));
  places.forEach((place, index) => mesh.setMatrixAt(index, new THREE.Matrix4().makeTranslation(place)));
  return mesh;
}

export function plainBlock({ length, depth, height }: Size, color: GraphColor): THREE.Mesh {
  const mesh = casting(new THREE.Mesh(unitBox, matte(color)));
  mesh.scale.set(length, depth, height);
  return mesh;
}

function blocks(boxes: Array<[x: number, y: number, z: number, size: Size]>, color: GraphColor): THREE.InstancedMesh {
  const mesh = casting(new THREE.InstancedMesh(unitBox, matte(color), boxes.length));
  boxes.forEach(([x, y, z, size], index) => {
    mesh.setMatrixAt(index, new THREE.Matrix4().makeScale(size.length, size.depth, size.height).setPosition(x, y, z));
  });
  return mesh;
}

/** Money that may be promised but is not there: only the twelve edges of its block. */
export function emptyFrame({ length, depth, height }: Size, beam: number, color: GraphColor): THREE.InstancedMesh {
  return blocks([-1, 1].flatMap((a) => [-1, 1].flatMap((b): Parameters<typeof blocks>[0] => [
    [0, (a * depth) / 2, (b * height) / 2, { length: length + beam, depth: beam, height: beam }],
    [(a * length) / 2, 0, (b * height) / 2, { length: beam, depth: depth + beam, height: beam }],
    [(a * length) / 2, (b * depth) / 2, 0, { length: beam, depth: beam, height: height + beam }],
  ])), color);
}

/** A dark strap over a block, its ends on the table: money ends or changes hands here, and none of it is hidden. */
export function strap({ length, depth, height }: Size, thickness: number, color: GraphColor): THREE.InstancedMesh {
  const over = blocks([
    [0, 0, (height + thickness) / 2, { length, depth: depth + thickness * 2, height: thickness }],
    ...[-1, 1].map((side): Parameters<typeof blocks>[0][number] => [0, (side * (depth + thickness)) / 2, 0, { length, depth: thickness, height }]),
  ], color);
  over.castShadow = false; // It is a sign, not a thing: its shadow would look like a mark on the money.
  return over;
}

/** Money that is only promised: as long as the amount, but hatched like a drawing instead of solid. */
export function hatchedBlock({ length, depth, height }: Size, color: GraphColor): THREE.Mesh {
  const geometry = new THREE.BoxGeometry(length, depth, height);
  const uv = geometry.getAttribute('uv');
  const faces: Array<[number, number]> = [[height, depth], [height, depth], [length, height], [length, height], [length, depth], [length, depth]];
  for (let index = 0; index < uv.count; index += 1) {
    const [across, up] = faces[Math.floor(index / 4)]!;
    const tile = height * 0.34;
    uv.setXY(index, (uv.getX(index) * across) / tile, (uv.getY(index) * up) / tile);
  }
  return casting(new THREE.Mesh(geometry, hatched(color)));
}

const roundPieces = new Map<string, THREE.ExtrudeGeometry>();

/** A round piece standing on the table, axis up. */
export function roundPiece(radius: number, height: number, color: GraphColor): THREE.Mesh {
  const key = `${radius}:${height}`;
  let geometry = roundPieces.get(key);
  if (!geometry) {
    const bevel = height * 0.08;
    geometry = new THREE.ExtrudeGeometry(new THREE.Shape().absarc(0, 0, radius - bevel, 0, Math.PI * 2), {
      depth: height - bevel * 2, bevelThickness: bevel, bevelSize: bevel, bevelSegments: 3, curveSegments: 72,
    });
    geometry.translate(0, 0, -height / 2 + bevel);
    geometry.userData = { shared: true };
    roundPieces.set(key, geometry);
  }
  return casting(new THREE.Mesh(geometry, matte(color)));
}
