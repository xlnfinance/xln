/**
 * 3D rendering of unpaid obligations queued on-chain in Depository.sol (`entity.state.debts`).
 *
 * When an unsecured account claim finalizes against an empty bank reserve, off-chain delta
 * settles to zero and the unpaid balance enters the debtor's on-chain FIFO debt queue.
 * Rendering each queued debt at the exact same linear dollar scale (`remaining * barScale`)
 * keeps every unpaid dollar physically visible on stage until reserve inflows pay it down.
 */

import * as THREE from 'three';
import { ONCHAIN_DEBT_COLOR, type BarEndpoint } from '#lib/network3d/AccountBarRenderer.ts';
import {
  createAccountAnnotation,
  resolveAnnotationAnchor,
  type AccountAnnotationContext,
  type AnnotationLine,
} from '#lib/network3d/timeline/accountAnnotation.ts';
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

function perpendicularOffset(direction: THREE.Vector3, amount: number): THREE.Vector3 {
  let perp = new THREE.Vector3().crossVectors(direction, new THREE.Vector3(0, 0, 1));
  if (perp.lengthSq() < 1e-4) perp = new THREE.Vector3().crossVectors(direction, new THREE.Vector3(0, 1, 0));
  return perp.normalize().multiplyScalar(amount);
}

function createDebtCylinder(length: number, radius: number, center: THREE.Vector3, axis: THREE.Vector3): THREE.Group {
  const group = new THREE.Group();
  const body = new THREE.Mesh(
    new THREE.CylinderGeometry(radius, radius, length, 24),
    new THREE.MeshStandardMaterial({
      color: ONCHAIN_DEBT_COLOR,
      roughness: 0.36,
      metalness: 0.14,
      emissive: new THREE.Color(ONCHAIN_DEBT_COLOR).multiplyScalar(0.5),
    }),
  );
  body.position.copy(center);
  body.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), axis);
  group.add(body);
  const ringCount = Math.min(5, Math.max(2, Math.floor(length / (radius * 4.5)) + 1));
  for (let idx = 0; idx < ringCount; idx += 1) {
    const ratio = ringCount === 1 ? 0 : idx / (ringCount - 1) - 0.5;
    const ring = new THREE.Mesh(
      new THREE.TorusGeometry(radius * 1.18, radius * 0.09, 10, 28),
      new THREE.MeshBasicMaterial({ color: 0xfca5a5, transparent: true, opacity: 0.82 }),
    );
    ring.position.copy(center).add(axis.clone().multiplyScalar(ratio * length * 0.84));
    ring.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, 1), axis);
    group.add(ring);
  }
  return group;
}

function buildSingleDebtGroup(
  debtor: BarEndpoint,
  creditor: BarEndpoint,
  edge: AggregatedDebtEdge,
  radius: number,
  barScale: number,
  annotation?: AccountAnnotationContext | null,
): THREE.Group | null {
  const length = Number(edge.remaining) * barScale;
  if (length <= 0.02) return null;
  const axis = new THREE.Vector3().subVectors(creditor.position, debtor.position).normalize();
  const center = debtor.position.clone().lerp(creditor.position, 0.5).add(perpendicularOffset(axis, radius * 3.0));
  const debtGroup = createDebtCylinder(length, radius, center, axis);
  debtGroup.name = 'xln-onchain-debt-bar';
  if (annotation) {
    const sym = annotation.symbolOf(edge.tokenId);
    const amt = annotation.formatAmount(edge.tokenId, edge.remaining);
    const text = `${annotation.labelFor(debtor.id)} owes ${annotation.labelFor(creditor.id)} ${amt}${sym !== 'USDC' ? ` ${sym}` : ''} · queued #${edge.firstQueueIndex + 1}`;
    const lines: AnnotationLine[] = [{ text, tone: 'debt' }];
    const anchor = resolveAnnotationAnchor(debtor.position, creditor.position, radius * 1.4, annotation.lineHeight, 1, Math.max(2.8, text.length * 0.56), annotation.networkCenter);
    debtGroup.add(createAccountAnnotation(lines, anchor, annotation.lineHeight));
  }
  return debtGroup;
}

export function buildGraphDebtVisuals(options: {
  graphWorld: THREE.Group;
  entities: readonly BarEndpoint[];
  replicas: ReadonlyMap<string, GraphReplicaLike>;
  barRadiusScale: number;
  capacityScale: ReadonlyMap<number, number> | null;
  portfolioScale: number;
  getTokenDecimals(tokenId: number): number;
  annotation?: AccountAnnotationContext | null;
}): THREE.Group[] {
  const edges = collectGraphDebtEdges(options.replicas);
  if (edges.length === 0) return [];
  const entityById = new Map(options.entities.map((entity) => [entity.id.toLowerCase(), entity]));
  const radius = 0.2 * options.barRadiusScale * 0.8;
  const groups: THREE.Group[] = [];
  for (const edge of edges) {
    const debtor = entityById.get(edge.debtorId);
    const creditor = entityById.get(edge.creditorId);
    if (!debtor || !creditor) continue;
    const decimals = options.getTokenDecimals(edge.tokenId);
    const barScale = options.capacityScale ? options.capacityScale.get(edge.tokenId) ?? 0 : (0.00001 / 10 ** decimals) * (options.portfolioScale / 5000);
    const group = buildSingleDebtGroup(debtor, creditor, edge, radius, barScale, options.annotation);
    if (!group) continue;
    options.graphWorld.add(group);
    groups.push(group);
  }
  return groups;
}
