import type { JAdapterFailure } from './jurisdiction-runtime';

export type EntityRegistryExecutableActionKind = 'entityTransferTokens' | 'releaseControlShares';
export type EntityRegistryActionKind = EntityRegistryExecutableActionKind | 'cancelPendingAction';

type EntityRegistryTransferPayload = Readonly<{
  to: string;
  tokenId: bigint;
  amount: bigint;
}>;

type EntityRegistryReleaseControlSharesPayload = Readonly<{
  recipientAddress: string;
  controlAmount: bigint;
  dividendAmount: bigint;
  purpose: string;
}>;

export type EntityRegistryActionPayload =
  | Readonly<{
      kind: 'entityTransferTokens';
      transfer: EntityRegistryTransferPayload;
    }>
  | Readonly<{
      kind: 'releaseControlShares';
      release: EntityRegistryReleaseControlSharesPayload;
    }>
  | Readonly<{
      kind: 'cancelPendingAction';
      cancel: {
        cancelledActionHash: string;
        cancelledActionKind: 0 | 1 | 2 | 3;
      };
    }>;

/** Exact consensus intent. The domain is derived from trusted Entity config. */
export type EntityRegistryActionIntent = Readonly<{
  version: 1;
  entityId: string;
  entityNumber: bigint;
  chainId: bigint;
  entityRegistryAddress: string;
  boardEpoch: bigint;
  actionNonce: bigint;
  actionHash: string;
  generation: number;
  createdAt: number;
  payload: EntityRegistryActionPayload;
}>;

/** Bounded Entity-consensus state: at most one action can be in flight. */
export type EntityRegistryActionState = {
  version: 1;
  confirmedNonce: bigint;
  generation: number;
  pending?: EntityRegistryActionIntent;
};

type EntityRegistryActionSubmitAttempt = Readonly<{
  attemptId: string;
  attemptNumber: number;
  attemptedAt: number;
  generation: number;
}>;

export type EntityRegistryActionJTxData = {
  intent: EntityRegistryActionIntent;
  signerId: string;
  hankoSignature?: string;
  runtimeSubmitAttempt?: EntityRegistryActionSubmitAttempt;
};

type EntityRegistryActionSubmitOutcome =
  | 'submitted'
  | 'eventBarrier'
  | 'transientFailure'
  | 'terminalFailure'
  | 'reconciled';

/** Validator-local receipt state; never included in Entity consensus roots. */
export type EntityRegistryActionSubmitState = {
  jurisdictionName: string;
  actionHash: string;
  actionNonce: bigint;
  generation: number;
  submitAttempts: number;
  lastSubmittedAt: number;
  txHash?: string;
  lastFailure?: {
    message: string;
    failedAt: number;
    adapterFailure?: JAdapterFailure;
  };
  terminalFailure?: {
    message: string;
    failedAt: number;
    adapterFailure?: JAdapterFailure;
  };
  lastResultAttemptId?: string;
  lastResultAt?: number;
  lastResultOutcome?: EntityRegistryActionSubmitOutcome;
  lastResultFingerprint?: string;
  resultFingerprints?: Record<string, string>;
  resultFingerprintOrder?: string[];
};

export type RetryEntityRegistryActionData = {
  entityId: string;
  signerId: string;
  jurisdictionName: string;
  actionHash: string;
  actionNonce: bigint;
  generation: number;
};

export type RecordEntityRegistryActionSubmitResultData = RetryEntityRegistryActionData & {
  attemptId: string;
  attemptNumber: number;
  attemptedAt: number;
  outcome: EntityRegistryActionSubmitOutcome;
  message?: string;
  adapterFailure?: JAdapterFailure;
  txHash?: string;
};

export type EntityRegistryActionExecutedData = {
  entityId: string;
  actionNonce: string | bigint;
  actionHash: string;
  actionKind: 0 | 1 | 2 | 3;
};

export type EntityRegistryActionCancelledData = {
  entityId: string;
  actionNonce: string | bigint;
  cancelledActionHash: string;
  cancelledActionKind: 0 | 1 | 2 | 3;
  cancelHash: string;
};
