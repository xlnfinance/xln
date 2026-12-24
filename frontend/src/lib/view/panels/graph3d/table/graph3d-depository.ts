/**
 * The Depository on the table: one plate per network and on it an open box for every bank, with
 * the bank's reserve in it as blocks of the same money the accounts are made of.
 */
import * as THREE from 'three';
import type { GraphLabel, GraphSolid, LabelLine } from '#lib/network3d/model/graphLabels.ts';
import type { GraphWords } from '#lib/network3d/AccountBarRenderer.ts';
import { GRAPH_PALETTE } from '#lib/network3d/model/graphPalette.ts';
import { plainBlock, solidBlocks } from '#lib/network3d/model/modelParts.ts';

export type DepositoryBay = {
  entityId: string;
  reserve: bigint;
  /** Middle of the box, measured from the middle of the plate. */
  x: number;
  y: number;
};

export type Depository = {
  name: string;
  bays: readonly DepositoryBay[];
  tokenId: number;
  /** Minor units in one full block, and that block's length on the table. */
  blockAmount: bigint;
  blockLength: number;
  side: number;
  /** Batches that wait for the next block, as sheets lying beside the boxes. */
  waiting: readonly string[];
};

const ROWS = 2;
const MOST_BLOCKS = 20;

/** Minor units in one block, and how much of a block each part of the reserve fills. */
export function reserveBlocks(reserve: bigint, blockAmount: bigint): number[] {
  if (reserve <= 0n) return [];
  const full = Array.from({ length: Number(reserve / blockAmount) }, () => 1);
  const rest = Number(reserve % blockAmount) / Number(blockAmount);
  return rest > 0 ? [...full, rest] : full;
}

/** A live network can hold far more than a chapter: then one block stands for 2, 5, 10… times as much. */
export function reserveBlockAmount(reserves: readonly bigint[], accountBlock: bigint): bigint {
  const largest = reserves.reduce((most, reserve) => (reserve > most ? reserve : most), 0n);
  let step = 1n;
  while (largest > accountBlock * step * BigInt(MOST_BLOCKS)) {
    step = String(step).startsWith('2') ? (step * 5n) / 2n : step * 2n;
  }
  return accountBlock * step;
}

/** Every box where its bank stands, moved only as far as the boxes need to stay `pitch` apart. */
function placeRow(wanted: readonly number[], pitch: number): number[] {
  const groups: Array<{ sum: number; count: number }> = [];
  wanted.forEach((x, index) => {
    let last = { sum: x - index * pitch, count: 1 };
    for (let before = groups.at(-1); before && before.sum / before.count > last.sum / last.count; before = groups.at(-1)) {
      groups.pop();
      last = { sum: before.sum + last.sum, count: before.count + last.count };
    }
    groups.push(last);
  });
  return groups.flatMap(({ sum, count }) => Array.from({ length: count }, () => sum / count)).map((x, index) => x + index * pitch);
}

const WALL = 0.14;
const GAP = 0.1;
const boxWidth = (blockLength: number, side: number): number => blockLength + side * (0.8 + WALL * 2);
const rowDepth = (side: number): number => side * (ROWS * (1 + GAP) + 1.1);

/** Boxes behind their banks, given from left to right. A crowd's stand in several rows: one row would be a strip that no picture can hold. */
export function placeBays(wanted: readonly number[], blockLength: number, side: number): Array<{ x: number; y: number }> {
  const rows = Math.max(1, Math.floor(Math.sqrt(wanted.length / 2)));
  const placed = Array.from({ length: rows }, (_, row) => placeRow(wanted.filter((_, index) => index % rows === row), boxWidth(blockLength, side) + side * 0.3));
  return wanted.map((_, index) => ({ x: placed[index % rows]![Math.floor(index / rows)]!, y: ((index % rows) - (rows - 1) / 2) * rowDepth(side) }));
}

function measure({ bays, blockAmount, blockLength, side }: Depository) {
  const gap = side * GAP;
  const row = rowDepth(side);
  const layer = side + gap * 0.4;
  const box = boxWidth(blockLength, side);
  const base = side * 0.3;
  const wallHeight = side * 1.15;
  const heightOf = (layers: number): number => base + Math.max(wallHeight, layers * layer);
  return {
    gap, layer, box, base, wallHeight, row,
    wall: side * WALL,
    depth: Math.max(0, ...bays.map(({ y }) => Math.abs(y))) * 2 + row,
    width: Math.max(0, ...bays.map(({ x }) => Math.abs(x))) * 2 + box + side,
    topOf: ({ reserve }: Pick<DepositoryBay, 'reserve'>): number => heightOf(Math.ceil(reserveBlocks(reserve, blockAmount).length / ROWS)),
    /** The rows fill from the front, so the back one can be a block lower. */
    backOf: ({ reserve }: Pick<DepositoryBay, 'reserve'>): number => heightOf(Math.floor(reserveBlocks(reserve, blockAmount).length / ROWS)),
  };
}

