import assert from 'node:assert/strict';
import {
  getBytes,
  hexlify,
  keccak256,
  randomBytes,
  zeroPadValue,
  ZeroHash,
  type JsonRpcProvider,
  type Wallet,
} from 'ethers';
import { makeAccount, putTestAccountDelta, putTestAccountPull } from '../../../../core/__tests__/helpers/cross-j';
import { defaultAccountDisputeConfigForParties } from '../../../../core/account/config/dispute-config';
import { findExactSignedProofBodyPull } from '../../../../core/account/pull-registry-settlement';
import {
  buildCrossJurisdictionPullBinding,
  buildPreparedCrossJurisdictionRoute,
} from '../../../../core/extensions/cross-j';
import { CROSS_J_LEG_MARGIN } from '../../../../core/extensions/cross-j/deadlines';
import { resolveHankoBoardDelays } from '../../../../core/hanko/claims';
import { asHankoBytes32, encodeSignedHanko } from '../../../../core/hanko/codec';
import { compactHankoForChain } from '../../../../core/hanko/short';
import {
  computeBatchHankoHash,
  createEmptyBatch,
  encodeJBatch,
  type JBatch,
} from '../../../../core/jurisdiction/machine/batch';
import {
  buildAccountProofBody,
  createDisputeProofHashWithNonce,
} from '../../../../core/protocol/dispute/proof-builder';
import { runOrderId } from '../../../../core/scenarios/usdc-poc/journey/context';
import { Depository__factory, EntityProvider__factory } from '../../../../jurisdictions/typechain-types';

export type RefundLeg = {
  leg: 'source' | 'target';
  name: 'Ethereum Sepolia' | 'Arbitrum Sepolia';
  chainId: number;
  provider: JsonRpcProvider;
  entity: string;
  signerId: string;
  hub: string;
  hubSignerId: string;
  verifier: string;
  depository: string;
  token: string;
  transformer: string;
};

const stack = (c: RefundLeg) => 'stack:' + c.chainId + ':' + c.depository;
const clock = (c: RefundLeg) => defaultAccountDisputeConfigForParties(c.entity, false, c.hub, true);
const abi = Depository__factory.createInterface();
export const amount = 1_000_000n;

export function expiredRoute(source: RefundLeg, target: RefundLeg, runId: string, epoch: number) {
  // Both signed absolute deadlines precede the lower of the two chain tips.
  const expiresAt = (epoch - CROSS_J_LEG_MARGIN - 60) * 1000;
  const createdAt = expiresAt - 300_000;
  return buildPreparedCrossJurisdictionRoute(
    {
      orderId: runOrderId(source.entity, runId),
      makerEntityId: source.entity,
      hubEntityId: source.hub,
      bookOwnerEntityId: source.hub,
      sourceSignerId: source.signerId,
      targetSignerId: target.signerId,
      sourceHubSignerId: source.hubSignerId,
      targetHubSignerId: target.hubSignerId,
      bookHubSignerId: source.hubSignerId,
      sourceDisputeConfig: clock(source),
      targetDisputeConfig: clock(target),
      source: {
        jurisdiction: stack(source),
        entityId: source.entity,
        counterpartyEntityId: source.hub,
        tokenId: 1,
        amount,
      },
      target: {
        jurisdiction: stack(target),
        entityId: target.hub,
        counterpartyEntityId: target.entity,
        tokenId: 1,
        amount: 999_900n,
      },
      priceTicks: 9999n,
      status: 'resting',
      createdAt,
      updatedAt: createdAt,
      expiresAt,
    },
    { runtimeSeed: hexlify(randomBytes(32)), now: createdAt },
  );
}

function signClaim(signer: Wallet, entity: string, weight: bigint, digest: string) {
  return encodeSignedHanko({
    digest,
    privateKeys: [getBytes(signer.privateKey)],
    placeholders: [],
    claims: [
      {
        entityId: asHankoBytes32(entity, 'LOCAL_ENTITY'),
        entityIndexes: [0n],
        weights: [weight],
        threshold: weight,
        ...resolveHankoBoardDelays(),
      },
    ],
  });
}

