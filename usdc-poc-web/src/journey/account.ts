import { getCertifiedBoardStackKey } from '../../../core/jurisdiction/machine/board-registry';
import { defaultAccountDisputeConfigForParties } from '../../../core/account/config/dispute-config';
import { normalizeAccountStateDomain } from '../../../core/account/commitment/state-root';
import { hashEntityCommandTxs } from '../../../core/entity/command/command-codec';
import type { EntityCommandBody } from '../../../core/entity/command/command-codec';
import { hosted, HostedError } from '../hosted';
import type { Binding, FrameSubmission, HostedSession, PreparedFrame, Receipt, SigningRequest } from '../hosted';
import { signTyped } from '../metamask';
import type { Wallet } from '../metamask';

export type AccountBinding = Binding & { hubEntityId: string; tokenId: number; tokenAddress: string };
export type EntityCommandRequest = SigningRequest & { command: EntityCommandBody };
export type AccountFrameDraft = {
  binding: AccountBinding;
  submission: FrameSubmission;
  proofs: SigningRequest[];
};
export type ValidateBatch = (request: SigningRequest, encodedBatch: string) => void;

export function entityCommandActions(request: EntityCommandRequest, binding: Binding, wallet: Wallet) {
  const {
    command,
    typedData: { primaryType, message },
  } = request;
  const [proposal] = command.txs;
  if (
    primaryType !== 'EntityCommand' ||
    message.authorSignerId !== wallet.address ||
    message.authorSigner?.toLowerCase() !== wallet.address ||
    message.stackKey !== getCertifiedBoardStackKey(binding) ||
    message.boardHash !== binding.entityId ||
    message.txsHash !== hashEntityCommandTxs(command.txs) ||
    command.txs.length !== 1 ||
    proposal?.type !== 'propose' ||
    proposal.data.proposer !== wallet.address ||
    proposal.data.action.type !== 'entity_transaction'
  ) {
    throw new Error('Entity command does not match the hosted wallet and stack.');
  }
  return proposal.data.action.data.txs;
}

export function readFrameDraft(
  prepared: PreparedFrame,
  binding: AccountBinding,
  validateBatch?: ValidateBatch,
): AccountFrameDraft {
  if (prepared.status !== 'awaitingFrameSignatures' || prepared.manifest[0]?.type !== 'entityFrame') {
    throw new Error('The Runtime did not return a signable Account frame.');
  }
  const proofs = prepared.manifest.map(({ type, hash, typedData }) => {
    const invalid = new Error('The signing manifest contains a proof outside the selected Hub Account.');
    if (!typedData) throw invalid;
    const { primaryType, message } = typedData;
    switch (type) {
      case 'entityFrame':
        if (
          primaryType !== 'EntityFrameCertificate' ||
          message.frameHash !== prepared.frame.hash ||
          Number(message.height) !== prepared.frame.height
        )
          throw invalid;
        break;
      case 'accountFrame':
        if (primaryType !== 'AccountFrameCertificate' || message.counterpartyEntityId !== binding.hubEntityId)
          throw invalid;
        break;
      case 'dispute':
        if (primaryType !== 'AccountDisputeProof') throw invalid;
        break;
      case 'profile':
        if (primaryType !== 'EntityProfileCertificate') throw invalid;
        break;
      case 'jBatch':
        if (!validateBatch || !prepared.encodedBatch) throw invalid;
        validateBatch({ digest: hash, typedData }, prepared.encodedBatch);
        break;
      default:
        throw invalid;
    }
    return { digest: hash, typedData };
  });
  return {
    binding,
    proofs,
    submission: { entityId: binding.entityId, digest: prepared.digest, frameHash: prepared.frame.hash, signatures: [] },
  };
}

export async function signFrame(
  wallet: Wallet,
  draft: AccountFrameDraft,
  beforePrompt?: () => void,
): Promise<AccountFrameDraft> {
  const { binding, proofs, submission } = draft;
  const request = proofs[submission.signatures.length];
  if (!request) return draft;
  const signature = await signTyped(wallet, binding, request, binding.hubEntityId, beforePrompt);
  return { ...draft, submission: { ...submission, signatures: [...submission.signatures, signature] } };
}

export async function commitAccountFrame(lane: 'command' | 'ack', draft: AccountFrameDraft): Promise<void> {
  const packet = draft.submission;
  const result = await hosted<Receipt>(`${lane}/commit`, packet);
  if (result.status !== 'committed' || result.digest !== packet.digest || result.frameHash !== packet.frameHash) {
    throw new Error('The Runtime returned a receipt for a different Account frame.');
  }
}

function accountIntent(binding: AccountBinding) {
  return { entityId: binding.entityId, targetEntityId: binding.hubEntityId };
}

export async function prepareOpenAccount(wallet: Wallet, binding: AccountBinding, creditAmount: bigint) {
  const intent = { ...accountIntent(binding), tokenId: binding.tokenId, creditAmount: String(creditAmount) };
  const request = await hosted<EntityCommandRequest>('command/prepare', intent);
  const actions = entityCommandActions(request, binding, wallet);
  const [open] = actions;
  if (actions.length !== 1 || open?.type !== 'openAccount') throw new Error('Expected one Hub Account proposal.');
  const { accountDomain, targetEntityId, tokenId, disputeConfig, creditAmount: credit } = open.data;
  const domain = normalizeAccountStateDomain(accountDomain);
  const dispute = defaultAccountDisputeConfigForParties(binding.entityId, false, binding.hubEntityId, true);
  if (
    targetEntityId !== binding.hubEntityId ||
    tokenId !== binding.tokenId ||
    credit !== creditAmount ||
    domain.chainId !== binding.chainId ||
    domain.depositoryAddress !== binding.depositoryAddress.toLowerCase() ||
    disputeConfig?.leftResponseSeconds !== dispute.leftResponseSeconds ||
    disputeConfig.rightResponseSeconds !== dispute.rightResponseSeconds
  )
    throw new Error('The proposed Account does not match the bound Hub, token, credit and stack.');
  const signature = await signTyped(wallet, binding, request);
  const prepared = await hosted<PreparedFrame>('command/verify', { ...intent, digest: request.digest, signature });
  if (prepared.digest !== request.digest) throw new Error('The Runtime changed the Account proposal.');
  return readFrameDraft(prepared, binding);
}

export async function prepareAccountAck(binding: AccountBinding, validateBatch?: ValidateBatch) {
  const prepared = await hosted<PreparedFrame>('ack/prepare', accountIntent(binding));
  return readFrameDraft(prepared, binding, validateBatch);
}

export async function publishAccountRoute(session: HostedSession, wallet: Wallet, binding: AccountBinding) {
  const { entityId } = binding;
  const route = await hosted<SigningRequest & { status: 'awaitingRouteSignature' | 'routeSigned' }>('route/prepare', {
    entityId,
  });
  if (route.status === 'routeSigned') return;
  if (route.typedData.primaryType !== 'EntityRuntimeRoute' || route.typedData.message.runtimeId !== session.runtimeId)
    throw new Error('The signing request belongs to a different Runtime route.');
  const signature = await signTyped(wallet, binding, route);
  const result = await hosted<{ status: string; digest: string }>('route/publish', {
    entityId,
    digest: route.digest,
    signature,
  });
  if (result.status !== 'accepted' || result.digest !== route.digest) {
    throw new HostedError(409, 'The Runtime did not publish the same signed route.');
  }
}