export const depositorySize = (depository: Depository): { width: number; depth: number } => {
  const { width, depth } = measure(depository);
  return { width, depth };
};

const bayId = ({ name }: Depository, { entityId }: DepositoryBay): string => `depository:${name}:${entityId}`;

/** Every box with its reserve, measured from the middle of the plate. */
export function depositorySolids(depository: Depository): Array<GraphSolid & { corners: THREE.Vector3[] }> {
  const { row, box, topOf } = measure(depository);
  return depository.bays.map((bay) => ({
    id: bayId(depository, bay),
    corners: [-box / 2, box / 2].flatMap((dx) => [-row / 2, row / 2].flatMap((dy) => [0, topOf(bay)].map((z) => new THREE.Vector3(bay.x + dx, bay.y + dy, z)))),
  }));
}

/** Where something can lie beside the boxes: between those of a single row, widest room first, then before the plate. */
function freeSpots(depository: Depository): Array<{ x: number; y: number; z: number; room: number }> {
  const { width, depth, row, box, base } = measure(depository);
  const { side } = depository;
  const bays = depth > row ? [] : depository.bays;
  const between = bays.slice(1).map((bay, index) => ({ x: (bays[index]!.x + bay.x) / 2, y: 0, z: base, room: bay.x - bays[index]!.x - box }));
  return [
    ...between.filter(({ room }) => room > side * 2).sort((a, b) => b.room - a.room || a.x - b.x),
    { x: -width / 2 + side * 2, y: -depth / 2 - side, z: 0, room: 0 },
    { x: 0, y: -depth / 2 - side, z: 0, room: 0 },
  ];
}

export function drawDepository(depository: Depository): THREE.Group {
  const { bays, blockAmount, blockLength, side, waiting } = depository;
  const { gap, wall, box, width, depth, wallHeight, base, layer, row } = measure(depository);
  const object = new THREE.Group();
  object.name = 'xln-depository';
  const put = (mesh: THREE.Mesh, x: number, y: number, z: number): void => {
    mesh.position.set(x, y, z);
    object.add(mesh);
  };
  put(plainBlock({ length: width, depth, height: base }, GRAPH_PALETTE.model), 0, 0, base / 2);
  for (const { x, y, reserve } of bays) {
    const front = y - row / 2 + side * 0.3;
    const back = y + row / 2 - side * 0.3;
    put(plainBlock({ length: box, depth: wall, height: wallHeight }, GRAPH_PALETTE.model), x, back - wall / 2, base + wallHeight / 2);
    for (const end of [-1, 1]) {
      put(plainBlock({ length: wall, depth: back - front - wall, height: wallHeight }, GRAPH_PALETTE.model), x + (end * (box - wall)) / 2, (front + back - wall) / 2, base + wallHeight / 2);
    }
    const shares = reserveBlocks(reserve, blockAmount);
    const full = shares.filter((share) => share === 1).length;
    const placeOf = (share: number, block: number): THREE.Vector3 => new THREE.Vector3(
      x - (blockLength * (1 - share)) / 2,
      front + side * 0.5 + (block % ROWS) * (side + gap),
      base + side / 2 + Math.floor(block / ROWS) * layer,
    );
    const pile = (share: number, places: THREE.Vector3[]): void => {
      if (places.length > 0) object.add(solidBlocks({ length: blockLength * share, depth: side, height: side }, places, GRAPH_PALETTE.secured));
    };
    pile(1, shares.slice(0, full).map(placeOf));
    if (full < shares.length) pile(shares[full]!, [placeOf(shares[full]!, full)]);
  }
  const spot = freeSpots(depository)[1]!;
  waiting.forEach((_, index) => put(
    plainBlock({ length: side * 1.8, depth: side * 1.2, height: side * 0.12 }, GRAPH_PALETTE.credit), spot.x + (index - (waiting.length - 1) / 2) * side * 2.4, spot.y, spot.z + side * 0.06,
  ));
  return object;
}

/** The network's name and what the step did to it, broken where a narrow place on the plate needs it. */
export type DepositoryHeading = { title: string[]; note: string[] };

