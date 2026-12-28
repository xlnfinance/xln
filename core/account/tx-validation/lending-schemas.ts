import type { AccountTx } from '../../types/account';
import type { AccountTxDataSchema } from './fields';

const TERM_IDS = ['1h', '1d', '1m'] as const;

export const ACCOUNT_TX_LENDING_SCHEMAS = {
  lending_fund: {
    required: {
      positionId: 'boundedId', hubEntityId: 'entityId', lenderEntityId: 'entityId',
      tokenId: 'tokenId', amount: 'bigint', termId: 'string', interestBps: 'integer',
    },
    literals: { termId: [...TERM_IDS, 'demand'] },
  },
  lending_rate: {
    required: { positionId: 'boundedId', hubEntityId: 'entityId', lenderEntityId: 'entityId',
      tokenId: 'tokenId', claimHash: 'boundedId', interestBps: 'integer' },
  },
  lending_borrow_request: {
    required: {
      requestId: 'boundedId', hubEntityId: 'entityId', borrowerEntityId: 'entityId',
      tokenId: 'tokenId', amount: 'bigint', termId: 'string', maxInterestBps: 'integer', maxLateMs: 'integer', expiresAt: 'integer',
    },
    literals: { termId: TERM_IDS },
  },
  lending_repay: {
    required: {
      loanId: 'boundedId', hubEntityId: 'entityId', borrowerEntityId: 'entityId',
      tokenId: 'tokenId', amount: 'bigint', claimHash: 'boundedId',
    },
  },
  lending_disburse: {
    required: {
      loanId: 'boundedId', hubEntityId: 'entityId', requestId: 'boundedId', maxInterestBps: 'integer', maxLateMs: 'integer', lateMs: 'integer', expiresAt: 'integer',
      borrowerEntityId: 'entityId', tokenId: 'tokenId', amount: 'bigint',
      termId: 'string', interestBps: 'integer',
    },
    literals: { termId: TERM_IDS },
  },
  lending_close_request: {
    required: { positionId: 'boundedId', hubEntityId: 'entityId', lenderEntityId: 'entityId' },
  },
  credit_request: {
    required: { requestId: 'boundedId', requesterEntityId: 'entityId', tokenId: 'tokenId', amount: 'bigint' },
  },
  lending_close_payout: {
    required: {
      positionId: 'boundedId', hubEntityId: 'entityId', lenderEntityId: 'entityId',
      tokenId: 'tokenId', amount: 'bigint',
    },
  },
} as const satisfies Partial<Record<AccountTx['type'], AccountTxDataSchema>>;
