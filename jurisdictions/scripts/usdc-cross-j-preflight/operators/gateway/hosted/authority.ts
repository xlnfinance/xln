import assert from 'node:assert/strict';
import { getAddress, verifyTypedData, type JsonRpcProvider } from 'ethers';
import {
  authorizationView,
  typedAuthorization,
  type HostedJourneyTerms,
} from '../../../../../../core/api/server/hosted-wallet/journey/authorization';
import { runOrderId } from '../../../../../../core/scenarios/usdc-poc/journey/context';
import type { readCrossJEvidence } from '../../../../../../core/api/server/hosted-wallet/cross-j/status';
import { generateLazyEntityId } from '../../../../../../core/entity/factory';
import { orderedSlots, type Slot } from './policy';

const target = { maxFeePerGasWei: '50000000', maxPriorityFeePerGasWei: '0' };
export const sepoliaCeilings = {
  source: { maxFeePerGasWei: '23000000', maxPriorityFeePerGasWei: '100' },
  target,
  cover: target,
} as const;

type Leg = {
  chainId: number;
  provider: JsonRpcProvider;
  entity: string;
  hub: string;
  depository: string;
  token: string;
  verifier: string;
};
export type Scope = {
  continuous?: Pick<HostedJourneyTerms, 'expectedPayout' | 'hubFee' | 'targetGross'>;
  runId: string;
  runtimeId: string;
  owner: string;
  source: Leg;
  target: Leg;
  hubPayer: string;
  hosted: { port: number; inspect: () => string };
  hub: { port: number; inspect: () => string };
};
export type Grant = ReturnType<typeof authorizationView>;
// Supplied separately by the supervisor. No RPC, signature or unsigned review
// can set this capability. A Hosted restart revokes the active digest.
export type Approval = Readonly<{
  runId: string;
  digest: string;
  stage: 'approval' | 'e2r' | 'r2c' | 'cross-j' | 'cover' | 'withdrawal';
  expiresAt: number;
  slots: readonly Slot[];
}>;

export function checkBinding(scope: Scope, t: HostedJourneyTerms) {
  assert.equal(t.runId, scope.runId);
  assert.equal(t.runtimeId, scope.runtimeId);
  assert.equal(getAddress(t.recipient), getAddress(scope.owner));
  assert.equal(getAddress(t.coverPayer), getAddress(scope.hubPayer));
  assert.notEqual(getAddress(t.coverPayer), getAddress(t.recipient));
  for (const role of ['source', 'target'] as const) {
    const c = scope[role],
      leg = t[role];
    const weight = role === 'source' ? 1n : 2n;
    const entity = generateLazyEntityId([{ name: scope.owner.toLowerCase(), weight }], weight);
    assert.equal(leg.entityId, entity.toLowerCase());
    assert.equal(leg.chainId, c.chainId);
    assert.equal(leg.entityId, c.entity);
    assert.equal(leg.hubEntityId, c.hub);
    assert.equal(getAddress(leg.entityProviderAddress), getAddress(c.verifier));
    assert.equal(getAddress(leg.tokenAddress), getAddress(c.token));
    assert.equal(getAddress(leg.depositoryAddress), getAddress(c.depository));
    assert.equal(leg.tokenId, 1);
  }
  assert.equal(t.amount, 1000000n);
  const reviewed = scope.continuous ?? { targetGross: 999900n, expectedPayout: 899801n, hubFee: 100099n };
  assert.equal(t.targetGross, reviewed.targetGross);
  assert.equal(t.expectedPayout, reviewed.expectedPayout);
  assert.equal(t.hubFee, reviewed.hubFee);
  assert(t.hubFee > 0n && t.expectedPayout + t.hubFee === t.targetGross);
  assert(t.expectedPayout >= t.minimumPayout && t.expectedPayout <= t.amount);
  assert.equal(t.minimumPayout, 850000n);
}

export function checkGrant(scope: Scope, approval: Approval, grant: Grant, signature: string) {
  const { terms, stage, feeEstimates } = grant;
  const now = Date.now();
  assert.equal(approval.runId, scope.runId);
  assert.equal(approval.digest, grant.digest);
  assert.equal(approval.stage, stage);
  assert(Number.isSafeInteger(approval.expiresAt) && approval.expiresAt > now && approval.expiresAt <= terms.expiresAt);
  assert(Number.isSafeInteger(terms.expiresAt) && terms.expiresAt <= now + 300000);
  // A payout grant names an already settled route. Its opening deadline is historical.
  // The writer separately requires both close certificates before either payout.
  if (stage !== 'withdrawal' && stage !== 'cover') assert(terms.expiresAt <= terms.makerExpiresAt);
  checkBinding(scope, terms);
  assert.deepEqual(grant, authorizationView(terms, stage, true, feeEstimates));
  const { domain, types, message } = typedAuthorization(terms);
  assert.equal(verifyTypedData(domain, types, message, signature), getAddress(scope.owner));
}

export function checkSepoliaSlots(plan: readonly Slot[]) {
  assert.equal(plan.length, 5);
  assert.deepEqual(
    plan.map(s => s.chainId),
    [11155111, 11155111, 11155111, 421614, 421614],
  );
  assert.deepEqual(
    plan.map(s => s.nonce),
    [0, 1, 2, 0, 0],
  );
  assert.deepEqual(
    plan.slice(1).map(s => ('entityNonce' in s.call ? s.call.entityNonce : null)),
    ['1', '2', '1', '1'],
  );
  for (const s of plan) {
    const limit = sepoliaCeilings[s.chainId === 11155111 ? 'source' : s.step === 'cover' ? 'cover' : 'target'];
    assert.equal(s.maxFeePerGasWei, limit.maxFeePerGasWei);
    assert.equal(s.maxPriorityFeePerGasWei, limit.maxPriorityFeePerGasWei);
    if (s.step === 'approval') assert(BigInt(s.gasLimit) > 0n && BigInt(s.gasLimit) <= 280036n);
    else assert.equal(s.gasLimit, '2000000');
  }
  assert(plan.reduce((total, s) => total + BigInt(s.maximumWei), 0n) <= 298440828000000n);
}