/**
 * `turned`: the viewer stands at the right end of the plate instead of before it.
 * `near`: where along the plate the camera looks, when it does not see all of it.
 */
export function depositoryLabels(
  depository: Depository,
  options: { words: GraphWords; heading: DepositoryHeading; changes: ReadonlyMap<string, LabelLine>; amounts: boolean; center: THREE.Vector3; turned: boolean; near: number | null },
): GraphLabel[] {
  const { name, bays, tokenId, side, waiting } = depository;
  const { width, depth, row, backOf } = measure(depository);
  const { words, heading, center, turned, near } = options;
  const spots = freeSpots(depository);
  const sheets = spots[1]!;
  const spot = near === null ? spots[0]! : spots.reduce((best, other) => (other.room > 0 && Math.abs(other.x - near) < Math.abs(best.x - near) ? other : best));
  const length = new THREE.Vector3(1, 0, 0);
  const along = turned ? new THREE.Vector3(0, 1, 0) : length;
  const label = (id: string, lines: LabelLine[], at: [number, number, number], rest: Omit<GraphLabel, 'id' | 'lines' | 'anchor' | 'along'> & Partial<GraphLabel>): GraphLabel => ({
    id: `depository:${name}:${id}`, lines, anchor: new THREE.Vector3(...at).add(center), along, ...rest,
  });
  /** A close-up of an upright plate: the words stand beyond it, or before it where the picture ends. */
  const besidePlate = (lines: LabelLine[]): GraphLabel[] => {
    const beyond = label(`${here}:beyond`, lines, [spot.x, depth / 2, 0], { clear: 0, place: 'back', rank: 0, along: length });
    return [beyond, { ...beyond, id: `depository:${name}:${here}`, anchor: new THREE.Vector3(spot.x, -depth / 2, 0).add(center), place: 'front', rank: 0.5, insteadOf: beyond.id }];
  };
  const empty = bays.length > 0 && bays.every(({ reserve }) => reserve === 0n) && options.changes.size === 0;
  const title = (name: string[], note: string[]): LabelLine[] => [
    ...name.map((text) => ({ text, tone: 'quiet' as const, strong: true })), ...note.filter(Boolean).map((text) => ({ text, tone: 'quiet' as const })),
  ];
  const note = [...heading.note, ...(empty && options.amounts ? ['no reserves'] : [])];
  const [oneName, oneNote] = [[heading.title.join(' · ')], [note.join(' ')]];
  const here = `name:${Math.round(spot.x)}`;
  const sign = label(here, title(heading.title, note), [spot.x, spot.y - (near !== null && spot.room > 0 ? depth / 6 : 0), spot.z], spot.room > 0 ? { clear: spot.room / 2, place: 'back', on: true, rank: 0 } : { clear: 0, place: 'front', rank: 0 });
  return [
    // On the plate between two boxes, or before it when there is no room; beyond the far end of an upright one.
    ...(turned
      ? near === null ? [label('name', title(oneName, oneNote), [-width / 2, 0, 0], { clear: 0, place: 'back', rank: 0 })] : besidePlate(title(heading.title, note))
      // A close-up shows the front of the plate.
      : [sign, ...(near === null ? [] : [label('before', sign.lines, [near, -depth / 2, 0], { clear: 0, place: 'front', rank: 0.5, insteadOf: sign.id })])]),
    ...(empty ? [] : bays).flatMap((bay) => {
      const change = options.changes.get(bay.entityId);
      const amount = options.amounts ? [{ text: words.amount(tokenId, bay.reserve), tone: 'ink' as const, strong: true }] : [];
      if (amount.length === 0 && !change) return [];
      // An upright picture has one line for an empty box between two full ones.
      return [label(bay.entityId, turned && options.amounts && bay.reserve === 0n && !change ? [{ text: `${words.nameOf(bay.entityId)}: 0`, tone: 'quiet' }] : [
        { text: options.amounts ? `${words.nameOf(bay.entityId)}'s reserve` : words.nameOf(bay.entityId), tone: 'quiet' }, ...amount, ...(change ? [change] : []),
      ], [bay.x, bay.y + row / 2, turned ? 0 : backOf(bay)], { clear: 0, place: 'back', rank: 2, along: length, solid: bayId(depository, bay) })];
    }),
    ...waiting.map((text, index) => label(
      `waiting:${index}`, [{ text, tone: 'quiet' }], [sheets.x + (index - (waiting.length - 1) / 2) * side * 2.4, sheets.y, sheets.z], { clear: side * 0.7, place: 'front', rank: 3 },
    )),
  ];
}
