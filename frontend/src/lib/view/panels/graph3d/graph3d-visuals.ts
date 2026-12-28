import * as THREE from 'three';
import type { Delta } from '@xln/core/node/api/public/runtime-module';
import { toDerivedAccountData, type DerivedAccountData } from '#lib/network3d/derivedAccount.ts';
import { GRAPH_PALETTE } from '#lib/network3d/model/graphPalette.ts';
import { roundPiece } from '#lib/network3d/model/modelParts.ts';
import type { GraphEntityData, GraphEntityProfile, GraphXLNRuntime } from './graph3d-types';
import type { GraphAccountViewLike, GraphReplicaLike } from './graph3d-helpers';
import { MONEY_SIDE, NODE_RADIUS } from './graph3d-stage';

export function getAccountTokenDelta(
  account: { state: { deltas: Map<number, Delta> } } | null | undefined,
  tokenId: number,
): Delta | null {
  return account?.state.deltas.get(tokenId) ?? null;
}

export function deriveGraphEntry(
  runtime: GraphXLNRuntime | null | undefined,
  tokenDelta: unknown,
  isLeft: boolean,
): DerivedAccountData {
  if (!runtime?.deriveDelta) throw new Error('FINTECH-SAFETY: xlnFunctions.deriveDelta not available');
  if (!tokenDelta) throw new Error('FINTECH-SAFETY: Cannot derive from null token delta');
  return toDerivedAccountData(runtime.deriveDelta(tokenDelta as never, isLeft));
}

export function graphAccountMempoolCount(account: GraphAccountViewLike | null | undefined): number {
  const projectedCount = Number(account?.mempoolCount);
  if (Number.isSafeInteger(projectedCount) && projectedCount >= 0) return projectedCount;
  return Array.isArray(account?.mempool) ? account.mempool.length : 0;
}

type Position = { x: number; y: number; z: number };

/** Where a bank stands: dragged there by hand, then stated by the runtime, then laid out. */
export function resolveBankPosition(options: {
  profile: GraphEntityProfile;
  index: number;
  total: number;
  layoutPosition: Position | undefined;
  replica: GraphReplicaLike | null | undefined;
  userPosition: Position | undefined;
  persistedPosition: (Position & { jurisdiction: string }) | undefined;
  defaultJurisdiction: string;
  resolveJMachinePosition(jurisdiction: string): Position | null;
}): THREE.Vector3 {
  const beside = ({ x, y, z }: Position, jurisdiction: string): THREE.Vector3 => {
    const origin = options.resolveJMachinePosition(jurisdiction) ?? { x: 0, y: 0, z: 0 };
    return new THREE.Vector3(origin.x + x, origin.y + y, origin.z + z);
  };
  const { userPosition, persistedPosition } = options;
  if (persistedPosition && !userPosition) return beside(persistedPosition, persistedPosition.jurisdiction);
  const own = options.replica?.position;
  if (own && !userPosition) return beside(own, own.jurisdiction || options.defaultJurisdiction);
  const stated = userPosition ?? options.profile.metadata?.position ?? options.layoutPosition;
  if (stated) return new THREE.Vector3(stated.x, stated.y, stated.z);
  const angle = (options.index / options.total) * Math.PI * 2;
  return new THREE.Vector3(Math.cos(angle) * 30, Math.sin(angle) * 30, 0);
}

/** A bank. `rings` lie around it: the reader's selection, the pointer, the runtime a step belongs to. */
export function createBankPiece(isFed: boolean, rings: readonly number[], look?: GraphEntityData['look']): THREE.Mesh {
  const piece = roundPiece(NODE_RADIUS, MONEY_SIDE, look === 'hub' ? GRAPH_PALETTE.ink : GRAPH_PALETTE.model);
  if (look === 'crowd') {
    for (const [x, y] of [[0.42, 0.3], [-0.42, 0.36]] as const) {
      const behind = roundPiece(NODE_RADIUS, MONEY_SIDE * 0.7, GRAPH_PALETTE.model);
      behind.position.set(x * NODE_RADIUS, y * NODE_RADIUS, -MONEY_SIDE * 0.15);
      piece.add(behind);
    }
  }
  if (isFed) {
    const plinth = roundPiece(NODE_RADIUS * 1.5, MONEY_SIDE * 0.3, GRAPH_PALETTE.model);
    plinth.position.z = -MONEY_SIDE * 0.35;
    piece.add(plinth);
  }
  rings.forEach((color, index) => {
    const ring = new THREE.Mesh(
      new THREE.TorusGeometry(NODE_RADIUS * (1.22 + index * 0.14), MONEY_SIDE * 0.05, 10, 72),
      new THREE.MeshBasicMaterial({ color }),
    );
    ring.position.z = -MONEY_SIDE * 0.45;
    piece.add(ring);
  });
  return piece;
}

export function createGraphGrid(
  color: THREE.ColorRepresentation,
  opacity: number,
  size: number,
  divisions: number,
): THREE.GridHelper {
  const grid = new THREE.GridHelper(size, Math.max(1, Math.floor(divisions)), color, color);
  grid.material.opacity = opacity;
  grid.material.transparent = true;
  grid.rotation.x = Math.PI / 2;
  return grid;
}

/** A final block darkens the grid for about a second: 0.6 at first, then 5% less every sixtieth of a second. */
export function gridPulse(ageMs: number): number {
  const pulse = 0.6 * 0.95 ** (ageMs / (1000 / 60));
  return pulse < 0.01 ? 0 : pulse;
}

export function buildSimpleRadialLayout(
  profiles: GraphEntityProfile[],
  connectionMap: Map<string, Set<string>>,
  compareIds: (left: string, right: string) => number,
): Map<string, THREE.Vector3> {
  const positions = new Map<string, THREE.Vector3>();
  const connectionCounts = new Map(
    profiles.map(profile => [profile.entityId, connectionMap.get(profile.entityId)?.size || 0]),
  );
  const sorted = [...profiles].sort((left, right) => {
    const countDifference = (connectionCounts.get(right.entityId) || 0) - (connectionCounts.get(left.entityId) || 0);
    return countDifference || compareIds(left.entityId, right.entityId);
  });
  const angleStep = (Math.PI * 2) / profiles.length;
  sorted.forEach((profile, index) => {
    const degree = connectionCounts.get(profile.entityId) || 0;
    const radius = degree > 0 ? Math.max(5, 50 / (degree + 1)) : 50;
    positions.set(
      profile.entityId,
      new THREE.Vector3(Math.cos(index * angleStep) * radius, Math.sin(index * angleStep) * radius, 0),
    );
  });
  return positions;
}
