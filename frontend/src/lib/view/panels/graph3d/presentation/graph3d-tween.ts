/**
 * Smooth 60-FPS interpolation of canonical R/E/A visual state between adjacent timeline steps,
 * plus optical dollar-to-pixel scale measurement for the stage ruler.
 *
 * Pure read-side tweening over materialized GraphReplicaLike snapshots:
 * - Account deltas (`collateral`, `ondelta`, `offdelta`, credit limits) glide smoothly so `|Δ|`
 *   visibly slides along stationary capacity cylinders without flying dots.
 * - Entity reserves and on-chain debts ease smoothly so spheres and debt bars grow/shrink cleanly.
 */

import * as THREE from 'three';
import type { Delta } from '@xln/core/node/api/public/runtime-module';
import type { GraphAccountViewLike, GraphReplicaLike } from '../graph3d-helpers';

const smoothstep = (rawT: number): number => {
  const clamped = Math.max(0, Math.min(1, rawT));
  return clamped * clamped * (3 - 2 * clamped);
};

const lerpBigInt = (from: bigint, to: bigint, easedT: number): bigint => {
  if (from === to) return to;
  const scale = 10_000;
  const ratio = BigInt(Math.round(easedT * scale));
  return from + ((to - from) * ratio) / BigInt(scale);
};

function interpolateDelta(from: Delta | undefined, to: Delta, easedT: number): Delta {
  if (!from) return to;
  return {
    ...to,
    collateral: lerpBigInt(from.collateral, to.collateral, easedT),
    ondelta: lerpBigInt(from.ondelta, to.ondelta, easedT),
    offdelta: lerpBigInt(from.offdelta, to.offdelta, easedT),
    leftCreditLimit: lerpBigInt(from.leftCreditLimit, to.leftCreditLimit, easedT),
    rightCreditLimit: lerpBigInt(from.rightCreditLimit, to.rightCreditLimit, easedT),
  };
}

function interpolateAccount(
  fromAcc: GraphAccountViewLike | undefined,
  toAcc: GraphAccountViewLike,
  easedT: number,
): GraphAccountViewLike {
  if (!fromAcc?.state?.deltas || !toAcc.state?.deltas) return toAcc;
  const deltas = new Map<number, Delta>();
  for (const [tokenId, targetDelta] of toAcc.state.deltas.entries()) {
    deltas.set(tokenId, interpolateDelta(fromAcc.state.deltas.get(tokenId), targetDelta, easedT));
  }
  return { ...toAcc, state: { ...toAcc.state, deltas } };
}

function interpolateReserves(
  fromRes: ReadonlyMap<string, bigint> | undefined,
  toRes: ReadonlyMap<string, bigint> | undefined,
  easedT: number,
): Map<string, bigint> | undefined {
  if (!toRes) return undefined;
  const out = new Map<string, bigint>();
  const keys = new Set<string>([...(fromRes?.keys() ?? []), ...toRes.keys()]);
  for (const key of keys) {
    const a = BigInt(fromRes?.get(key) ?? 0n);
    const b = BigInt(toRes.get(key) ?? 0n);
    out.set(key, lerpBigInt(a, b, easedT));
  }
  return out;
}

function interpolateDebts(fromState: unknown, toState: unknown, easedT: number): unknown[] | undefined {
  const toDebts = (toState as { debts?: unknown[] } | undefined)?.debts;
  const fromDebts = (fromState as { debts?: unknown[] } | undefined)?.debts;
  if (!Array.isArray(toDebts) && !Array.isArray(fromDebts)) return undefined;
  const targetList = Array.isArray(toDebts) ? toDebts : [];
  const sourceList = Array.isArray(fromDebts) ? fromDebts : [];
  return targetList.map((entry) => {
    if (!entry || typeof entry !== 'object') return entry;
    const rec = entry as Record<string, unknown>;
    const match = sourceList.find(
      (cand) =>
        cand &&
        typeof cand === 'object' &&
        (cand as Record<string, unknown>)['creditor'] === rec['creditor'] &&
        (cand as Record<string, unknown>)['tokenId'] === rec['tokenId'] &&
        (cand as Record<string, unknown>)['queueIndex'] === rec['queueIndex'],
    ) as Record<string, unknown> | undefined;
    const fromRem = typeof match?.['remaining'] === 'bigint' ? match['remaining'] : 0n;
    const toRem = typeof rec['remaining'] === 'bigint' ? rec['remaining'] : 0n;
    return { ...rec, remaining: lerpBigInt(fromRem, toRem, easedT) };
  });
}

