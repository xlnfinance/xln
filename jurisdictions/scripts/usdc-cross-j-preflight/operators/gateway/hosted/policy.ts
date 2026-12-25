import assert from 'node:assert/strict';
import { getAddress, Transaction, keccak256, type JsonRpcProvider } from 'ethers';
import type { HostedJourneyTerms } from '../../../../../../core/api/server/hosted-wallet/journey/authorization';
import { requireJourneyWire, requireCall } from '../../../../../../core/api/server/hosted-wallet/journey/chain';
import { requireWithdrawalWire } from '../../../../../../core/api/server/hosted-wallet/payout/authority';
import { computeAccountKey } from '../../../../../../core/jurisdiction/adapter/events/contract-codec';
import {
  createEmptyBatch,
  computeBatchHankoHash,
  decodeJBatch,
  encodeJBatch,
} from '../../../../../../core/jurisdiction/machine/batch';
import { Depository__factory, EntityProvider__factory, ERC20Mock__factory } from '../../../../../typechain-types';
import {
  decodeEvmWalletApproval,
  walletApprovalSelector,
} from '../../../../../../core/runtime/j-submit/evm/wallet-approval';

export const order = ['approval', 'e2r', 'r2c', 'cover', 'withdrawal'] as const;
export type Step = (typeof order)[number];

function coverHash(t: HostedJourneyTerms) {
  const { target, expectedPayout } = t;
  const batch = createEmptyBatch();
  batch.reserveToCollateral.push({
    tokenId: 1,
    receivingEntity: target.hubEntityId,
    pairs: [{ entity: target.entityId, amount: expectedPayout }],
  });
  return keccak256(encodeJBatch(target.hubEntityId, batch));
}
function callFor(t: HostedJourneyTerms, step: Step, coverNonce: bigint) {
  const { source, target, calls } = t;
  switch (step) {
    case 'approval':
      return { ...calls.approval, spender: source.depositoryAddress, token: source.tokenAddress };
    case 'cover':
      return {
        to: target.depositoryAddress,
        entityId: target.hubEntityId,
        entityNonce: String(coverNonce),
        batchHash: coverHash(t),
        receivingEntity: target.hubEntityId,
        counterparty: target.entityId,
      };
    case 'withdrawal':
      return {
        to: calls.withdrawal.to,
        entityId: target.entityId,
        entityNonce: String(calls.withdrawal.entityNonce),
        settlement: 'One C2R settlement, no debt forgiveness, one R2E transfer',
        recipient: getAddress(t.recipient),
        counterparty: target.hubEntityId,
        batchHash: null,
        requiresBilateralSettlement: true,
      };
    default:
      return { ...calls[step], entityId: source.entityId, entityNonce: String(calls[step].entityNonce) };
  }
}

export function orderedSlots(t: HostedJourneyTerms, coverNonce: bigint) {
  assert(coverNonce > 0n);
  const abi = Depository__factory.createInterface();
  return order.map((step, index) => {
    const cover = step === 'cover',
      source = index < 3;
    const leg = source ? t.source : t.target;
    const gas = source ? t.sourceGas : cover ? t.coverGas : t.targetGas;
    const units = step === 'approval' ? t.sourceGas.approvalGasLimit : gas.gasLimit;
    return {
      position: index + 1,
      step,
      chainId: leg.chainId,
      payer: getAddress(cover ? t.coverPayer : t.recipient),
      nonce: gas.nonce + (source ? index : 0),
      tokenId: 1,
      amountAtomic: String(source ? t.amount : t.expectedPayout),
      txType: 2,
      valueWei: '0',
      gasLimit: String(units),
      maxFeePerGasWei: String(gas.maxFeePerGas),
      maxPriorityFeePerGasWei: String(gas.maxPriorityFeePerGas),
      maximumWei: String(units * gas.maxFeePerGas),
      selector: step === 'approval' ? walletApprovalSelector : abi.getFunction('processBatch').selector,
      call: callFor(t, step, coverNonce),
    };
  });
}

