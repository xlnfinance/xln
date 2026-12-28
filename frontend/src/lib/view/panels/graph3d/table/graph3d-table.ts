/**
 * What stands on the table: banks, the accounts between them, unpaid debts and one Depository
 * per network. A pure function of the recorded or live state, so the picture cannot hold
 * anything that the state does not.
 */
import * as THREE from 'three';
import {
  accountLabels, accountPicture, accountSolids, createAccountBars, layOutAccount, type AccountBarSettings, type AccountLayout, type GraphWords,
} from '#lib/network3d/AccountBarRenderer.ts';
import type { GraphLabel, GraphSolid, LabelLine } from '#lib/network3d/model/graphLabels.ts';
import { GRAPH_PALETTE } from '#lib/network3d/model/graphPalette.ts';
import { fadeObject, plainBlock, type Fade } from '#lib/network3d/model/modelParts.ts';
import { canonicalAccountId } from '#lib/network3d/timeline/networkCueFocus.ts';
import { depositoryLabels, depositorySize, depositorySolids, drawDepository, placeBays, reserveBlockAmount, type Depository, type DepositoryHeading } from './graph3d-depository';
import { findGraphReplicaByEntityId, graphReserveValue, type GraphReplicaLike } from '../graph3d-helpers';
import type { Piece } from './graph3d-pieces';
import { MONEY_SIDE, NODE_RADIUS, RESERVE_BLOCK_LENGTH } from '../graph3d-stage';
import type { GraphEntityData, GraphXLNRuntime } from '../graph3d-types';
import { createBankPiece } from '../graph3d-visuals';
import { debtLabel, debtSolid, drawDebt, placeGraphDebts, type GraphDebt } from '../presentation/graph3d-debts';
import type { Subject } from '../presentation/graph3d-director';

export type JurisdictionView = {
  name: string;
  members: readonly string[];
  /** Batches that wait for the next block, in words. */
  waiting: readonly string[];
};

export type TableState = {
  banks: readonly GraphEntityData[];
  bankSize: number;
  replicas: ReadonlyMap<string, GraphReplicaLike>;
  jurisdictions: readonly JurisdictionView[];
  deriveDelta: GraphXLNRuntime['deriveDelta'];
  /** One stage unit and the money scale (see graph3d-stage). */
  unit: number;
  lengthPerMinor: ReadonlyMap<number, number>;
  longestPart: number;
  barsMode: AccountBarSettings['barsMode'];
  /** The token whose reserves the Depository shows. */
  reserveToken: number;
  /** A recorded chapter shows every bank's compartment, also an empty one. */
  recorded: boolean;
  /** Upright screens see the table from its right end. */
  turned: boolean;
  /** How far the step leaves a piece alone: 0 for what it is about, 1 for what it does not touch. */
  fadeOf: (pieceId: string) => Fade;
  /** The one account the step is about; null when it is about several, or about the chain. */
  subject: string | null;
  /** Rings around banks, thin lines along accounts: selection, pointer, the runtime of a step. */
  marks: ReadonlyMap<string, readonly number[]>;
};

type PlacedDepository = Depository & { center: THREE.Vector3 };

export type Table = { accounts: AccountLayout[]; debts: GraphDebt[]; depositories: PlacedDepository[]; state: TableState };

function layOutAccounts(state: TableState): AccountLayout[] {
  const bankById = new Map(state.banks.map((bank) => [bank.id, bank]));
  const bars = {
    barsMode: state.barsMode, lengthPerMinor: state.lengthPerMinor, longestPart: state.longestPart,
    side: MONEY_SIDE * state.unit, nodeRadius: NODE_RADIUS * state.unit * state.bankSize,
  };
  return state.banks.flatMap((holder) => (
    [...(findGraphReplicaByEntityId(state.replicas, holder.id)?.state?.accounts ?? [])].flatMap(([peerId, account]): AccountLayout[] => {
      const peer = bankById.get(String(peerId).toLowerCase());
      if (!peer) return [];
      const [left, right] = holder.id < peer.id ? [holder, peer] : [peer, holder];
      return [layOutAccount(left, right, account.state.deltas, { ...bars, disputed: Boolean(account.activeDispute) }, state.deriveDelta)];
    })
  ));
}