function interpolateOneReplica(fromReplica: GraphReplicaLike | undefined, toReplica: GraphReplicaLike, easedT: number): GraphReplicaLike {
  if (!fromReplica || !toReplica.state) return toReplica;
  const accounts = new Map<string, GraphAccountViewLike>();
  for (const [peerId, toAcc] of toReplica.state.accounts?.entries() ?? []) {
    accounts.set(peerId, interpolateAccount(fromReplica.state?.accounts?.get(peerId), toAcc, easedT));
  }
  const reserves = interpolateReserves(
    fromReplica.state?.reserves as ReadonlyMap<string, bigint> | undefined,
    toReplica.state.reserves as ReadonlyMap<string, bigint> | undefined,
    easedT,
  );
  const debts = interpolateDebts(fromReplica.state, toReplica.state, easedT);
  return {
    ...toReplica,
    state: { ...toReplica.state, accounts, ...(reserves ? { reserves } : {}), ...(debts ? { debts } : {}) },
  };
}

export function interpolateGraphReplicas(
  fromMap: ReadonlyMap<string, GraphReplicaLike>,
  toMap: ReadonlyMap<string, GraphReplicaLike>,
  rawT: number,
): Map<string, GraphReplicaLike> {
  const easedT = smoothstep(rawT);
  const byEntityFrom = new Map<string, GraphReplicaLike>();
  for (const [key, replica] of fromMap.entries()) {
    const entityId = String(replica.entityId || key.split(':')[0] || '').toLowerCase();
    if (entityId) byEntityFrom.set(entityId, replica);
  }
  const result = new Map<string, GraphReplicaLike>();
  for (const [key, toReplica] of toMap.entries()) {
    const entityId = String(toReplica.entityId || key.split(':')[0] || '').toLowerCase();
    result.set(key, interpolateOneReplica(byEntityFrom.get(entityId), toReplica, easedT));
  }
  return result;
}

export type StageScaleRuler = { label: string; widthPx: number };

const RULER_CANDIDATES: ReadonlyArray<{ whole: number; text: string }> = [
  { whole: 50_000, text: '50K' },
  { whole: 100_000, text: '100K' },
  { whole: 250_000, text: '250K' },
  { whole: 500_000, text: '500K' },
  { whole: 1_000_000, text: '1M' },
  { whole: 10, text: '10' },
  { whole: 50, text: '50' },
  { whole: 100, text: '100' },
];

/** Measures exact screen pixels for a round token amount at the camera's target plane. */
export function computeStageScaleRuler(
  camera: THREE.PerspectiveCamera,
  target: THREE.Vector3,
  viewportHeightPx: number,
  unitPerMinor: number,
  decimals: number,
  symbol: string,
): StageScaleRuler | null {
  if (viewportHeightPx <= 0 || unitPerMinor <= 0) return null;
  const distance = Math.max(1, camera.position.distanceTo(target));
  const vFovRad = THREE.MathUtils.degToRad(camera.fov / Math.max(0.01, camera.zoom));
  const worldHeight = 2 * distance * Math.tan(vFovRad / 2);
  if (worldHeight <= 0) return null;
  const pxPerWorldUnit = viewportHeightPx / worldHeight;
  const pxPerWholeToken = unitPerMinor * 10 ** decimals * pxPerWorldUnit;
  if (!Number.isFinite(pxPerWholeToken) || pxPerWholeToken <= 0) return null;
  let best: StageScaleRuler | null = null;
  let bestScore = Infinity;
  for (const candidate of RULER_CANDIDATES) {
    const widthPx = candidate.whole * pxPerWholeToken;
    if (widthPx < 44 || widthPx > 180) continue;
    const score = Math.abs(widthPx - 96);
    if (score < bestScore) {
      bestScore = score;
      best = { label: `${candidate.text} ${symbol}`, widthPx: Math.round(widthPx) };
    }
  }
  return best;
}
