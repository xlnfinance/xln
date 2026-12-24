/**
 * The only motion of the model: the difference between two committed frames, eased. Everything
 * the bars are made of moves (collateral, Δ, credit limits, holds), and so do reserves and
 * on-chain debts; nothing that stayed the same does. Also measures the stage ruler.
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
    leftHold: lerpBigInt(from.leftHold, to.leftHold, easedT),
    rightHold: lerpBigInt(from.rightHold, to.rightHold, easedT),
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

const holderOf = (key: string, replica: GraphReplicaLike): string => String(replica.entityId || key.split(':')[0] || '').toLowerCase();

const accountKey = (holder: string, peer: string): string => [holder, peer.toLowerCase()].sort().join(':');

export function interpolateGraphReplicas(
  fromMap: ReadonlyMap<string, GraphReplicaLike>,
  toMap: ReadonlyMap<string, GraphReplicaLike>,
  rawT: number,
): Map<string, GraphReplicaLike> {
  const easedT = smoothstep(rawT);
  const fromByBank = new Map([...fromMap].map(([key, replica]) => [holderOf(key, replica), replica]));
  // An account may be read from the other bank's copy on the next step; it is still the same account.
  const fromAccounts = new Map([...fromByBank].flatMap(([holder, replica]) => (
    [...(replica.state?.accounts ?? [])].map(([peer, account]): [string, GraphAccountViewLike] => [accountKey(holder, peer), account])
  )));
  return new Map([...toMap].map(([key, target]): [string, GraphReplicaLike] => {
    const holder = holderOf(key, target);
    const source = fromByBank.get(holder);
    if (!source || !target.state) return [key, target];
    const accounts = new Map([...(target.state.accounts ?? [])].map(([peer, account]): [string, GraphAccountViewLike] => (
      [peer, interpolateAccount(fromAccounts.get(accountKey(holder, peer)), account, easedT)]
    )));
    const reserves = interpolateReserves(
      source.state?.reserves as ReadonlyMap<string, bigint> | undefined,
      target.state.reserves as ReadonlyMap<string, bigint> | undefined,
      easedT,
    );
    const debts = interpolateDebts(source.state, target.state, easedT);
    return [key, { ...target, state: { ...target.state, accounts, ...(reserves ? { reserves } : {}), ...(debts ? { debts } : {}) } }];
  }));
}

const inText = (value: unknown): string => JSON.stringify(value, (_, part: unknown) => (typeof part === 'bigint' ? String(part) : part));

/** Everything about an account that its bar shows. */
const accountMoney = (account: GraphAccountViewLike): unknown[] => [
  Boolean(account.activeDispute),
  [...account.state.deltas].map(([tokenId, { collateral, ondelta, offdelta, leftCreditLimit, rightCreditLimit, leftHold, rightHold }]) => (
    [tokenId, collateral, ondelta + offdelta, leftCreditLimit, rightCreditLimit, leftHold, rightHold]
  )),
];

/** Everything about the money that the table shows. Equal pictures need no motion. */
export const moneyPicture = (replicas: ReadonlyMap<string, GraphReplicaLike>): string => inText([...replicas].map(([key, replica]) => [
  holderOf(key, replica),
  replica.state?.reserves instanceof Map ? [...replica.state.reserves] : replica.state?.reserves,
  [...(replica.state?.accounts ?? [])].map(([peer, account]) => [peer, accountMoney(account)]),
  (replica.state as { debts?: unknown } | null | undefined)?.debts,
]));

/** Ids of the accounts whose bars differ between two frames. */
export function changedAccounts(before: ReadonlyMap<string, GraphReplicaLike>, after: ReadonlyMap<string, GraphReplicaLike>): string[] {
  const picturesOf = (replicas: ReadonlyMap<string, GraphReplicaLike>): Map<string, string> => new Map([...replicas].flatMap(([key, replica]) => (
    [...(replica.state?.accounts ?? [])].map(([peer, account]): [string, string] => [accountKey(holderOf(key, replica), peer), inText(accountMoney(account))])
  )));
  if (before.size === 0) return [];
  const old = picturesOf(before);
  return [...picturesOf(after)].filter(([id, picture]) => old.get(id) !== picture).map(([id]) => id);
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
