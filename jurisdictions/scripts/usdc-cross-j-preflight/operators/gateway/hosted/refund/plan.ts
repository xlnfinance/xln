import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { AbiCoder, ParamType, concat, getAddress, keccak256, type JsonRpcProvider } from 'ethers';
import { generateLazyEntityId } from '../../../../../../../core/entity/factory';
import { hashDisputeProofHankoPayload } from '../../../../../../../core/hanko/onchain-domain';
import { computeAccountKey } from '../../../../../../../core/jurisdiction/adapter/events/contract-codec';
import {
  computeBatchHankoHash,
  decodeJBatch,
  encodeJBatch,
  type JBatch,
} from '../../../../../../../core/jurisdiction/machine/batch';
import { decodeInt512, decodeSignedAmount } from '../../../../../../../core/protocol/crypto/abi-money';
import { BATCH_ABI } from '../../../../../../../core/protocol/dispute/proof-body';
import { hashProofBodyStruct } from '../../../../../../../core/protocol/dispute/proof-builder';
import { readHostedRefundOperation } from '../../../../../../../core/runtime/j-submit/evm/hosted-wallet-batch';
import type { Scope } from '../authority';

export type Side = 'source' | 'target';
type Prefix = { approvalHash: string; depositHash: string; collateralHash: string };
type Code = { address: string; hash: string };
export type RefundInput =
  | { profile: 'anvil-backing'; encodedBatches: readonly string[]; prefix: Prefix }
  | { profile: 'sepolia'; packet: string; registry: string; terms: string; independent: Record<Side, JsonRpcProvider> };
type Review = { encodedBatches: readonly string[]; prefix: Prefix; code: Record<Side, Code[]> };

const layout = [
  ['source', 'refundStart', 3, 3],
  ['target', 'refundStart', 0, 1],
  ['source', 'refundFinalize', 4, 4],
  ['target', 'refundFinalize', 1, 2],
  ['source', 'refundExit', 5, 5],
] as const;

// These pins identify the stopped run and its zero-fill branch. Reading
// the packet confers no authority to open a dispute or spend the reserve.
function pinned(text: string, expected: string) {
  assert.equal(createHash('sha256').update(text).digest('hex'), expected, 'REFUND_REVIEW_CHANGED');
  return JSON.parse(text);
}

function reviewed(scope: Scope, input: RefundInput): Review {
  if (input.profile === 'anvil-backing')
    return { prefix: { ...input.prefix }, encodedBatches: [...input.encodedBatches], code: { source: [], target: [] } };
  assert.equal(input.profile, 'sepolia');
  const packet = pinned(input.packet, '0281b44897f9e33877aaad6eedcf0d603c7268ec87227eb98c193a967666c4d5');
  const registry = pinned(input.registry, 'fc973a5a3c4d52dc34b778853d8c1d289c98eabb6b5cbce4b8c06660f2b1b202');
  const { terms } = pinned(input.terms, 'c8a39862ef3aded0622ff1f47e82e8baf1bbf129fda75edfac26e0e4f3123a65');
  assert(scope.runId === packet.runId && scope.runId === registry.runId && scope.runId === terms.runId);
  assert(scope.runtimeId === terms.runtimeId && getAddress(scope.owner) === getAddress(packet.payer));
  for (const side of ['source', 'target'] as const) {
    const a = scope[side],
      b = terms[side];
    assert(a.entity === b.entityId && a.hub === b.hubEntityId && a.chainId === b.chainId);
    assert.equal(getAddress(a.depository), getAddress(b.depositoryAddress));
    assert.equal(getAddress(a.token), getAddress(b.tokenAddress));
    assert.equal(getAddress(a.verifier), getAddress(b.entityProviderAddress));
  }
  const [source, target] = registry.results.map((r: { agreed: { codeHashes: Code[] } }) => r.agreed);
  const [approvalHash, depositHash, collateralHash] = source.txs.map((tx: { hash: string }) => tx.hash);
  return {
    prefix: { approvalHash, depositHash, collateralHash },
    code: { source: source.codeHashes, target: target.codeHashes },
    encodedBatches: packet.operations.map((op: { encodedBatch: string }) => op.encodedBatch),
  };
}

