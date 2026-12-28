import type { AccountInput, AccountReplica } from '../../types/account';
import {
  cloneIsolatedAccountInput,
  copyAccountDisputeConfig,
  copyAccountStateDomain,
} from '../../protocol/state/account-input-clone';

export type AccountAckInput = Extract<AccountInput, { kind: 'ack' }>;

/** What each message of this side says about the Account, whatever it carries. */
export const outboundEnvelope = (
  { proofHeader, state }: AccountReplica,
  toEntityId: string,
): Omit<AccountAckInput, 'kind' | 'ack'> => ({
  fromEntityId: proofHeader.fromEntity,
  toEntityId,
  domain: copyAccountStateDomain(state.domain),
  disputeConfig: copyAccountDisputeConfig(state.disputeConfig),
  watchSeed: state.watchSeed,
});

/** Keep our ACK until the next frame. A peer that lost it gets these exact bytes, whatever we proposed since. */
export const retainOutboundAck = (account: AccountReplica, counterpartyEntityId: string, response: AccountAckInput): void => {
  account.lastOutboundAckFrame = {
    height: response.ack.height,
    counterpartyEntityId,
    response: cloneIsolatedAccountInput(response),
  };
};
