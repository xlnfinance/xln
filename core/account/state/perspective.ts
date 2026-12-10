import type { AccountState } from '../../types/account';

export type AccountPerspective = {
  iAmLeft: boolean;
  counterparty: string;
};

/**
 * Derive the local side from the canonical bilateral Account endpoints.
 *
 * LEFT/RIGHT is never caller-selected: both replicas must derive the same
 * orientation from the committed AccountState.
 */
export const getAccountPerspective = (account: AccountState, myEntityId: string): AccountPerspective => {
  if (
    !account ||
    typeof account !== 'object' ||
    typeof account.leftEntity !== 'string' ||
    typeof account.rightEntity !== 'string' ||
    account.leftEntity.length === 0 ||
    account.rightEntity.length === 0 ||
    account.leftEntity === account.rightEntity
  ) {
    throw new Error('ACCOUNT_PERSPECTIVE_ENDPOINTS_INVALID');
  }
  if (typeof myEntityId !== 'string' || myEntityId.length === 0) {
    throw new Error('ACCOUNT_PERSPECTIVE_ENTITY_INVALID');
  }
  if (myEntityId === account.leftEntity) {
    return { iAmLeft: true, counterparty: account.rightEntity };
  }
  if (myEntityId === account.rightEntity) {
    return { iAmLeft: false, counterparty: account.leftEntity };
  }
  throw new Error('ACCOUNT_PERSPECTIVE_ENTITY_MISMATCH');
};
