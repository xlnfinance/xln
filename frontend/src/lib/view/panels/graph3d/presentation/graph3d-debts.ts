/**
 * Unpaid obligations queued on-chain in Depository.sol (`entity.state.debts`).
 *
 * When an unsecured claim is settled against an empty reserve, the account goes to zero and
 * the unpaid rest enters the debtor's first-come queue. It is drawn as a solid red block on
 * the same money scale, beside the account it came from, until reserve inflows pay it down.
 */

import * as THREE from 'three';
import { brokenBar, layAlong, outwardPlace, type BarEndpoint, type GraphWords } from '#lib/network3d/AccountBarRenderer.ts';
import type { GraphLabel, GraphSolid } from '#lib/network3d/model/graphLabels.ts';
import { GRAPH_PALETTE } from '#lib/network3d/model/graphPalette.ts';
import { solidBlocks } from '#lib/network3d/model/modelParts.ts';
import type { GraphReplicaLike } from '../graph3d-helpers';

export type RawDebtEntry = {
  tokenId: number;
  creditor: string;
  remaining: bigint;
  queueIndex?: number;
};

export type AggregatedDebtEdge = {
  debtorId: string;
  creditorId: string;
  tokenId: number;
  remaining: bigint;
  firstQueueIndex: number;
};

const readDebts = (replica: GraphReplicaLike): RawDebtEntry[] => {
  const raw = (replica.state as { debts?: unknown } | undefined)?.debts;
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((entry): RawDebtEntry[] => {
    if (!entry || typeof entry !== 'object') return [];
    const rec = entry as Record<string, unknown>;
    const creditor = String(rec['creditor'] ?? '').trim().toLowerCase();
    const tokenId = Number(rec['tokenId'] ?? 0);
    const remaining = typeof rec['remaining'] === 'bigint' ? rec['remaining'] : BigInt(Number(rec['remaining'] ?? 0));
    if (!creditor || tokenId <= 0 || remaining <= 0n) return [];
    const queueIndex = Number.isFinite(Number(rec['queueIndex'])) ? Number(rec['queueIndex']) : 0;
    return [{ tokenId, creditor, remaining, queueIndex }];
  });
};

export function collectGraphDebtEdges(replicas: ReadonlyMap<string, GraphReplicaLike>): AggregatedDebtEdge[] {
  const byKey = new Map<string, AggregatedDebtEdge>();
  for (const [replicaKey, replica] of replicas.entries()) {
    const debtorId = String(replica.entityId || replicaKey.split(':')[0] || '').trim().toLowerCase();
    if (!debtorId) continue;
    for (const debt of readDebts(replica)) {
      const key = `${debtorId}:${debt.creditor}:${debt.tokenId}`;
      const existing = byKey.get(key);
      if (existing) {
        existing.remaining += debt.remaining;
        existing.firstQueueIndex = Math.min(existing.firstQueueIndex, debt.queueIndex ?? 0);
      } else {
        byKey.set(key, {
          debtorId,
          creditorId: debt.creditor,
          tokenId: debt.tokenId,
          remaining: debt.remaining,
          firstQueueIndex: debt.queueIndex ?? 0,
        });
      }
    }
  }
  return [...byKey.values()].sort((a, b) => a.firstQueueIndex - b.firstQueueIndex || a.tokenId - b.tokenId);
}

/** A debt on the table: a red block beside the account of its two banks. */
export type GraphDebt = AggregatedDebtEdge & { id: string; picture: string; debtor: BarEndpoint; creditor: BarEndpoint; length: number; broken: boolean; side: number };

export function placeGraphDebts(options: {
  banks: readonly BarEndpoint[];
  replicas: ReadonlyMap<string, GraphReplicaLike>;
  side: number;
  lengthPerMinor: ReadonlyMap<number, number>;
  longestPart: number;
}): GraphDebt[] {
  const { side } = options;
  const bankById = new Map(options.banks.map((bank) => [bank.id, bank]));
  return collectGraphDebtEdges(options.replicas).flatMap((edge): GraphDebt[] => {
    const debtor = bankById.get(edge.debtorId);
    const creditor = bankById.get(edge.creditorId);
    const wanted = Number(edge.remaining) * (options.lengthPerMinor.get(edge.tokenId) ?? 0);
    const length = Math.min(wanted, options.longestPart);
    if (!debtor || !creditor || length <= 0.02) return [];
    return [{
      ...edge, debtor, creditor, length, broken: length < wanted, side,
      id: `${edge.debtorId}:${edge.creditorId}:${edge.tokenId}`,
      picture: JSON.stringify([debtor.position, creditor.position, length, length < wanted, side]),
    }];
  });
}

const debtFrame = ({ debtor, creditor, side }: GraphDebt): { frame: THREE.Group; along: THREE.Vector3; at: THREE.Vector3 } => {
  const frame = new THREE.Group();
  const along = layAlong(frame, debtor.position, creditor.position);
  return { frame, along, at: new THREE.Vector3(debtor.position.distanceTo(creditor.position) / 2, side * 1.9, 0) };
};

export function drawDebt(debt: GraphDebt): THREE.Object3D {
  const { frame, at } = debtFrame(debt);
  frame.name = 'xln-onchain-debt';
  const { length, places } = debt.broken ? brokenBar(debt.length, debt.side) : { length: debt.length, places: [new THREE.Vector3()] };
  const block = solidBlocks({ length, depth: debt.side, height: debt.side }, places, GRAPH_PALETTE.debt);
  block.position.copy(at);
  frame.add(block);
  return frame;
}

const solidId = ({ id }: GraphDebt): string => `debt:${id}`;

/** The block of a debt, which words about anything else keep off. */
export function debtSolid(debt: GraphDebt): GraphSolid {
  const { frame, at } = debtFrame(debt);
  return {
    id: solidId(debt),
    corners: [-0.5, 0.5].flatMap((x) => [-0.5, 0.5].flatMap((y) => [-0.5, 0.5].map((z) => (
      new THREE.Vector3(x * debt.length, y * debt.side, z * debt.side).add(at).applyMatrix4(frame.matrix)
    )))),
  };
}

export function debtLabel(debt: GraphDebt, words: GraphWords): GraphLabel {
  const { frame, along, at } = debtFrame(debt);
  return {
    id: solidId(debt), solid: solidId(debt),
    lines: [
      { text: `${words.nameOf(debt.debtorId)}'s debt to ${words.nameOf(debt.creditorId)}`, tone: 'debt' },
      { text: words.amount(debt.tokenId, debt.remaining), tone: 'debt', strong: true },
      ...(debt.broken ? [{ text: 'longer than drawn', tone: 'debt' as const }] : []),
    ],
    anchor: at.clone().applyMatrix4(frame.matrix), clear: debt.side * 0.88, place: outwardPlace(frame, at.y), bothSides: true, along, rank: 1,
  };
}