export type Slot = ReturnType<typeof orderedSlots>[number];
const abi = Depository__factory.createInterface();
export function checkBatch(slot: Slot, encoded: string, entityNonce: bigint) {
  const call = slot.call;
  assert('entityId' in call && call.entityId && call.entityNonce === String(entityNonce));
  const { entityId, batch } = decodeJBatch(encoded);
  assert.equal(entityId, call.entityId);
  assert.equal(encodeJBatch(entityId, batch), encoded);
  if (slot.step !== 'withdrawal') assert.equal(keccak256(encoded), call.batchHash);
  return entityId;
}
function checkCall(t: HostedJourneyTerms, slot: Slot, tx: Transaction) {
  assert(tx.to && tx.to.toLowerCase() === slot.call.to && tx.data.startsWith(slot.selector));
  const call = { to: tx.to, data: tx.data };
  if (slot.step === 'withdrawal') requireWithdrawalWire(t, tx);
  else if (slot.step !== 'cover') requireCall(t.calls, slot.step, call);
  if (slot.step === 'approval') return null;
  const [encoded, hanko, nonce] = abi.decodeFunctionData('processBatch', tx.data);
  assert.equal(tx.data, abi.encodeFunctionData('processBatch', [encoded, hanko, nonce]));
  const entityId = checkBatch(slot, encoded, nonce);
  assert(typeof hanko === 'string' && hanko.length > 2);
  return { entityId, hanko, hash: computeBatchHankoHash(tx.chainId, tx.to, encoded, nonce) };
}

// Both the signed HostedJourney and the independently bound operation must agree.
// A signature over source calls alone cannot authorize an arbitrary Hub batch.
function checkSignedCall(terms: HostedJourneyTerms, slot: Slot, tx: Transaction) {
  assert(tx.isSigned() && tx.hash === keccak256(tx.serialized));
  assert(tx.maxFeePerGas !== null && tx.maxPriorityFeePerGas !== null && tx.maxFeePerGas >= tx.maxPriorityFeePerGas);
  requireJourneyWire(tx, slot.payer.toLowerCase(), slot.chainId, {
    nonce: slot.nonce,
    gasLimit: BigInt(slot.gasLimit),
    maxFeePerGas: BigInt(slot.maxFeePerGasWei),
    maxPriorityFeePerGas: BigInt(slot.maxPriorityFeePerGasWei),
  });
  return checkCall(terms, slot, tx);
}

export async function inspectMinedStep(
  terms: HostedJourneyTerms,
  slot: Slot,
  hash: string,
  blockHash: string,
  provider: JsonRpcProvider,
) {
  const mined = await provider.getTransaction(hash);
  assert(mined && mined.blockHash === blockHash && mined.type === 2);
  const { type, chainId, nonce, to, gasLimit, maxFeePerGas, maxPriorityFeePerGas, value, data, accessList, signature } =
    mined;
  const tx = Transaction.from({
    type,
    chainId,
    nonce,
    to,
    gasLimit,
    maxFeePerGas,
    maxPriorityFeePerGas,
    value,
    data,
    accessList,
    signature,
  });
  assert.equal(tx.hash, hash);
  checkSignedCall(terms, slot, tx);
  if (slot.step !== 'approval') return;
  const { source, amount } = terms;
  const decoded = decodeEvmWalletApproval(tx.serialized, 'HOSTED_RECOVERED_APPROVAL');
  assert(
    decoded.spender === source.depositoryAddress && decoded.token === source.tokenAddress && decoded.amount === amount,
  );
}

