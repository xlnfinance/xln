/**
 * Re-emit Account proposals that a peer never received.
 *
 * Frames are never dropped or rebuilt. When the counterparty runtime was
 * offline at dispatch time the Account still holds `pendingFrame` plus the
 * exact `pendingAccountInput` bytes that were signed for it, so recovery is a
 * pure read: hand those retained bytes back to the frame-local forced-response
 * channel and let the ordinary Account flush route them. This handler performs
 * no Account or Entity state mutation at all.
 */
import type { AccountInput, AccountReplica } from '../../../../types/account';
import type { EntityState } from '../../../types';
import {
  assertProposeAccountsNowMatchesState,
  type ProposeAccountsNowTx,
} from '../../../consensus/account/propose-accounts-now-validation';
import { openAccountProposal } from '../../../../account/consensus/dispute/policy';
import { cloneIsolatedAccountInput } from '../../../../protocol/state/account-input-clone';
import { createStructuredLogger, shortId } from '../../../../support/logger';
import type { EntityAccountInputWork } from '../../../consensus/account/canonical-worklist';

const proposeAccountsNowLog = createStructuredLogger('entity.tx.propose_accounts_now');

type ProposeAccountsNowResult = Readonly<{
  newState: EntityState;
  outputs: [];
  accountInputWorks: EntityAccountInputWork[];
}>;

const retainedAccountRecoveryInput = (account?: AccountReplica): AccountInput | undefined => {
  if (!account) return undefined;
  const proposal = openAccountProposal(account);
  if (proposal) return proposal;
  const lastAck = account.lastOutboundAckFrame;
  if (lastAck && account.currentHeight > 0 && Number(lastAck.height) === Number(account.currentHeight)) {
    return lastAck.response;
  }
  return undefined;
};

export const handleProposeAccountsNowEntityTx = (
  state: EntityState,
  tx: ProposeAccountsNowTx,
): ProposeAccountsNowResult => {
  assertProposeAccountsNowMatchesState(state, tx);
  const accountInputWorks: EntityAccountInputWork[] = [];
  for (const counterparty of tx.data.counterparties) {
    const account = state.accounts.get(counterparty);
    const retained = retainedAccountRecoveryInput(account);
    if (!retained) {
      // Neither a pending proposal nor a latest committed ACK exists for this
      // counterparty, so nothing is owed and nothing is emitted.
      proposeAccountsNowLog.debug('skip', {
        entity: shortId(state.entityId),
        account: shortId(counterparty),
        reason: account ? 'no_pending_proposal_or_ack' : 'no_account',
      });
      continue;
    }
    accountInputWorks.push({
      accountId: counterparty,
      force: true,
      // Isolate the emitted bytes from the retained evidence: the flush pushes
      // this object into a Runtime output, and the Account must keep owning the
      // retained evidence it holds.
      response: cloneIsolatedAccountInput(retained),
    });
  }
  return { newState: state, outputs: [], accountInputWorks };
};
