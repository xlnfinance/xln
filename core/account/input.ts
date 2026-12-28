import type { AccountFinality, AccountInput, AccountState } from '../types/account';
import type { AccountInputRejectionCode } from './input/input-rejection';
import { isAccountWatchSeed } from '../protocol/identity/account-watch-seed';
import { canonicalAccountDisputeConfig } from './config/dispute-config';

export type AccountInputEnvelopeError = Readonly<{
  code: AccountInputRejectionCode;
  reason: string;
}>;

type AccountContext = Pick<AccountState, 'leftEntity' | 'rightEntity' | 'domain' | 'disputeConfig'>;

const externalFinality = (
  { leftEntity, rightEntity, domain, disputeConfig }: AccountContext,
  owningEntityId: string,
  finality: AccountFinality['finality'],
): AccountFinality => {
  if (owningEntityId !== leftEntity && owningEntityId !== rightEntity) {
    throw new Error(`ACCOUNT_FINALITY_INPUT_OWNER_MISMATCH:${owningEntityId}`);
  }
  return {
    kind: 'external_finality',
    fromEntityId: owningEntityId,
    toEntityId: owningEntityId === leftEntity ? rightEntity : leftEntity,
    domain: { ...domain },
    disputeConfig: canonicalAccountDisputeConfig(disputeConfig),
    finality,
  };
};

export const createAccountDisputeFinalityInput = (
  account: AccountContext,
  owningEntityId: string,
  finalizedJNonce: number,
  finalizedTokenIds: number[],
): AccountFinality => externalFinality(account, owningEntityId, {
  kind: 'dispute_finalized',
  finalizedJNonce,
  finalizedTokenIds: [...finalizedTokenIds],
});

export const createAccountDisputeStartedInput = (
  account: AccountContext,
  owningEntityId: string,
  finality: Extract<AccountFinality['finality'], { kind: 'dispute_started' }>,
): AccountFinality => externalFinality(account, owningEntityId, { ...finality });

const sameText = (left: string, right: string): boolean => left.toLowerCase() === right.toLowerCase();

/** Validate the common envelope before any Account variant can mutate state. */
export const getAccountInputEnvelopeError = (
  account: AccountContext & Pick<AccountState, 'watchSeed'>,
  input: AccountInput,
): AccountInputEnvelopeError | undefined => {
  const { domain, watchSeed, fromEntityId, toEntityId } = input;
  const refuse = (
    code: AccountInputRejectionCode,
    detail = fromEntityId,
    text: string = code,
  ): AccountInputEnvelopeError => ({ code, reason: `${text}:${detail}` });

  if (!domain || !Number.isSafeInteger(domain.chainId) || typeof domain.depositoryAddress !== 'string') {
    return refuse('ACCOUNT_INPUT_DOMAIN_INVALID');
  }
  let inputClock: AccountState['disputeConfig'];
  try {
    inputClock = canonicalAccountDisputeConfig(input.disputeConfig);
  } catch {
    return refuse('ACCOUNT_INPUT_DISPUTE_CONFIG_INVALID');
  }
  const accountClock = canonicalAccountDisputeConfig(account.disputeConfig);
  if (
    inputClock.leftResponseSeconds !== accountClock.leftResponseSeconds ||
    inputClock.rightResponseSeconds !== accountClock.rightResponseSeconds
  ) {
    return refuse('ACCOUNT_INPUT_DISPUTE_CONFIG_MISMATCH');
  }
  const { leftEntity, rightEntity } = account;
  const betweenParties =
    (sameText(fromEntityId, leftEntity) && sameText(toEntityId, rightEntity)) ||
    (sameText(fromEntityId, rightEntity) && sameText(toEntityId, leftEntity));
  if (sameText(fromEntityId, toEntityId) || !betweenParties) {
    return refuse('ACCOUNT_INPUT_PARTY_MISMATCH', `${fromEntityId}:${toEntityId}`);
  }
  if (
    domain.chainId !== account.domain.chainId ||
    !sameText(domain.depositoryAddress, account.domain.depositoryAddress)
  ) {
    return refuse('ACCOUNT_INPUT_DOMAIN_MISMATCH');
  }
  if (watchSeed === undefined) return undefined;
  if (!isAccountWatchSeed(watchSeed)) {
    return refuse('ACCOUNT_INPUT_WATCH_SEED_INVALID', fromEntityId, 'ACCOUNT_INPUT:ACCOUNT_WATCH_SEED_INVALID');
  }
  if (!sameText(watchSeed, account.watchSeed)) {
    return refuse('ACCOUNT_INPUT_WATCH_SEED_MISMATCH', fromEntityId, 'ACCOUNT_WATCH_SEED_MISMATCH');
  }
  return undefined;
};
