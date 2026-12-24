/**
 * An account on the table: the money between two banks, drawn to scale.
 *
 * Length is money, at one scale for the whole model. Solid green is collateral, a hatched block
 * is credit in use, an empty frame is credit nobody has used yet, and the dark strap is the marker
 * Δ: everything on a bank's side of it is that bank's. A lifted block is on hold for a payment;
 * it is blank when the payment will use credit.
 */
import * as THREE from 'three';
import type { Delta } from '@xln/core/node/api/public/runtime-module';
import { accountParts, type AccountPart } from './model/accountParts';
import type { GraphLabel, GraphSolid, LabelLine } from './model/graphLabels';
import { GRAPH_PALETTE } from './model/graphPalette';
import { strap, emptyFrame, hatchedBlock, plainBlock, solidBlocks } from './model/modelParts';

export type BarEndpoint = { id: string; position: THREE.Vector3 };

/** How the model names banks and writes amounts. */
export type GraphWords = {
  nameOf(entityId: string): string;
  amount(tokenId: number, minor: bigint): string;
};

export type AccountBarSettings = {
  /** `close` keeps the account in one piece; `spread` moves each side to its own bank. */
  barsMode: 'close' | 'spread';
  /** Model units per minor unit, by token. */
  lengthPerMinor: ReadonlyMap<number, number>;
  /** A longer part is drawn as a broken bar of this length: still at the one scale, with a gap for what is left out. */
  longestPart: number;
  /** Side of the square cross-section that every amount of money shares. */
  side: number;
  nodeRadius: number;
  disputed: boolean;
};

type PlacedPart = AccountPart & { tokenId: number; broken: boolean; length: number; x: number; y: number; z: number };

/** Where every part of an account goes, measured along the line from its Left bank to its Right bank. */
export type AccountLayout = {
  left: BarEndpoint;
  right: BarEndpoint;
  distance: number;
  settings: AccountBarSettings;
  parts: PlacedPart[];
  /** Δ of every row, and how far the money on hold beside it is lifted. */
  markers: Array<{ x: number; y: number; lift: number }>;
};

const SMALLEST_DRAWN = 0.02;
const ROW_PITCH = 1.7;

/** Money on hold stands out of its row; it rises while the hold grows and sinks when it is released. */
const liftOf = (length: number, side: number): number => side * 0.62 * Math.min(1, (length * 4) / side);

/** Turns a group so that its x axis runs from one bank to the other and z stays up. */
export function layAlong(object: THREE.Object3D, from: THREE.Vector3, to: THREE.Vector3): THREE.Vector3 {
  const x = to.clone().sub(from).normalize();
  const up = Math.abs(x.z) > 0.99 ? new THREE.Vector3(0, 1, 0) : new THREE.Vector3(0, 0, 1);
  const y = new THREE.Vector3().crossVectors(up, x).normalize();
  object.position.copy(from);
  object.quaternion.setFromRotationMatrix(new THREE.Matrix4().makeBasis(x, y, new THREE.Vector3().crossVectors(x, y)));
  object.updateMatrix();
  return x;
}

/** Words about something that lies `aside` of an account's line stand on its far side, off the account. */
export function outwardPlace(account: THREE.Object3D, aside: number): GraphLabel['place'] {
  const { x, y } = new THREE.Vector3(0, aside, 0).applyQuaternion(account.quaternion);
  return y > 1e-6 || (Math.abs(y) <= 1e-6 && x < 0) ? 'back' : 'front';
}

