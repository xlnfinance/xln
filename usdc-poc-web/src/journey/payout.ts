import { Interface, keccak256 } from 'ethers';
import { decodeJBatch } from '../../../core/jurisdiction/machine/batch/codec';
import { serializeTaggedJson } from '../../../core/protocol/serialization';
import { isHostedWithdrawalBatch } from '../../../core/runtime/j-submit/evm/hosted-wallet-batch';
import { buildExternalPayoutSettlement } from '../../../core/scenarios/usdc-poc/journey/withdrawal-command';
import { assertHash } from '../e2r';
import { hosted } from '../hosted';
import type { DepositView, PreparedFrame, SigningRequest } from '../hosted';
import { sendTransaction, signTyped } from '../metamask';
import type { Wallet, WalletTransaction } from '../metamask';
import { entityCommandActions, readFrameDraft } from './account';
import type { AccountBinding, EntityCommandRequest } from './account';
import { signBase } from './actions';
import { verifyWireGas } from './terms';
import type { Offer } from './terms';

const depository = new Interface(['function processBatch(bytes,bytes,uint256)']);

export type PayoutStep = 'cover' | 'withdrawal';
export type PayoutPlan = { recipient: string; amount: bigint; entityNonce: bigint };
type CommandProof = { digest: string; signature: string; jPrefix?: SigningRequest };

function payoutCommand(step: PayoutStep, binding: AccountBinding, offer: Offer) {
  const { hubEntityId: counterpartyEntityId, tokenId } = binding;
  const { terms } = offer;
  if (step === 'cover')
    return {
      type: 'requestCollateral',
      data: {
        counterpartyEntityId,
        tokenId,
        amount: terms.targetGross,
        feeTokenId: tokenId,
        feeAmount: terms.hubFee,
        policyVersion: terms.policyVersion,
      },
    };
  return buildExternalPayoutSettlement(binding.entityId, terms.recipient, counterpartyEntityId, terms.expectedPayout);
}

function verifyWithdrawalBatch(encoded: string, binding: AccountBinding, plan: PayoutPlan) {
  const { entityId, batch } = decodeJBatch(encoded);
  if (
    entityId !== binding.entityId ||
    !isHostedWithdrawalBatch(batch, entityId, binding.hubEntityId, plan.recipient, plan.amount)
  )
    throw new Error('The batch must settle only the covered claim and pay the original wallet.');
}

export function withdrawalProof(binding: AccountBinding, plan: PayoutPlan | null) {
  return (request: SigningRequest, encoded: string) => {
    const { primaryType, message } = request.typedData;
    if (
      !plan ||
      primaryType !== 'DepositoryBatch' ||
      message.encodedBatchHash !== keccak256(encoded) ||
      BigInt(message.nonce ?? '0') !== plan.entityNonce
    ) {
      throw new Error('The withdrawal batch proof does not match the hosted payout.');
    }
    verifyWithdrawalBatch(encoded, binding, plan);
  };
}

export async function signPayoutCommand(wallet: Wallet, binding: AccountBinding, step: PayoutStep, offer: Offer) {
  const request = await hosted<EntityCommandRequest & { jPrefix?: SigningRequest }>(`${step}/prepare`, {});
  const actions = entityCommandActions(request, binding, wallet);
  if (serializeTaggedJson(actions) !== serializeTaggedJson([payoutCommand(step, binding, offer)])) {
    throw new Error('The target command differs from the authorized payout terms.');
  }
  const signature = await signTyped(wallet, binding, request);
  return { digest: request.digest, signature, ...(request.jPrefix && { jPrefix: request.jPrefix }) };
}

export async function verifyPayoutCommand(
  wallet: Wallet,
  binding: AccountBinding,
  view: DepositView,
  step: PayoutStep,
  proof: CommandProof,
  plan: PayoutPlan | null,
) {
  const { jPrefix, ...signed } = proof;
  const jPrefixSignature = jPrefix && (await signBase(wallet, view, jPrefix));
  const prepared = await hosted<PreparedFrame>(`${step}/verify`, {
    ...signed,
    ...(jPrefixSignature && { jPrefixSignature }),
  });
  if (
    prepared.digest !== signed.digest ||
    (jPrefix && prepared.frame.height !== Number(jPrefix.typedData.message.targetEntityHeight))
  ) {
    throw new Error('The Runtime returned a frame outside the signed payout round.');
  }
  return readFrameDraft(prepared, binding, withdrawalProof(binding, plan));
}

export async function sendWithdrawal(wallet: Wallet, binding: AccountBinding, offer: Offer) {
  const attempt = await hosted<
    { status: 'awaitingTransaction'; transaction: WalletTransaction } | { status: 'wireCommitted'; hash: string }
  >('withdrawal/transaction', { entityId: binding.entityId });
  if (attempt.status === 'wireCommitted') return assertHash(attempt.hash);
  const { transaction } = attempt;
  const { terms } = offer;
  const expected = terms.calls.withdrawal;
  if (
    !expected ||
    transaction.to.toLowerCase() !== expected.to.toLowerCase() ||
    transaction.to.toLowerCase() !== binding.depositoryAddress.toLowerCase()
  ) {
    throw new Error('The withdrawal transaction belongs to a different Depository.');
  }
  verifyWireGas(offer, transaction, terms.targetGas);
  const [encoded, , nonce] = depository.decodeFunctionData('processBatch', transaction.data);
  if (BigInt(nonce) !== expected.entityNonce)
    throw new Error('The withdrawal transaction has a different Entity nonce.');
  verifyWithdrawalBatch(encoded, binding, {
    recipient: terms.recipient,
    amount: terms.expectedPayout,
    entityNonce: expected.entityNonce,
  });
  await sendTransaction(wallet, binding, transaction);
}
