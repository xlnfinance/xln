import type { CrossJurisdictionSwapRoute } from '../../types/cross-jurisdiction';
import type { AccountOutput, AccountTx } from '../../types/account';
import type { Hashlock, HtlcSecret, TokenAmount } from './units';
import type { TokenId } from '../../protocol/units';

export interface SwapOfferEvent {
  offerId: string;
  makerIsLeft: boolean;
  fromEntity: string;
  toEntity: string;
  accountId?: string;
  createdHeight?: number;
  giveTokenId: number;
  giveTokenDecimals: number;
  giveAmount: bigint;
  wantTokenId: number;
  wantTokenDecimals: number;
  wantAmount: bigint;
  maxFee: bigint;
  minNetReceive: bigint;
  priceTicks?: bigint | undefined;
  timeInForce?: 0 | 1 | 2 | undefined;
  crossJurisdiction?: CrossJurisdictionSwapRoute;
  /** The authoritative Account machine emitted this from a committed transition. */
  accountOutputVerified?: true;
}

export interface SwapCancelEvent {
  offerId: string;
  accountId: string;
}

export interface SwapCancelRequestEvent {
  offerId: string;
  accountId: string;
}

export const ACCOUNT_TX_REJECTION_CODES = {
  validation: 'ACCOUNT_TX_VALIDATION',
  closedForDispute: 'ACCOUNT_CLOSED_FOR_DISPUTE',
  settlementSignedAccountFrozen: 'SETTLEMENT_SIGNED_ACCOUNT_FROZEN',
  settlementHankoNonceMismatch: 'SETTLEMENT_HANKO_NONCE_MISMATCH',
  deltaTokenInvalid: 'ACCOUNT_DELTA_TOKEN_INVALID',
  deltaRowLimitExceeded: 'ACCOUNT_DELTA_ROW_LIMIT_EXCEEDED',
  htlcLockCapacity: 'ACCOUNT_HTLC_LOCK_CAPACITY',
  disputeGasBudgetExceeded: 'ACCOUNT_DISPUTE_GAS_BUDGET_EXCEEDED',
  crossJOpeningLate: 'CROSS_J_OPENING_LATE',
  exposureCapacity: 'ACCOUNT_EXPOSURE_CAPACITY',
} as const satisfies Record<string, string>;

/** Rejections that say everything in their message. */
export const PLAIN_REJECTION_CODES = {
  validation: ACCOUNT_TX_REJECTION_CODES.validation,
  /** Account already holds MAX_ACCOUNT_HTLC_LOCKS live locks; the lock waits in the mempool. */
  htlc_lock_capacity: ACCOUNT_TX_REJECTION_CODES.htlcLockCapacity,
  delta_row_limit_exceeded: ACCOUNT_TX_REJECTION_CODES.deltaRowLimitExceeded,
  dispute_gas_budget_exceeded: ACCOUNT_TX_REJECTION_CODES.disputeGasBudgetExceeded,
  /** The payer's current capacity or lending exposure cannot carry this debit. */
  exposure_capacity: ACCOUNT_TX_REJECTION_CODES.exposureCapacity,
  cross_j_opening_late: ACCOUNT_TX_REJECTION_CODES.crossJOpeningLate,
} as const;

export type PlainRejectionKind = keyof typeof PLAIN_REJECTION_CODES;

export type AccountTxRejection =
  | Readonly<{
      kind: PlainRejectionKind;
      code: (typeof PLAIN_REJECTION_CODES)[PlainRejectionKind];
      message: string;
    }>
  | Readonly<{
      kind: 'account_closed_for_dispute';
      code: typeof ACCOUNT_TX_REJECTION_CODES.closedForDispute;
      message: string;
      status: string;
      txType: AccountTx['type'];
    }>
  | Readonly<{
      kind: 'settlement_signed_account_frozen';
      code: typeof ACCOUNT_TX_REJECTION_CODES.settlementSignedAccountFrozen;
      message: string;
      txType: AccountTx['type'];
    }>
  | Readonly<{
      kind: 'settlement_hanko_nonce_mismatch';
      code: typeof ACCOUNT_TX_REJECTION_CODES.settlementHankoNonceMismatch;
      message: string;
      suppliedNonce: number;
      requiredNonce: number;
      basis: 'workspace' | 'account';
    }>
  | Readonly<{
      kind: 'delta_token_invalid';
      code: typeof ACCOUNT_TX_REJECTION_CODES.deltaTokenInvalid;
      message: string;
      tokenId: number;
    }>;

type AccountTxEvents = {
  events: string[];
  candidateEffects?: AccountOutput[];
};

export type ApplyAccountTxApplied = Readonly<AccountTxEvents & {
  ok: true;
  outcome: 'applied';
}>;

type ApplyAccountTxHtlcSecret = Readonly<AccountTxEvents & {
  ok: true;
  outcome: 'htlc_secret';
  lockId: string;
  senderIsLeft: boolean;
  secret: HtlcSecret;
  hashlock: Hashlock;
  amount: TokenAmount;
  tokenId: TokenId;
}>;

type ApplyAccountTxHtlcError = Readonly<AccountTxEvents & {
  ok: true;
  outcome: 'htlc_error';
  lockId: string;
  hashlock: Hashlock;
  amount: TokenAmount;
  tokenId: TokenId;
  /** Payer side of the released lock; Entity followups act only on locks they sent. */
  senderIsLeft: boolean;
  reason?: string;
}>;

export type ApplyAccountTxOk =
  | ApplyAccountTxApplied
  | ApplyAccountTxHtlcSecret
  | ApplyAccountTxHtlcError;

export type ApplyAccountTxRejected = Readonly<AccountTxEvents & {
  ok: false;
  rejection: AccountTxRejection;
}>;

export type ApplyAccountTxResult = ApplyAccountTxOk | ApplyAccountTxRejected;