/** One row per token. `deriveDelta` is the canonical derivation: a row is the Left bank's view. */
export function layOutAccount(
  left: BarEndpoint,
  right: BarEndpoint,
  deltas: ReadonlyMap<number, Delta>,
  settings: AccountBarSettings,
  deriveDelta: (delta: Delta, isLeft: boolean) => Parameters<typeof accountParts>[0],
): AccountLayout {
  const { side, nodeRadius, longestPart } = settings;
  const distance = left.position.distanceTo(right.position);
  const layout: AccountLayout = { left, right, distance, settings, parts: [], markers: [] };
  const rows = [...deltas].sort(([a], [b]) => a - b).map(([tokenId, delta]) => {
    const scale = settings.lengthPerMinor.get(tokenId);
    if (scale === undefined) throw new Error(`GRAPH_BAR_SCALE_MISSING:${tokenId}`);
    const row = accountParts(deriveDelta(delta, true), delta);
    const measured = (parts: readonly AccountPart[]) => parts.map((part) => {
      const length = Number(part.amount) * scale;
      return { ...part, tokenId, length: Math.min(length, longestPart), broken: length > longestPart };
    });
    const [leftParts, rightParts] = [measured(row.left), measured(row.right)];
    const lengthOf = (parts: typeof leftParts): number => parts.reduce((sum, { length }) => sum + length, 0);
    return { leftParts, rightParts, leftLength: lengthOf(leftParts), rightLength: lengthOf(rightParts) };
  }).filter(({ leftLength, rightLength }) => leftLength + rightLength >= SMALLEST_DRAWN);
  rows.forEach(({ leftParts, rightParts, leftLength, rightLength }, index) => {
    const y = (index - (rows.length - 1) / 2) * side * ROW_PITCH;
    const middle = (distance - leftLength - rightLength) / 2;
    const starts = settings.barsMode === 'spread'
      ? { left: nodeRadius + side / 2, right: distance - nodeRadius - side / 2 - rightLength }
      : { left: middle, right: middle + leftLength };
    for (const [parts, start] of [[leftParts, starts.left], [rightParts, starts.right]] as const) {
      let edge = start;
      for (const part of parts) {
        const { length } = part;
        if (length >= SMALLEST_DRAWN) layout.parts.push({ ...part, x: edge + length / 2, y, z: part.held ? liftOf(length, side) : 0 });
        edge += length;
      }
    }
    const lift = Math.max(0, ...layout.parts.filter((part) => part.y === y).map(({ z }) => z));
    if (settings.barsMode === 'close') layout.markers.push({ x: starts.right, y, lift });
  });
  return layout;
}

/** Two layouts with the same picture are drawn by the same pieces. */
export const accountPicture = ({ left, right, settings, parts, markers }: AccountLayout): string => JSON.stringify([
  left.position, right.position, settings.side, settings.nodeRadius, settings.disputed, markers,
  parts.map(({ kind, held, broken, length, x, y }) => [kind, held, broken, length, x, y]),
]);

/** The two pieces of a bar that is longer than drawn, with the gap between them. */
export const brokenBar = (length: number, side: number): { length: number; places: THREE.Vector3[] } => {
  const piece = (length - side) / 2;
  return { length: piece, places: [-1, 1].map((end) => new THREE.Vector3((end * (length - piece)) / 2, 0, 0)) };
};

function partObject(part: PlacedPart, side: number): THREE.Object3D {
  if (part.broken) {
    const { length, places } = brokenBar(part.length, side);
    const both = new THREE.Group();
    for (const place of places) both.add(partObject({ ...part, length, broken: false }, side).translateX(place.x));
    return both;
  }
  const size = { length: part.length, depth: side, height: side };
  if (part.kind === 'collateral') return solidBlocks(size, [new THREE.Vector3()], GRAPH_PALETTE.secured);
  if (part.kind === 'owed') return hatchedBlock(size, GRAPH_PALETTE.credit);
  const frame = emptyFrame(size, side * 0.045, GRAPH_PALETTE.credit);
  if (part.held) frame.add(plainBlock(size, GRAPH_PALETTE.model));
  return frame;
}

/** Height of a disputed account's cage, and room for every token row inside it. */
const cageSize = ({ distance, settings: { side, nodeRadius }, markers }: AccountLayout) => ({
  length: distance - nodeRadius * 2.4, depth: side * (ROW_PITCH * Math.max(1, markers.length) + 0.5), height: side * 2.1,
});

export function createAccountBars(layout: AccountLayout): THREE.Group {
  const { left, right, distance, settings: { side, nodeRadius, disputed } } = layout;
  const object = new THREE.Group();
  object.name = 'xln-account';
  layAlong(object, left.position, right.position);
  const put = <T extends THREE.Object3D>(part: T, x: number, y: number, z: number): T => {
    part.position.set(x, y, z);
    object.add(part);
    return part;
  };
  const rail = plainBlock({ length: Math.max(0.1, distance - nodeRadius * 2), depth: side * 0.16, height: side * 0.1 }, GRAPH_PALETTE.rail);
  put(rail, distance / 2, 0, -side * 0.45).name = 'xln-account-rail';
  for (const part of layout.parts) put(partObject(part, side), part.x, part.y, part.z);
  for (const { x, y, lift } of layout.markers) {
    put(strap({ length: side * 0.14, depth: side, height: side + lift }, side * 0.13, GRAPH_PALETTE.ink), x, y, lift / 2).name = 'xln-account-marker';
  }
  if (disputed) put(emptyFrame(cageSize(layout), side * 0.12, GRAPH_PALETTE.debt), distance / 2, 0, side * 0.55);
  return object;
}