/** Every Depository stands behind its own banks and clear of the others. */
function layOutDepositories(state: TableState): PlacedDepository[] {
  const side = MONEY_SIDE * state.unit;
  const blockLength = RESERVE_BLOCK_LENGTH * state.unit;
  const accountBlock = BigInt(Math.round(blockLength / (state.lengthPerMinor.get(state.reserveToken) ?? 1)));
  const reserveOf = (id: string): bigint => graphReserveValue(findGraphReplicaByEntityId(state.replicas, id)?.state?.reserves, String(state.reserveToken));
  // Accounts in two currencies write behind themselves too.
  const words = side * ([...state.replicas.values()].some(({ state: held }) => [...(held?.accounts?.values() ?? [])].some((account) => account.state.deltas.size > 1)) ? 4.4 : 1.9);
  const placed: PlacedDepository[] = [];
  for (const { name, members, waiting } of state.jurisdictions) {
    const banks = state.banks.filter((bank) => members.includes(bank.id)).sort((a, b) => a.position.x - b.position.x || a.position.y - b.position.y);
    if (banks.length === 0) continue;
    const holders = banks.map((bank) => ({ bank, reserve: reserveOf(bank.id) })).filter(({ reserve }) => state.recorded || reserve > 0n);
    const places = placeBays(holders.map(({ bank }) => bank.position.x), blockLength, side);
    const ground = new THREE.Box3().setFromPoints(banks.map((bank) => bank.position));
    const ends = places.length > 0 ? places.map(({ x }) => x) : [ground.min.x, ground.max.x];
    const middle = (Math.min(...ends) + Math.max(...ends)) / 2;
    const depository: Depository = {
      name, waiting, side, blockLength,
      tokenId: state.reserveToken,
      blockAmount: reserveBlockAmount(holders.map(({ reserve }) => reserve), accountBlock),
      bays: holders.map(({ bank, reserve }, index) => ({
        entityId: bank.id, reserve, x: places[index]!.x - middle, y: places[index]!.y,
      })),
    };
    const { width, depth } = depositorySize(depository);
    const center = new THREE.Vector3(middle, ground.max.y + NODE_RADIUS * state.unit * state.bankSize + words + depth / 2, ground.min.z - side / 2);
    for (const other of placed) {
      const reach = (width + depositorySize(other).width) / 2 + side * 2;
      if (Math.abs(other.center.y - center.y) < depth && Math.abs(other.center.x - center.x) < reach) center.x = other.center.x + reach;
    }
    placed.push({ ...depository, center });
  }
  return placed;
}

export function layOutTable(state: TableState): Table {
  return { state, accounts: layOutAccounts(state), debts: placeGraphDebts({ ...state, side: MONEY_SIDE * state.unit }), depositories: layOutDepositories(state) };
}

const bankPiece = (id: string): string => `bank:${id}`;
const accountPiece = ({ left, right }: AccountLayout): string => `account:${canonicalAccountId(left.id, right.id)}`;
const depositoryPiece = ({ name }: Depository): string => `depository:${name}`;

/** Banks and boxes with reserves. */
function tableSolids({ state, depositories }: Table): GraphSolid[] {
  const radius = NODE_RADIUS * state.unit * state.bankSize;
  const half = (MONEY_SIDE * state.unit) / 2;
  const around = [-radius, radius].flatMap((x) => [-radius, radius].flatMap((y) => [-half, half].map((z) => new THREE.Vector3(x, y, z))));
  return [
    ...state.banks.map((bank) => ({ id: bankPiece(bank.id), corners: around.map((corner) => corner.clone().add(bank.position)) })),
    ...depositories.flatMap((depository) => depositorySolids(depository).map(({ id, corners }) => ({ id, corners: corners.map((corner) => corner.add(depository.center)) }))),
  ];
}

/** What words keep off, unless they are about it. */
export const labelSolids = (table: Table): GraphSolid[] => [
  ...tableSolids(table),
  ...table.accounts.flatMap((layout) => accountSolids(layout).map((solid) => ({ ...solid, pale: table.state.fadeOf(accountPiece(layout)) === 1 }))),
  ...table.debts.map(debtSolid),
];

/** For the camera: the whole table, or the banks of the step's account before their reserves, which may run out of the picture. */
export function tableSubject(table: Table): Subject {
  const { subject, unit } = table.state;
  if (!subject) return { inside: tablePoints(table), around: [] };
  const ids = subject.split(':');
  const solids = tableSolids(table).filter(({ id }) => ids.includes(id.slice(id.lastIndexOf(':') + 1)));
  const inside = solids.flatMap(({ id, corners }) => {
    if (id.startsWith('bank:')) return corners;
    const box = new THREE.Box3().setFromPoints([...corners]);
    const middle = box.getCenter(new THREE.Vector3());
    return [-0.5, 0.5].map((end) => new THREE.Vector3(middle.x + end * RESERVE_BLOCK_LENGTH * unit, box.min.y, box.min.z));
  });
  return { inside, around: solids.flatMap(({ corners }) => corners) };
}

/** The outline of the table, for the light and the camera: these banks (or all) and the Depositories. */
export function tablePoints(table: Table, bankIds: ReadonlySet<string> | null = null): THREE.Vector3[] {
  const left = new Set(table.state.banks.filter((bank) => bankIds && !bankIds.has(bank.id)).map((bank) => bankPiece(bank.id)));
  return [
    ...tableSolids(table).filter(({ id }) => !left.has(id)).flatMap(({ corners }) => corners),
    ...table.depositories.flatMap(({ center, ...depository }) => {
      const { width, depth } = depositorySize(depository);
      return [-1, 1].flatMap((x) => [-1, 1].map((y) => new THREE.Vector3((x * width) / 2, (y * depth) / 2, 0).add(center)));
    }),
  ];
}

