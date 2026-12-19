import { hosted } from '../hosted';
import type { DepositView, SigningRequest } from '../hosted';
import { signTyped } from '../metamask';
import type { Wallet } from '../metamask';
import type { AccountFrameDraft } from './account';

export type JourneyAction<Result = void> = { label: string; run: () => Promise<Result>; requestDigest?: string };

export function frameActionLabel(draft: AccountFrameDraft, prefix: string) {
  const index = draft.submission.signatures.length;
  const request = draft.proofs[index];
  if (!request) return `Commit ${prefix}`;
  const type = request.typedData.primaryType;
  const duplicate = draft.proofs.some((proof, i) => i !== index && proof.typedData.primaryType === type);
  const position = duplicate ? ` (${index + 1} of ${draft.proofs.length})` : '';
  return `Sign ${prefix} ${type}${position}`;
}

export function signBase(wallet: Wallet, view: DepositView, request: SigningRequest) {
  const { primaryType, message } = request.typedData;
  if (
    primaryType !== 'JPrefixAttestation' ||
    message.validatorId?.toLowerCase() !== wallet.address ||
    Number(message.baseHeight) !== view.certifiedThroughHeight ||
    message.baseHeight !== message.scannedThroughHeight
  )
    throw new Error('The base J-prefix does not match the hosted Entity and certified height.');
  return signTyped(wallet, view, request);
}

export function baseAction(wallet: Wallet, view: DepositView, role: 'source' | 'target'): JourneyAction | null {
  const request = view.base;
  if (!request) return null;
  return {
    label: `Sign ${role} base J-prefix`,
    run: async () => {
      const signature = await signBase(wallet, view, request);
      await hosted('j-prefix/attest', { entityId: view.entityId, digest: request.digest, signature });
    },
  };
}