const solidId = ({ left, right }: AccountLayout): string => `account:${left.id}:${right.id}`;

/** The money of an account in short pieces, so that a slanting one covers no more than itself. Words about anything else keep off it. */
export function accountSolids(layout: AccountLayout): GraphSolid[] {
  const { side } = layout.settings;
  const frame = new THREE.Object3D();
  layAlong(frame, layout.left.position, layout.right.position);
  return layout.parts.flatMap(({ x, y, z, length }) => {
    const pieces = Math.ceil(length / side);
    return Array.from({ length: pieces }, (_, index) => ({
      id: solidId(layout),
      corners: [index, index + 1].flatMap((end) => [-0.5, 0.5].flatMap((dy) => [-0.5, 0.5].map((dz) => (
        new THREE.Vector3(x + length * (end / pieces - 0.5), y + dy * side, z + dz * side).applyMatrix4(frame.matrix)
      )))),
    }));
  });
}

/** The exact amount, and a warning when the bar is not as long as the amount. */
const amountLines = ({ tokenId, amount, broken }: PlacedPart, words: GraphWords): LabelLine[] => [
  { text: words.amount(tokenId, amount), tone: 'ink', strong: true },
  ...(broken ? [{ text: 'longer than drawn', tone: 'quiet' as const }] : []),
];

function partWords(part: PlacedPart, left: string, right: string, words: GraphWords): LabelLine[] {
  const amount = amountLines(part, words);
  if (part.held) return [{ text: 'on hold', tone: 'quiet' }, ...amount];
  if (part.kind === 'credit') return [{ text: 'unused credit', tone: 'quiet' }, ...amount];
  if (part.kind === 'collateral') return [{ text: `${part.side === 'left' ? left : right}'s, secured`, tone: 'secured' }, ...amount];
  return [{ text: part.side === 'left' ? `${right} owes ${left}` : `${left} owes ${right}`, tone: 'quiet' }, ...amount];
}

/** `everyPart` writes out all of the account; otherwise its unused credit goes without words, unless the account holds nothing else. */
export function accountLabels(layout: AccountLayout, words: GraphWords, everyPart: boolean): GraphLabel[] {
  const { left, right, distance, settings: { side, disputed } } = layout;
  const isRoom = ({ kind, held }: PlacedPart): boolean => kind === 'credit' && !held;
  const holdsNothing = layout.parts.every(isRoom);
  const spoken = everyPart || holdsNothing ? layout.parts : layout.parts.filter((part) => !isRoom(part));
  /** The same room on both sides is then one amount, written once at the line between them. */
  const twinOf = (part: PlacedPart): PlacedPart | undefined => (
    everyPart || !isRoom(part) ? undefined : layout.parts.find((other) => other !== part && isRoom(other) && other.tokenId === part.tokenId && other.amount === part.amount)
  );
  const cage = cageSize(layout);
  const frame = new THREE.Object3D();
  const along = layAlong(frame, left.position, right.position);
  const label = (id: string, lines: LabelLine[], at: [number, number, number], place: GraphLabel['place'], rank: number): GraphLabel => ({
    id: `${solidId(layout)}:${id}`, lines, anchor: new THREE.Vector3(...at).applyMatrix4(frame.matrix), clear: disputed ? cage.depth / 2 - Math.abs(at[1]) + side * (place === 'back' ? 1.2 : 0.3) : side * 0.88, place, bothSides: true, along, rank, solid: solidId(layout),
  });
  return [
    ...spoken.filter((part) => part.side === 'left' || !twinOf(part)).map((part) => label(
      `${part.tokenId}:${part.side}:${part.kind}:${part.held}`,
      twinOf(part)
        ? [{ text: 'credit each way', tone: 'quiet' }, ...amountLines(part, words)]
        : partWords(part, words.nameOf(left.id), words.nameOf(right.id), words),
      [(part.x + (twinOf(part) ?? part).x) / 2, part.y, 0], outwardPlace(frame, part.y), isRoom(part) ? 3 : 1,
    )),
    ...(disputed ? [label('dispute', [{ text: 'in dispute', tone: 'debt', strong: true }], [distance / 2, 0, 0], 'front', 0)] : []),
  ];
}