export function tablePieces({ state, accounts, debts, depositories }: Table): Piece[] {
  const piece = (id: string, picture: unknown[], draw: () => THREE.Object3D): Piece => {
    const fade = state.fadeOf(id);
    return { id, picture: JSON.stringify([...picture, fade]), draw: () => fadeObject(draw(), fade, id.startsWith('depository:')) };
  };
  return [
    ...state.banks.map((bank): Piece => {
      const size = state.unit * state.bankSize;
      const rings = state.marks.get(bank.id) ?? [];
      return piece(bankPiece(bank.id), [bank.position, size, bank.isFed, rings, bank.look, GRAPH_PALETTE.paper], () => {
        const disc = createBankPiece(bank.isFed, rings, bank.look);
        disc.position.copy(bank.position);
        disc.scale.setScalar(size);
        return disc;
      });
    }),
    ...accounts.map((layout): Piece => {
      const lines = state.marks.get(canonicalAccountId(layout.left.id, layout.right.id)) ?? [];
      return piece(accountPiece(layout), [accountPicture(layout), lines, GRAPH_PALETTE.paper], () => {
        const object = createAccountBars(layout);
        lines.forEach((color, index) => {
          const { side, nodeRadius } = layout.settings;
          const line = plainBlock({ length: layout.distance - nodeRadius * 2, depth: side * 0.1, height: side * 0.06 }, GRAPH_PALETTE.rail);
          line.material = new THREE.MeshBasicMaterial({ color });
          // Before the money as the viewer sees it, whichever way the account runs.
          const front = layout.right.position.x < layout.left.position.x ? 1 : -1;
          line.position.set(layout.distance / 2, front * side * (0.75 + index * 0.2), -side * 0.45);
          object.add(line);
        });
        return object;
      });
    }),
    ...debts.map((debt): Piece => piece(`debt:${debt.id}`, [debt.picture, GRAPH_PALETTE.paper], () => drawDebt(debt))),
    ...depositories.map((depository): Piece => {
      const { bays, blockAmount, blockLength, side, waiting, center } = depository;
      return piece(depositoryPiece(depository), [bays.map((bay) => [bay.x, bay.y, String(bay.reserve)]), String(blockAmount), blockLength, side, waiting.length, center, GRAPH_PALETTE.paper], () => {
        const object = drawDepository(depository);
        object.position.copy(center);
        return object;
      });
    }),
  ];
}

export type TableWords = GraphWords & {
  /** Second line under a bank's name, or nothing. */
  noteFor(entityId: string): string;
  headingOf(depository: string): DepositoryHeading;
  /** What this step did to a bank's reserve. */
  reserveChanges: ReadonlyMap<string, LabelLine>;
  /** Accounts whose amounts are written out. */
  speaks(account: string): boolean;
  reserveAmounts: boolean;
  /** A presentation writes out unused credit only where it shows one account alone. */
  everyPart: boolean;
};

export function tableLabels({ state, accounts, debts, depositories }: Table, words: TableWords): GraphLabel[] {
  const subjects = state.banks.filter((bank) => state.subject?.includes(bank.id));
  const radius = NODE_RADIUS * state.unit * state.bankSize;
  return [
    ...state.banks.flatMap((bank): GraphLabel[] => {
      const note = words.noteFor(bank.id);
      const tone = state.fadeOf(bankPiece(bank.id)) < 1 ? 'ink' : 'quiet';
      const name: GraphLabel = {
        id: `bank:${bank.id}`,
        lines: [{ text: words.nameOf(bank.id), tone, strong: true }, ...(note ? [{ text: note, tone: 'quiet' as const }] : [])],
        anchor: bank.position.clone().add(new THREE.Vector3(0, 0, (MONEY_SIDE * state.unit) / 2)), clear: radius, place: 'front', bothSides: true, on: true, along: new THREE.Vector3(1, 0, 0), rank: 0, solid: bankPiece(bank.id),
      };
      if (bank.look !== 'hub') return [name];
      // On a dark piece the name is light; beside it, on the paper, it is dark like any other.
      const onPiece: GraphLabel = { ...name, id: `on:${bank.id}`, lines: [{ text: words.nameOf(bank.id), tone: 'onInk', strong: true }], on: 'only' };
      return [onPiece, { ...name, on: false, insteadOf: onPiece.id }];
    }),
    ...accounts.filter((layout) => words.speaks(canonicalAccountId(layout.left.id, layout.right.id))).flatMap((layout) => accountLabels(layout, words, words.everyPart)),
    // Without words like every piece that the step leaves alone, but never pale.
    ...debts.filter((debt) => words.reserveAmounts || words.speaks(canonicalAccountId(debt.debtorId, debt.creditorId))).map((debt) => debtLabel(debt, words)),
    ...depositories.flatMap((depository) => depositoryLabels(depository, {
      words, heading: words.headingOf(depository.name), changes: words.reserveChanges, amounts: words.reserveAmounts, center: depository.center, turned: state.turned,
      near: subjects.length > 0 ? subjects.reduce((sum, bank) => sum + bank.position.x, 0) / subjects.length - depository.center.x : null,
    })),
  ];
}
