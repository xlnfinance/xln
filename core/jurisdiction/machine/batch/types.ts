import type { ProofBodyStruct } from '../../../../jurisdictions/typechain-types/Depository.sol/Depository.js';
import type { JurisdictionConfig } from '../../../entity/types';
import type { RuntimeFailureSignal } from '../../../protocol/errors/failure-taxonomy';
import type { CrossJurisdictionRevealWitness } from '../../../types/cross-jurisdiction';

export interface JBatch {
  reserveToExternalToken: Array<{
    receivingEntity: string;
    tokenId: number;
    amount: bigint;
  }>;
  externalTokenToReserve: Array<{
    entity: string;
    contractAddress: string;
    externalTokenId: bigint;
    tokenType: number;
    internalTokenId: number;
    amount: bigint;
  }>;
  reserveToReserve: Array<{
    receivingEntity: string;
    tokenId: number;
    amount: bigint;
  }>;
  reserveToCollateral: Array<{
    tokenId: number;
    receivingEntity: string;
    pairs: Array<{
      entity: string;
      amount: bigint;
    }>;
  }>;
  collateralToReserve: Array<{
    counterparty: string;
    tokenId: number;
    amount: bigint;
    nonce: number;
    sig: string;
  }>;
  settlements: Array<{
    leftEntity: string;
    rightEntity: string;
    diffs: Array<{
      tokenId: number;
      leftDiff: bigint;
      rightDiff: bigint;
      collateralDiff: bigint;
      ondeltaDiff: bigint;
    }>;
    forgiveDebts: Array<{
      leftIsDebtor: boolean;
      tokenId: number;
      debtIndex: number;
      createdSeq: bigint;
    }>;
    sig: string;
    nonce: number;
  }>;
  disputeStarts: Array<{
    counterentity: string;
    nonce: number;
    proposerIsLeft: boolean;
    proofbodyHash: string;
    initialProofbody: ProofBodyStruct;
    watchSeed: string;
    sig: string;
    starterInitialArguments: string;
    starterCounterArguments: string;
    starterCounterProofCommitment: string;
  }>;
  counterDisputes: Array<{
    counterentity: string;
    initialNonce: number;
    initialProofbodyHash: string;
    counterNonce: number;
    proposerIsLeft: boolean;
    counterProofbody: ProofBodyStruct;
    sig: string;
  }>;
  disputeFinalizations: Array<{
    counterentity: string;
    initialNonce: number;
    finalNonce: number;
    proposerIsLeft: boolean;
    initialProofbodyHash: string;
    finalProofbody: ProofBodyStruct;
    starterArguments: string;
    otherArguments: string;
    sig: string;
    startedByLeft: boolean;
    cooperative: false;
    /** Exact authenticated L1 deadline; runtime-only and not ABI-encoded. */
    submitNotBeforeTimestamp?: number;
  }>;
  revealSecrets: Array<{
    transformer: string;
    secret: string;
  }>;
  hashLadderRegistrations: Array<{
    fullHash: string;
    partialRoot: string;
    witness: CrossJurisdictionRevealWitness;
  }>;
}

type JBatchStatus = 'empty' | 'accumulating' | 'sent' | 'failed';

export interface SentJBatch {
  batch: JBatch;
  batchHash: string;
  encodedBatch: string;
  entityNonce: number;
  firstSubmittedAt: number;
  lastSubmittedAt: number;
  submitAttempts: number;
  feeOverrides?: Extract<import('../../../types/jurisdiction-runtime').JTx, { type: 'batch' }>['data']['feeOverrides'];
  txHash?: string;
  lastFailure?: {
    message: string;
    failedAt: number;
    failure: RuntimeFailureSignal;
  };
  terminalFailure?: {
    message: string;
    failedAt: number;
    failure?: RuntimeFailureSignal;
  };
}

export interface JBatchState {
  batch: JBatch;
  jurisdiction: JurisdictionConfig | null;
  lastBroadcast: number;
  broadcastCount: number;
  failedAttempts: number;
  status: JBatchStatus;
  sentBatch?: SentJBatch;
  /**
   * Ordinary operations that the person has signed and that wait to leave: behind dispute work, or withdrawn and to be
   * signed again. They follow by themselves. Ordinary operations of `batch` are unsigned and wait for the person. So do
   * those of a withdrawn batch with an approved price: nothing is sent at a price that nobody approved.
   * Each batch stays separate because merging them can exceed contract limits; dispute operations of a withdrawn batch
   * return to the draft, which holds any number of them.
   */
  recoveryBatches?: JBatch[];
  /**
   * Signed batches replaced while their nonce was free. The contract takes them from anyone,
   * so each stays minable until the chain spends that nonce.
   */
  supersededBatches?: SentJBatch[];
  /** Work that needs no signature waits behind the batch in flight. */
  autoBroadcastDraft?: boolean;
  /** The last batch that was not deadline work held dispute operations, so ordinary work has the next turn. */
  ordinaryNext?: true;
  entityNonce?: number;
}

export type OptionalDisputeArgumentWarning = Readonly<{
  code:
    | 'DISPUTE_OPTIONAL_ARGUMENT_MALFORMED'
    | 'DISPUTE_OPTIONAL_ARGUMENT_OVERSIZED'
    | 'DISPUTE_OPTIONAL_ARGUMENT_AGGREGATE_OVERSIZED';
  context: string;
  originalBytes: number;
  limitBytes: number;
}>;

export type SanitizedOptionalDisputeArgument = Readonly<{
  value: string;
  warnings: readonly OptionalDisputeArgumentWarning[];
}>;

export type SettlementBatchOp = JBatch['settlements'][number];
export type HashLadderRegistration = JBatch['hashLadderRegistrations'][number];
