/**
 * Solvency and Bilateral Account Conservation Checks
 */

import type { RuntimeReplica } from '../../runtime/types';
import type { JAdapter } from '../../jurisdiction/adapter/types';
import { deriveDelta } from '../../account/utils';
import { isLeftEntity } from '../../entity/id';

function assertSettledPairEqual(
  leftDeltas: ReadonlyMap<number, {
    collateral: bigint;
    ondelta: bigint;
    offdelta: bigint;
    leftCreditLimit: bigint;
    rightCreditLimit: bigint;
    leftHold: bigint;
    rightHold: bigint;
  }>,
  rightDeltas: typeof leftDeltas,
  leftId: string,
  rightId: string,
  label: string,
): void {
  const allTokens = new Set<number>([...leftDeltas.keys(), ...rightDeltas.keys()]);
  for (const tokenId of allTokens) {
    const l = leftDeltas.get(tokenId);
    const r = rightDeltas.get(tokenId);
    if (
      (l?.collateral ?? 0n) !== (r?.collateral ?? 0n) ||
      (l?.ondelta ?? 0n) !== (r?.ondelta ?? 0n) ||
      (l?.offdelta ?? 0n) !== (r?.offdelta ?? 0n) ||
      (l?.leftCreditLimit ?? 0n) !== (r?.leftCreditLimit ?? 0n) ||
      (l?.rightCreditLimit ?? 0n) !== (r?.rightCreditLimit ?? 0n) ||
      (l?.leftHold ?? 0n) !== (r?.leftHold ?? 0n) ||
      (l?.rightHold ?? 0n) !== (r?.rightHold ?? 0n)
    ) {
      throw new Error(`CONSERVATION_BILATERAL_MISMATCH:${label}:${leftId.slice(0, 10)}:${rightId.slice(0, 10)}:${tokenId}`);
    }
  }
}

function assertSameSiblingReplica(
  primary: NonNullable<ReturnType<RuntimeReplica['state']['eReplicas']['get']>>,
  sibling: NonNullable<ReturnType<RuntimeReplica['state']['eReplicas']['get']>>,
  label: string,
): void {
  const idShort = primary.state.entityId.slice(0, 10);
  for (const tokenId of new Set<number>([...primary.state.reserves.keys(), ...sibling.state.reserves.keys()])) {
    if ((primary.state.reserves.get(tokenId) ?? 0n) !== (sibling.state.reserves.get(tokenId) ?? 0n)) {
      throw new Error(`CONSERVATION_RESERVE_REPLICA_MISMATCH:${label}:${idShort}:${tokenId}`);
    }
  }
  if (primary.state.height !== sibling.state.height) return;
  for (const [counterpartyId, account] of primary.state.accounts) {
    if (account.pendingFrame) continue;
    const siblingAccount = [...sibling.state.accounts.entries()].find(
      ([id]) => id.toLowerCase() === counterpartyId.toLowerCase(),
    )?.[1];
    if (!siblingAccount) {
      throw new Error(`CONSERVATION_REPLICA_ACCOUNT_MISSING:${label}:${idShort}:${counterpartyId.slice(0, 10)}`);
    }
  }
}