function readPull(start: JBatch['disputeStarts'][number], target: boolean) {
  const body = start.initialProofbody;
  assert.equal(body.transformers.length, 1);
  assert(body.offdeltas.every(x => decodeInt512(x) === 0n));
  const transformer = body.transformers[0]!;
  const coder = AbiCoder.defaultAbiCoder(),
    param = ParamType.from(BATCH_ABI);
  const [clauses] = coder.decode([param], transformer.encodedBatch);
  assert.equal(coder.encode([param], [clauses]), transformer.encodedBatch);
  assert(
    clauses.payment.length === 0 &&
      clauses.swap.length === 0 &&
      clauses.loans.length === 0 &&
      clauses.pull.length === 1,
  );
  const pull = clauses.pull[0];
  assert.equal(Number(body.tokenIds[Number(pull.deltaIndex)]), 1);
  assert.equal(decodeSignedAmount(pull.amount), target ? 999900n : -1000000n);
  assert(pull.targetRole === target && pull.claimedRatio === 0n && pull.deadline > 0n);
  assert.equal(Number(body.leftResponseSeconds), 86400);
  assert.equal(Number(body.rightResponseSeconds), 3600);
  return {
    deadline: BigInt(pull.deadline),
    ladderHash: keccak256(concat([pull.fullHash, pull.partialRoot])),
    transformer: getAddress(String(transformer.transformerAddress)),
    tokens: body.tokenIds.map(Number),
  };
}

function readOpening(scope: Scope, side: Side, encoded: string) {
  const leg = scope[side],
    target = side === 'target',
    weight = target ? 2n : 1n;
  assert.equal(leg.chainId, target ? 421614 : 11155111);
  const entity = generateLazyEntityId([{ name: scope.owner.toLowerCase(), weight }], weight).toLowerCase();
  assert.equal(leg.entity, entity);
  const { batch } = decodeJBatch(encoded);
  const start = batch.disputeStarts[0];
  assert(
    start &&
      start.counterentity === leg.hub &&
      start.nonce === 4 &&
      start.watchSeed === start.initialProofbody.watchSeed,
  );
  assert.equal(start.proofbodyHash, hashProofBodyStruct(start.initialProofbody));
  const key = computeAccountKey(leg.entity, leg.hub);
  const domain = { chainId: leg.chainId, depositoryAddress: leg.depository };
  const peerDigest = hashDisputeProofHankoPayload(domain, key, 4, false, start.proofbodyHash, start.watchSeed);
  return { key, peerDigest, signature: start.sig, bodyHash: start.proofbodyHash, ...readPull(start, target) };
}

export function bindRefundPlan(scope: Scope, input: RefundInput) {
  const { encodedBatches, prefix, code } = reviewed(scope, input);
  assert.equal(encodedBatches.length, layout.length);
  assert.equal(new Set(Object.values(prefix)).size, 3);
  const source = readOpening(scope, 'source', encodedBatches[0]!);
  const target = readOpening(scope, 'target', encodedBatches[1]!);
  assert.equal(source.ladderHash, target.ladderHash);
  const slots = layout.map(([side, step, nonce, entityNonce], i) => {
    const leg = scope[side],
      encoded = encodedBatches[i]!;
    const { entityId, batch } = decodeJBatch(encoded);
    assert.equal(entityId, leg.entity);
    assert.equal(encodeJBatch(entityId, batch), encoded);
    assert.equal(readHostedRefundOperation(batch, entityId, scope.owner), step);
    const final = batch.disputeFinalizations[0];
    if (final) {
      assert(final.initialNonce === 4 && final.counterentity === leg.hub);
      assert.equal(final.initialProofbodyHash, (side === 'source' ? source : target).bodyHash);
      assert.equal(hashProofBodyStruct(final.finalProofbody), final.initialProofbodyHash);
    }
    const digest = computeBatchHankoHash(BigInt(leg.chainId), leg.depository, encoded, BigInt(entityNonce));
    return {
      step,
      position: i + 1,
      side,
      nonce,
      entityNonce,
      entityId,
      digest,
      chainId: leg.chainId,
      to: getAddress(leg.depository),
    };
  });
  return { prefix, source, target, code, slots };
}
export type RefundPlan = ReturnType<typeof bindRefundPlan>;
export type RefundSlot = RefundPlan['slots'][number];
