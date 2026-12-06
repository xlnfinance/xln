import { isHexString } from 'ethers';
import { hashAccountInputFrameCertificate } from '../../../../account/consensus/frame/certificate';
import { accountInputAck, accountInputDisputeHanko, accountInputProposal } from '../../../../account/consensus/flush';
import { primeRecoveredHankoSignatures } from '../../../../hanko/codec';
import { cryptoPoolEnabled } from '../../../../protocol/crypto/crypto-pool';
import type { AccountInput } from '../../../../types/account';
import type { EntityTx } from '../../../../types/entity-tx';

const addFrameHanko = (
  items: { digest: string; hanko: string }[],
  input: AccountInput,
  height: number,
  frameHash: string,
  hanko: string,
): void => {
  // Priming sees peer fields before Account admission. Malformed fields still
  // follow the Account rejection path, and the memo grants no authority.
  const domain = input.domain;
  if (
    !domain || !Number.isSafeInteger(domain.chainId) || domain.chainId <= 0 ||
    !isHexString(domain.depositoryAddress, 20) ||
    !isHexString(input.fromEntityId, 32) || !isHexString(input.toEntityId, 32) ||
    !Number.isSafeInteger(height) || height <= 0 || !isHexString(frameHash, 32)
  ) return;
  items.push({ digest: hashAccountInputFrameCertificate(input, height, frameHash), hanko });
};

/**
 * Recover Account frame certificates and dispute Hankos on the worker
 * pool while the main thread fits the proposal, so the synchronous verifiers in
 * frame apply hit the memo instead of running secp256k1 one input at a time.
 * Resident Account workers verify dispute signatures in their own isolate;
 * warming those signatures here cannot reach their cache. In that mode keep
 * only frame signatures needed by Entity routing. Verification stays unchanged.
 */
export const primeProposalHankos = (
  txs: readonly EntityTx[],
  scope: 'frame-and-dispute' | 'frame',
): Promise<number> | null => {
  if (!cryptoPoolEnabled()) return null;
  const items: { digest: string; hanko: string }[] = [];
  for (const tx of txs) {
    if (tx.type !== 'accountInput') continue;
    const input = tx.data;
    const proposal = accountInputProposal(input);
    if (proposal?.frameHanko) {
      addFrameHanko(items, input, proposal.frame.height, proposal.frame.stateHash, proposal.frameHanko);
      if (scope === 'frame-and-dispute' && proposal.disputeHanko?.hanko) {
        items.push({ digest: proposal.disputeHanko.hash, hanko: proposal.disputeHanko.hanko });
      }
    }
    const ack = accountInputAck(input);
    if (ack?.frameHanko) {
      addFrameHanko(items, input, ack.height, ack.frameHash, ack.frameHanko);
      if (scope === 'frame-and-dispute' && ack.disputeHanko?.hanko) {
        items.push({ digest: ack.disputeHanko.hash, hanko: ack.disputeHanko.hanko });
      }
    }
    const disputeHanko = accountInputDisputeHanko(input);
    if (scope === 'frame-and-dispute' && disputeHanko?.hanko)
      items.push({ digest: disputeHanko.hash, hanko: disputeHanko.hanko });
  }
  if (items.length === 0) return null;
  return primeRecoveredHankoSignatures(items);
};