export async function checkSourcePosition(
  terms: HostedJourneyTerms,
  provider: JsonRpcProvider,
  stage: 'e2r' | 'r2c' | 'cross-j',
) {
  const { source, recipient, amount } = terms;
  const token = ERC20Mock__factory.connect(source.tokenAddress, provider);
  const depository = Depository__factory.connect(source.depositoryAddress, provider);
  const key = computeAccountKey(source.entityId, source.hubEntityId);
  const [allowance, balance, reserve, entityNonce, position, latest, pending] = await Promise.all([
    token.allowance(recipient, source.depositoryAddress),
    token.balanceOf(recipient),
    depository._reserves(source.entityId, source.tokenId),
    depository.entityNonces(source.entityId),
    depository._collaterals(key, source.tokenId),
    provider.getTransactionCount(recipient, 'latest'),
    provider.getTransactionCount(recipient, 'pending'),
  ]);
  assert(reserve === (stage === 'r2c' ? amount : 0n) && latest === pending);
  if (stage === 'e2r') {
    assert(
      allowance === amount && balance >= amount && latest === 1 && entityNonce === 0n && position.collateral === 0n,
    );
  } else if (stage === 'r2c') {
    assert(allowance === 0n && latest === 2 && entityNonce === 1n && position.collateral === 0n);
  } else {
    assert(allowance === 0n && latest === 3 && entityNonce === 2n && position.collateral === amount);
  }
}

export async function checkBeforeSend(
  provider: JsonRpcProvider,
  wire: { hash: string; payer: string; nonce: number },
  slot: { maximumWei: string; call: Slot['call'] | { to: string; entityId: string; entityNonce: string } },
) {
  const [known, latest, pending, native] = await Promise.all([
    provider.getTransaction(wire.hash),
    provider.getTransactionCount(wire.payer, 'latest'),
    provider.getTransactionCount(wire.payer, 'pending'),
    provider.getBalance(wire.payer),
  ]);
  assert.equal(known, null);
  assert.equal(latest, wire.nonce);
  assert.equal(pending, wire.nonce);
  assert(native >= BigInt(slot.maximumWei));
  if ('entityId' in slot.call && slot.call.entityId) {
    const contract = Depository__factory.connect(slot.call.to, provider);
    assert.equal(String((await contract.entityNonces(slot.call.entityId)) + 1n), slot.call.entityNonce);
  }
}

export async function checkCoveredPosition(t: HostedJourneyTerms, rpc: JsonRpcProvider) {
  const { target, recipient, coverPayer, coverGas, targetGas, expectedPayout } = t;
  const contract = Depository__factory.connect(target.depositoryAddress, rpc);
  const token = ERC20Mock__factory.connect(target.tokenAddress, rpc);
  const key = computeAccountKey(target.entityId, target.hubEntityId);
  const [wallet, pending, hub, hubPending, nonce, hubNonce, position, balance, reserve] = await Promise.all([
    rpc.getTransactionCount(recipient, 'latest'), rpc.getTransactionCount(recipient, 'pending'),
    rpc.getTransactionCount(coverPayer, 'latest'), rpc.getTransactionCount(coverPayer, 'pending'),
    contract.entityNonces(target.entityId), contract.entityNonces(target.hubEntityId),
    contract._collaterals(key, target.tokenId), token.balanceOf(recipient), contract._reserves(target.entityId, target.tokenId),
  ]);
  assert(wallet === targetGas.nonce && pending === wallet && hub === coverGas.nonce + 1 && hubPending === hub);
  assert(hubNonce === 1n && nonce + 1n === t.calls.withdrawal.entityNonce);
  assert(balance === 0n && reserve === 0n && position.collateral === expectedPayout);
}

export async function inspectBoundWire(terms: HostedJourneyTerms, slot: Slot, raw: string, provider: JsonRpcProvider) {
  assert(Date.now() < terms.expiresAt);
  const tx = Transaction.from(raw);
  assert(tx.isSigned() && tx.serialized === raw);
  const proof = checkSignedCall(terms, slot, tx);
  assert.equal(Number(await provider.send('eth_chainId', [])), slot.chainId);
  if (proof) {
    const leg = slot.chainId === terms.source.chainId ? terms.source : terms.target;
    const verifier = EntityProvider__factory.connect(leg.entityProviderAddress, provider);
    const [entity, valid] = await verifier.verifyCurrentHankoSignature(proof.hanko, proof.hash);
    assert(valid && entity.toLowerCase() === proof.entityId);
  }
  assert(Date.now() < terms.expiresAt);
  const hash = tx.hash;
  assert(hash);
  return { step: slot.step, nonce: tx.nonce, hash, chainId: slot.chainId, payer: slot.payer };
}
