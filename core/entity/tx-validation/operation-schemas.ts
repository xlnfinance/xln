import { decodeLendingBankTerms } from '../../books/lend/policy';
import { requireRefusalReason } from '../../books/lend/requests';
import { requireBigInt, requireBoundaryInteger, requireBoundaryRecord, requireExactBoundaryKeys } from '../../protocol/boundary-validation';
import type { EntityTx } from '../../types/entity-tx';
import { validateConsensusConfig } from '../consensus/config-validation';
import type { EntityTxDataSchema } from './fields';

export const ENTITY_TX_OPERATION_SCHEMAS = {
  chatMessage: {
    required: { message: 'string', timestamp: 'integer' },
    optional: { metadata: 'record' },
  },
  'profile-update': { required: { profile: 'record' }, optional: { pinPublicAccount: 'string' } },
  j_event: {
    required: {
      from: 'string', jurisdictionRef: 'string', baseHeight: 'integer',
      scannedThroughHeight: 'integer', tipBlockHash: 'string', eventHistoryRoot: 'string',
      rangeHash: 'string', blocks: 'array', signature: 'string', observedAt: 'integer',
    },
  },
  openAccount: {
    required: { targetEntityId: 'string', disputeConfig: 'record' },
    optional: {
      accountDomain: 'record', watchSeed: 'string', creditAmount: 'bigint',
      tokenId: 'tokenId', pinPublic: 'boolean', rebalancePolicy: 'record',
    },
  },
  e2r: {
    required: { contractAddress: 'string', amount: 'bigint' },
    optional: {
      targetEntityId: 'string', tokenType: 'integer', externalTokenId: 'bigint', internalTokenId: 'tokenId',
    },
  },
  r2c: {
    required: { counterpartyId: 'entityId', tokenId: 'tokenId', amount: 'bigint' },
    optional: {
      receivingEntityId: 'entityId', rebalanceQuoteId: 'integer',
      rebalanceFeeTokenId: 'tokenId', rebalanceFeeAmount: 'bigint',
    },
  },
  r2r: { required: { toEntityId: 'entityId', tokenId: 'tokenId', amount: 'bigint' } },
  r2e: { required: { receivingEntity: 'entityId', tokenId: 'tokenId', amount: 'bigint' } },
  j_broadcast: {
    optional: { hankoSignature: 'string', feeOverrides: 'record', automatic: 'boolean' },
    literals: { automatic: [true] },
  },
  entityRegistryTransfer: { required: { to: 'string', tokenId: 'bigint', amount: 'bigint' } },
  entityRegistryReleaseControlShares: {
    required: {
      recipientAddress: 'string', controlAmount: 'bigint',
      dividendAmount: 'bigint', purpose: 'string',
    },
  },
  entityRegistryCancelAction: { required: { actionHash: 'string' } },
  entityRegistryProposeControlBoard: {
    required: { targetEntityId: 'string', board: 'record', actionNonce: 'bigint' },
    optional: { supporterVotes: 'array', authority: 'string' },
    refine: (data, code) => {
      const board = requireBoundaryRecord(data['board'], `${code}_BOARD`);
      requireExactBoundaryKeys(board, ['threshold', 'validators', 'shares'], [], `${code}_BOARD_FIELDS`);
      validateConsensusConfig({ mode: 'proposer-based', ...board }, `${code}_BOARD`);
    },
  },
  entityRegistryActivateBoard: { required: { targetEntityId: 'string' } },
  setObservers: { required: { observers: 'observers' } },
  j_rebroadcast: { optional: { gasBumpBps: 'integer', expectedBatchHash: 'string' } },
  j_abort_sent_batch: { optional: { reason: 'string', requeueToCurrent: 'boolean' } },
  j_clear_batch: { optional: { reason: 'string' } },
  extendCredit: {
    required: { counterpartyEntityId: 'entityId', tokenId: 'tokenId', amount: 'bigint' },
  },
  requestCredit: {
    required: {
      counterpartyEntityId: 'entityId', tokenId: 'tokenId', amount: 'bigint', requestId: 'string',
    },
  },
  lendingOffer: {
    required: {
      positionId: 'string', hubEntityId: 'string', tokenId: 'tokenId',
      amount: 'bigint', termId: 'string', interestBps: 'integer',
    },
    literals: { termId: ['1h', '1d', '1m', 'demand'] },
  },
  lendingSetTerms: {
    required: {
      chainId: 'integer', depositoryAddress: 'string', tokenId: 'tokenId', termId: 'string',
      savingsInterestBps: 'integer', loanInterestBps: 'integer', loanLateMs: 'integer', expiresAt: 'integer',
    },
    literals: { termId: ['1h', '1d', '1m', 'demand'] },
    refine: data => void decodeLendingBankTerms(data),
  },
  lendingApprove: {
    required: {
      borrowerEntityId: 'string', tokenId: 'tokenId', termId: 'string', maxPrincipal: 'bigint', expiresAt: 'integer',
    },
    optional: { expectedJNonce: 'integer' },
    literals: { termId: ['1h', '1d', '1m'] },
    refine: data => {
      requireBigInt(data['maxPrincipal'], 'LENDING_FACILITY_AMOUNT_INVALID', 0n);
      if (!/^0x[0-9a-f]{64}$/.test(String(data['borrowerEntityId']))) throw new Error('LENDING_FACILITY_BORROWER_INVALID');
      requireBoundaryInteger(data['tokenId'], 'LENDING_POLICY_TOKEN_INVALID', 1);
    },
  },
  lendingRefuse: {
    required: { borrowerEntityId: 'string', requestId: 'string', reason: 'string' },
    refine: data => void requireRefusalReason(data['reason']),
  },
  lendingBorrow: {
    required: {
      requestId: 'string', hubEntityId: 'string', tokenId: 'tokenId',
      amount: 'bigint', termId: 'string', maxInterestBps: 'integer', maxLateMs: 'integer', expiresAt: 'integer',
    },
    literals: { termId: ['1h', '1d', '1m'] },
  },
  lendingRepay: {
    required: { hubEntityId: 'string', loanId: 'string', tokenId: 'tokenId', amount: 'bigint' },
  },
  lendingClosePosition: { required: { hubEntityId: 'string', positionId: 'string' } },
  setAccountCreditPolicy: {
    required: {
      counterpartyEntityId: 'entityId',
      usdCreditLimitMinor: 'nullableBigint',
    },
    optional: {
      tokenHardLimits: 'record',
      maxRebalanceFeeBps: 'integer',
      expectedPolicyFingerprint: 'string',
    },
  },
  setHubConfig: {
    optional: {
      termNoticePeriodSeconds: 'integer',
      hubName: 'string', matchingStrategy: 'string', policyVersion: 'integer',
      routingFeePPM: 'integer', baseFee: 'bigint', swapTakerFeeBps: 'integer',
      disputeAutoFinalizeMode: 'string', minCollateralThreshold: 'bigint',
      c2rWithdrawSoftLimit: 'bigint', rebalanceBaseFee: 'bigint',
      rebalanceLiquidityFeeBps: 'bigint', rebalanceGasFee: 'bigint',
      rebalanceTimeoutMs: 'integer',
    },
    literals: {
      matchingStrategy: ['amount', 'time', 'fee'],
      disputeAutoFinalizeMode: ['auto', 'ignore'],
    },
  },
  setRebalancePolicy: {
    required: {
      counterpartyEntityId: 'entityId', tokenId: 'tokenId', r2cRequestSoftLimit: 'bigint',
      hardLimit: 'bigint', maxAcceptableFee: 'bigint',
    },
  },
  placeSwapOffer: {
    required: {
      counterpartyEntityId: 'entityId', offerId: 'string', giveTokenId: 'tokenId',
      giveTokenDecimals: 'integer', giveAmount: 'bigint', wantTokenId: 'tokenId',
      wantTokenDecimals: 'integer', wantAmount: 'bigint',
      maxFee: 'bigint', minNetReceive: 'bigint',
    },
    optional: { priceTicks: 'bigint', timeInForce: 'integer' },
    literals: { timeInForce: [0, 1, 2] },
  },
  proposeCancelSwap: { required: { counterpartyEntityId: 'entityId', offerId: 'string' } },
  initOrderbookExt: {
    required: {
      name: 'string', spreadDistribution: 'record', referenceTokenId: 'tokenId',
      usdQuoteAuthorityEntityId: 'string', minTradeSize: 'bigint',
    },
  },
  mintReserves: { required: { tokenId: 'tokenId', amount: 'bigint' } },
  settle_propose: {
    required: { counterpartyEntityId: 'entityId', ops: 'array' },
    optional: { executorIsLeft: 'boolean', memo: 'string', continuation: 'record' },
  },
  settle_update: {
    required: { counterpartyEntityId: 'entityId', ops: 'array' },
    optional: { executorIsLeft: 'boolean', memo: 'string' },
  },
  settle_approve: { required: { counterpartyEntityId: 'entityId', workspaceHash: 'string' } },
  settle_execute: {
    required: { counterpartyEntityId: 'entityId' },
    optional: { disableC2RShortcut: 'boolean' },
  },
  settle_reject: {
    required: { counterpartyEntityId: 'entityId' },
    optional: { reason: 'string' },
  },
} as const satisfies Partial<Record<EntityTx['type'], EntityTxDataSchema>>;