function signedBody(c: RefundLeg, route: ReturnType<typeof expiredRoute>) {
  const account = makeAccount(c.entity, c.hub, { chainId: c.chainId, depositoryAddress: c.depository });
  assert.equal(account.state.leftEntity, c.entity);
  account.state.disputeConfig = clock(c);
  const source = c.leg === 'source';
  const pull = source ? route.sourcePull : route.targetPull;
  assert(pull && pull.signedAmount === (source ? -amount : 999_900n));
  putTestAccountDelta(account, {
    ...account.state.deltas.get(1)!,
    collateral: source ? amount : 0n,
    ondelta: source ? amount : 0n,
    offdelta: 0n,
    leftHold: source ? amount : 0n,
    rightHold: source ? 0n : pull.signedAmount,
  });
  putTestAccountPull(account, pull.pullId, {
    ...pull,
    amount: pull.signedAmount,
    claimedRatio: 0,
    claimedAmount: 0n,
    crossJurisdiction: buildCrossJurisdictionPullBinding(route, c.leg),
    createdHeight: 1,
    createdTimestamp: route.createdAt,
  });
  const { proofBodyStruct: initialProofbody, proofBodyHash } = buildAccountProofBody(account, c.transformer);
  assert.equal(findExactSignedProofBodyPull(initialProofbody, pull, !source, c.transformer)?.claimedRatio, 0);
  const digest = createDisputeProofHashWithNonce(account.state, proofBodyHash, account.state.domain, 4, false);
  return { initialProofbody, proofBodyHash, digest, deadline: pull.deadline };
}

export async function legProof(c: RefundLeg, hub: Wallet, route: ReturnType<typeof expiredRoute>) {
  assert.equal(hub.address.toLowerCase(), c.hubSignerId);
  const body = signedBody(c, route);
  const { initialProofbody, proofBodyHash, digest } = body;
  const sig = signClaim(hub, c.hub, 1n, digest);
  const verifier = EntityProvider__factory.connect(c.verifier, c.provider);
  const [entity, valid] = await verifier.verifyHankoSignature(sig, digest);
  assert(valid && entity === c.hub);
  const start = createEmptyBatch(),
    finalize = createEmptyBatch();
  start.disputeStarts.push({
    counterentity: c.hub,
    nonce: 4,
    proposerIsLeft: false,
    proofbodyHash: proofBodyHash,
    initialProofbody,
    watchSeed: String(initialProofbody.watchSeed),
    sig,
    starterInitialArguments: '0x',
    starterCounterArguments: '0x',
    starterCounterProofCommitment: ZeroHash,
  });
  finalize.disputeFinalizations.push({
    counterentity: c.hub,
    initialNonce: 4,
    finalNonce: 4,
    proposerIsLeft: false,
    initialProofbodyHash: proofBodyHash,
    finalProofbody: initialProofbody,
    starterArguments: '0x',
    otherArguments: '0x',
    sig: '0x',
    startedByLeft: true,
    cooperative: false,
  });
  return {
    ...body,
    sig,
    proofNonce: 4,
    proposerIsLeft: false,
    start,
    finalize,
    leftResponseSeconds: Number(initialProofbody.leftResponseSeconds),
    rightResponseSeconds: Number(initialProofbody.rightResponseSeconds),
  };
}

export function sourceWithdrawal(owner: string) {
  const refund = createEmptyBatch();
  refund.reserveToExternalToken.push({ tokenId: 1, amount, receivingEntity: zeroPadValue(owner, 32) });
  return refund;
}

export async function signedWire(
  c: RefundLeg,
  user: Wallet,
  to: string,
  data: string,
  nonce: number,
  gasLimit: bigint,
) {
  const maxFeePerGas = c.leg === 'source' ? 23_000_000n : 50_000_000n;
  const maxPriorityFeePerGas = c.leg === 'source' ? 100n : 0n;
  const tx = { type: 2, chainId: c.chainId, nonce, gasLimit, maxFeePerGas, maxPriorityFeePerGas, to, data, value: 0n };
  const raw = await user.signTransaction(tx);
  return { ...tx, raw, hash: keccak256(raw) };
}

export async function batchWire<K extends 'e2r' | 'r2c' | 'start' | 'finalize' | 'r2e'>(
  c: RefundLeg,
  user: Wallet,
  kind: K,
  batch: JBatch,
  nonce: number,
  entityNonce: bigint,
) {
  assert.equal(user.address.toLowerCase(), c.signerId);
  const encodedBatch = encodeJBatch(c.entity, batch);
  const batchHash = computeBatchHankoHash(BigInt(c.chainId), c.depository, encodedBatch, entityNonce);
  const hankoSignature = signClaim(user, c.entity, c.leg === 'source' ? 1n : 2n, batchHash);
  const wireHanko = compactHankoForChain(hankoSignature, batchHash);
  const verifier = EntityProvider__factory.connect(c.verifier, c.provider);
  const [entity, valid] = await verifier.verifyCurrentHankoSignature(wireHanko, batchHash);
  assert(valid && entity === c.entity);
  const data = abi.encodeFunctionData('processBatch', [encodedBatch, wireHanko, entityNonce]);
  const wire = await signedWire(c, user, c.depository, data, nonce, 2_000_000n);
  return {
    ...wire,
    leg: c.leg,
    kind,
    batch,
    entityNonce,
    entityId: c.entity,
    signerId: c.signerId,
    encodedBatch,
    batchHash,
    hankoSignature,
    wireHanko,
  };
}