/** Verify non-negative balances/limits and paired bilateral delta equality across all local replicas. */
export function checkAccountConservation(env: RuntimeReplica, label: string): void {
  const replicasByEntity = new Map<string, Array<NonNullable<ReturnType<RuntimeReplica['state']['eReplicas']['get']>>>>();
  for (const replica of env.state.eReplicas.values()) {
    const key = replica.state.entityId.toLowerCase();
    const list = replicasByEntity.get(key) ?? [];
    for (const existing of list) {
      assertSameSiblingReplica(existing, replica, label);
      assertSameSiblingReplica(replica, existing, label);
    }
    list.push(replica);
    replicasByEntity.set(key, list);
  }
  for (const [replicaKey, replica] of env.state.eReplicas) {
    for (const [tokenId, amount] of replica.state.reserves) {
      if (amount < 0n) throw new Error(`CONSERVATION_NEGATIVE_RESERVE:${label}:${replicaKey}:${tokenId}:${amount}`);
    }
    const selfIdLower = replica.state.entityId.toLowerCase();
    for (const [counterpartyId, account] of replica.state.accounts) {
      for (const [tokenId, delta] of account.state.deltas) {
        if (delta.collateral < 0n || delta.leftCreditLimit < 0n || delta.rightCreditLimit < 0n || delta.leftHold < 0n || delta.rightHold < 0n) {
          throw new Error(`CONSERVATION_NEGATIVE_ACCOUNT_FIELD:${label}:${replicaKey}:${counterpartyId}:${tokenId}`);
        }
      }
      if (account.pendingFrame || !isLeftEntity(replica.state.entityId, counterpartyId)) continue;
      for (const peerReplica of replicasByEntity.get(counterpartyId.toLowerCase()) ?? []) {
        const peerAccount = [...peerReplica.state.accounts.entries()].find(([id]) => id.toLowerCase() === selfIdLower)?.[1];
        if (peerAccount && !peerAccount.pendingFrame) {
          assertSettledPairEqual(account.state.deltas, peerAccount.state.deltas, replica.state.entityId, counterpartyId, label);
        }
      }
    }
  }
}

/** Sum reserves and locked bilateral collateral per tokenId, deduplicated by entityId and ordered pair. */
export function computeTokenSupply(env: RuntimeReplica): Map<number, bigint> {
  const byToken = new Map<number, bigint>();
  const seenEntities = new Set<string>();
  const seenPairs = new Set<string>();
  for (const replica of env.state.eReplicas.values()) {
    const entityKey = replica.state.entityId.toLowerCase();
    if (seenEntities.has(entityKey)) continue;
    seenEntities.add(entityKey);
    for (const [tokenId, amount] of replica.state.reserves) {
      byToken.set(tokenId, (byToken.get(tokenId) ?? 0n) + amount);
    }
    for (const [counterpartyId, account] of replica.state.accounts) {
      if (!isLeftEntity(replica.state.entityId, counterpartyId)) continue;
      const pairKey = `${entityKey}:${counterpartyId.toLowerCase()}`;
      if (seenPairs.has(pairKey)) continue;
      seenPairs.add(pairKey);
      for (const [tokenId, delta] of account.state.deltas) {
        byToken.set(tokenId, (byToken.get(tokenId) ?? 0n) + delta.collateral);
      }
    }
  }
  return byToken;
}

/** Verify conservation per tokenId so cross-token +X/-X discrepancies cannot cancel out. */
export function checkTokenSolvency(
  env: RuntimeReplica,
  expectedByToken: ReadonlyMap<number, bigint>,
  label: string,
): void {
  checkAccountConservation(env, label);
  const actual = computeTokenSupply(env);
  for (const tokenId of new Set<number>([...actual.keys(), ...expectedByToken.keys()])) {
    const got = actual.get(tokenId) ?? 0n;
    const expected = expectedByToken.get(tokenId) ?? 0n;
    if (got !== expected) {
      throw new Error(`TOKEN_SOLVENCY_VIOLATION at "${label}" token=${tokenId}: got ${got}, expected ${expected}`);
    }
  }
}

export function checkSolvency(env: RuntimeReplica, expected: bigint, label: string): void {
  checkAccountConservation(env, label);
  let total = 0n;
  for (const amount of computeTokenSupply(env).values()) total += amount;
  if (total !== expected) {
    throw new Error(`SOLVENCY VIOLATION at "${label}": got ${total}, expected ${expected}`);
  }
}