export type Close = Awaited<ReturnType<typeof readCrossJEvidence>>;
export type DepositRecovery = { terms: Grant['terms']; approvalHash: string; depositHash: string };
export type CollateralRecovery = DepositRecovery & { collateralHash: string; close?: Close; coverHash?: string };
export type Recovery = { stage: 'e2r' | 'r2c'; input: DepositRecovery } | { stage: 'cross-j'; input: CollateralRecovery };

// A rejected four-slot restore must leave no settlement behind for a three-slot retry.
// The writer adopts this candidate only after verifying all WAL slots and mined positions.
export function recoveryPrefix(request: Recovery) {
  const { terms, approvalHash, depositHash } = request.input;
  const hashes = [approvalHash, depositHash];
  const collateral = request.stage === 'cross-j' ? request.input : undefined;
  if (collateral) hashes.push(collateral.collateralHash);
  if (collateral?.coverHash !== undefined) hashes.push(collateral.coverHash);
  assert.equal(new Set(hashes).size, hashes.length, 'Duplicate recovery transaction');
  if (collateral?.coverHash === undefined) return { hashes, settlement: undefined };
  assert(collateral.close && collateral.coverHash, 'Covered recovery requires both Account closes');
  return { hashes, settlement: checkSettlement(terms, collateral.close) };
}

export function checkSettlement(t: HostedJourneyTerms, close: Close) {
  const { route, hubCommits, remaining } = close;
  assert(route && route.routeHash && route.status === 'settled' && hubCommits && remaining);
  assert.equal(close.runId, t.runId);
  assert.equal(close.status, 'settled');
  assert.equal(route.orderId, runOrderId(t.source.entityId, t.runId));
  assert.equal(route.priceTicks, t.priceTicks);
  assert.equal(route.source.amount, t.amount);
  assert.equal(route.target.amount, t.targetGross);
  assert.equal(route.sourceSignerId, t.recipient);
  assert.equal(route.targetSignerId, t.recipient);
  assert.equal(route.targetHubSignerId, t.coverPayer);
  assert(remaining.sourceRemaining === 0n && remaining.targetRemaining === 0n);
  for (const key of ['source', 'target'] as const) {
    const c = key === 'source' ? close.sourceClose : close.targetClose;
    const leg = t[key],
      side = route[key];
    assert.equal(side.entityId, key === 'source' ? leg.entityId : leg.hubEntityId);
    assert.equal(side.counterpartyEntityId, key === 'source' ? leg.hubEntityId : leg.entityId);
    assert.equal(side.tokenId, leg.tokenId);
    assert.equal(side.jurisdiction, 'stack:' + leg.chainId + ':' + leg.depositoryAddress);
    const { stateHash, accountStateRoot, height, localFrameHanko, peerFrameHanko } = c;
    assert.match(stateHash, /^0x[0-9a-f]{64}$/i);
    assert(height > 0 && localFrameHanko && peerFrameHanko);
    assert.deepEqual({ stateHash, accountStateRoot, height, localFrameHanko, peerFrameHanko }, hubCommits[key]);
  }
  assert(typeof route.expiresAt === 'number' && Number.isSafeInteger(route.expiresAt));
  return { makerRouteHash: route.routeHash, makerExpiresAt: route.expiresAt };
}

export function checkRenewal(
  initial: HostedJourneyTerms,
  terms: HostedJourneyTerms,
  settled: ReturnType<typeof checkSettlement>,
) {
  // The initial approval identifies the maker quote. Payout identifies the
  // already settled taker order, whose expiry no longer controls withdrawal.
  assert.deepEqual(terms, {
    ...initial,
    ...settled,
    expiresAt: terms.expiresAt,
    sourceGas: { ...initial.sourceGas, approvalGasLimit: 0n },
    coverGas: { ...initial.coverGas, nonce: initial.coverGas.nonce + 1 },
  });
}

export function checkDepositRecovery(initial: HostedJourneyTerms, terms: HostedJourneyTerms) {
  // The approval is already mined. A new deadline cannot replace the maker,
  // recipient, gas ceilings or the batch committed at the next payer nonce.
  assert.deepEqual(terms, {
    ...initial,
    expiresAt: terms.expiresAt,
    sourceGas: { ...initial.sourceGas, approvalGasLimit: 0n },
  });
}

export function authorizedSlots(
  t: HostedJourneyTerms,
  approved: Approval,
  coverNonce: bigint,
  recovered?: HostedJourneyTerms,
  close?: Close,
) {
  const plan = orderedSlots(t, coverNonce);
  const first = { approval: 0, e2r: 1, r2c: 2, 'cross-j': 3, cover: 3, withdrawal: 4 }[approved.stage];
  assert(Number.isInteger(first));
  assert.deepEqual(plan.slice(first), approved.slots);
  if (approved.stage === 'cover') assert(recovered && close, 'COVER_REQUIRES_SETTLED_PREFIX');
  else assert(!close);
  if (!recovered) return plan;
  // Recovery signs only the unused suffix. Its zero approval budget cannot
  // validate a mined approval when the next grant rechecks the spent prefix.
  assert(first > 0 && first <= 3);
  const expected = close ? { ...recovered, ...checkSettlement(recovered, close) } : recovered;
  checkDepositRecovery(expected, t);
  const original = orderedSlots(recovered, coverNonce);
  assert.deepEqual(original.slice(first), approved.slots);
  return original;
}