/** Per-entity net claim per tokenId: reserves + sum(outCollateral + outPeerCredit - inOwnCredit). */
export function computeEntityNetEquityByToken(env: RuntimeReplica): Map<string, Map<number, bigint>> {
  const byEntity = new Map<string, Map<number, bigint>>();
  for (const replica of env.state.eReplicas.values()) {
    const entityKey = replica.state.entityId.toLowerCase();
    if (byEntity.has(entityKey)) continue;
    const totals = new Map<number, bigint>();
    for (const [tokenId, amount] of replica.state.reserves) {
      totals.set(tokenId, (totals.get(tokenId) ?? 0n) + amount);
    }
    for (const [counterpartyId, account] of replica.state.accounts) {
      const isLeft = isLeftEntity(replica.state.entityId, counterpartyId);
      for (const [tokenId, delta] of account.state.deltas) {
        const view = deriveDelta(delta, isLeft);
        const share = view.outCollateral + view.outPeerCredit - view.inOwnCredit;
        totals.set(tokenId, (totals.get(tokenId) ?? 0n) + share);
      }
    }
    byEntity.set(entityKey, totals);
  }
  return byEntity;
}

/** Verify token supply conservation, zero-sum entity equity conservation, and settled hold cleanup. */
export function checkFullFinancialConservation(
  env: RuntimeReplica,
  expectedByToken: ReadonlyMap<number, bigint>,
  label: string,
  options: { requireZeroStrandedHolds?: boolean } = {},
): Map<string, Map<number, bigint>> {
  checkTokenSolvency(env, expectedByToken, label);
  const byEntity = computeEntityNetEquityByToken(env);
  const sumByToken = new Map<number, bigint>();
  for (const totals of byEntity.values()) {
    for (const [tokenId, amount] of totals) {
      sumByToken.set(tokenId, (sumByToken.get(tokenId) ?? 0n) + amount);
    }
  }
  for (const tokenId of new Set<number>([...sumByToken.keys(), ...expectedByToken.keys()])) {
    const got = sumByToken.get(tokenId) ?? 0n;
    const expected = expectedByToken.get(tokenId) ?? 0n;
    if (got !== expected) {
      throw new Error(`EQUITY_SUM_VIOLATION at "${label}" token=${tokenId}: got ${got}, expected ${expected}`);
    }
  }
  if (options.requireZeroStrandedHolds) {
    for (const [replicaKey, replica] of env.state.eReplicas) {
      for (const [counterpartyId, account] of replica.state.accounts) {
        if (account.state.locks.size > 0) {
          throw new Error(`CONSERVATION_STRANDED_LOCK:${label}:${replicaKey}:${counterpartyId}:${account.state.locks.size}`);
        }
        if (account.state.settlementWorkspace) {
          throw new Error(`CONSERVATION_PENDING_WORKSPACE:${label}:${replicaKey}:${counterpartyId}`);
        }
        for (const [tokenId, delta] of account.state.deltas) {
          if (delta.leftHold !== 0n || delta.rightHold !== 0n) {
            throw new Error(`CONSERVATION_STRANDED_HOLD:${label}:${replicaKey}:${counterpartyId}:${tokenId}`);
          }
        }
      }
    }
  }
  return byEntity;
}

/** Verify live Entity reserve state matches on-chain Depository reserves for every unique entity. */
export async function assertOnchainDepositoryParity(
  env: RuntimeReplica,
  jadapter: Pick<JAdapter, 'getReserves'>,
  tokenIds: readonly number[],
  label: string,
  options?: { jurisdictionName?: string },
): Promise<void> {
  const seen = new Set<string>();
  for (const replica of env.state.eReplicas.values()) {
    if (options?.jurisdictionName && replica.state.config.jurisdiction?.name !== options.jurisdictionName) {
      continue;
    }
    const entityKey = replica.state.entityId.toLowerCase();
    if (seen.has(entityKey)) continue;
    seen.add(entityKey);
    for (const tokenId of tokenIds) {
      const onchain = await jadapter.getReserves(replica.state.entityId, tokenId);
      const local = replica.state.reserves.get(tokenId) ?? 0n;
      if (onchain !== local) {
        throw new Error(
          `CONSERVATION_ONCHAIN_RESERVE_MISMATCH:${label}:${entityKey.slice(0, 10)}:token=${tokenId}:onchain=${onchain}:local=${local}`,
        );
      }
    }
  }
}
