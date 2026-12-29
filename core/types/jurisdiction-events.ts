import type { ProofBodyStruct } from '../../jurisdictions/typechain-types/Depository.sol/Depository';

/**
 * Common metadata for all J-events (for JBlock tracking).
 */
interface JEventMetadata {
  blockNumber?: number;
  blockHash?: string;
  transactionHash?: string;
  /** Canonical EVM log position within the block. */
  logIndex?: number;
  /** Stable order when one Solidity log expands into multiple xln events. */
  eventIndex?: number;
}

export interface DisputeFinalizationEvidence {
  sender: string;
  counterentity: string;
  initialNonce: string;
  finalNonce: string;
  initialProofbodyHash: string;
  finalProofbodyHash: string;
  /** Signed branch identity; required because equal-nonce LEFT beats RIGHT. */
  proposerIsLeft: boolean;
  leftArguments: string;
  rightArguments: string;
  startedByLeft: boolean;
  sig: string;
  /** Secrets by which the chain paid payments of the final body, sorted. Missing means that nobody has read them yet. */
  revealedSecrets?: string[];
}

/**
 * One decoded jurisdiction log at the external-I/O boundary.
 *
 * BrowserVM, EVM RPC, and TRON all produce this envelope. Coordinates remain
 * optional until the adapter has attached the canonical block and transaction
 * evidence required by `JEvent`.
 */
export interface JEventIngress {
  name: string;
  args: Record<string, unknown>;
  blockNumber?: number;
  blockHash?: string;
  transactionHash?: string;
  logIndex?: number;
  disputeFinalizationEvidence?: DisputeFinalizationEvidence;
}

/** A decoded jurisdiction log with the coordinates required for ingestion. */
export type JEvent = JEventIngress & {
  blockNumber: number;
  blockHash: string;
  transactionHash: string;
};

/**
 * Jurisdiction event types - discriminated union for type safety.
 * Each on-chain event has its own typed data structure.
 */
export type JurisdictionEvent =
  | (JEventMetadata & {
      type: 'FoundationBootstrapped';
      data: {
        recipient: string;
        boardHash: string;
        controlTokenId: string;
        dividendTokenId: string;
      };
    })
  | (JEventMetadata & {
      type: 'EntityRegistered';
      data: {
        entityId: string;
        entityNumber: string;
        boardHash: string;
      };
    })
  | (JEventMetadata & {
      type: 'BoardActivated';
      data: {
        entityId: string;
        previousBoardHash: string;
        newBoardHash: string;
        /** Exclusive Unix-second validity boundary emitted by EntityRegistry. */
        previousBoardValidUntil: string;
        /** EntityRegistry boardEpochs[entityId] after this activation (>= 1). */
        boardEpoch: string;
        /** abi.encode(Board) whose keccak256 is newBoardHash: who sits on the board now. */
        encodedBoard: string;
      };
    })
  | (JEventMetadata & {
      type: 'ReserveUpdated';
      data: {
        entity: string;
        tokenId: number;
        newBalance: string;
        symbol?: string;
        decimals?: number;
      };
    })
  | (JEventMetadata & {
      type: 'ExternalWalletSnapshot';
      data: {
        entityId: string;
        owner: string;
        nativeBalance?: string;
        tokenBalances?: Array<{
          tokenAddress: string;
          tokenId?: number;
          balance: string;
        }>;
        allowances?: Array<{
          tokenAddress: string;
          spender: string;
          allowance: string;
        }>;
      };
    })
  | (JEventMetadata & {
      type: 'ExternalWalletDelta';
      data: {
        entityId: string;
        owner: string;
        tokenAddress: string;
        tokenId?: number;
        balanceDelta?: string;
        spender?: string;
        allowance?: string;
      };
    })
  | (JEventMetadata & {
      type: 'SecretRevealed';
      data: {
        hashlock: string;
        revealer: string;
        secret: string;
      };
    })
  | (JEventMetadata & {
      type: 'AccountSettled';
      data: {
        leftEntity: string;
        rightEntity: string;
        tokenId: number;
        leftReserve: string;
        rightReserve: string;
        collateral: string;
        ondelta: string;
        nonce: number;
      };
    })
  | (JEventMetadata & {
      type: 'HankoBatchProcessed';
      data: {
        entityId: string;
        batchHash: string;
        nonce: number;
      };
    })
  | (JEventMetadata & {
      type: 'EntityRegistryActionExecuted';
      data: {
        entityId: string;
        actionNonce: string;
        actionHash: string;
        actionKind: 0 | 1 | 2 | 3;
      };
    })
  | (JEventMetadata & {
      type: 'EntityRegistryActionCancelled';
      data: {
        entityId: string;
        actionNonce: string;
        cancelledActionHash: string;
        cancelledActionKind: 0 | 1 | 2 | 3;
        cancelHash: string;
      };
    })
  | (JEventMetadata & {
      type: 'DebtCreated';
      data: {
        debtor: string;
        creditor: string;
        tokenId: number;
        amount: string;
        debtIndex: number;
        debtSeq: string;
      };
    })
  | (JEventMetadata & {
      type: 'DisputeStarted';
      data: {
        sender: string;
        counterentity: string;
        nonce: string;
        proposerIsLeft: boolean;
        proofbodyHash: string;
        watchSeed: string;
        starterInitialArguments: string;
        starterCounterArguments: string;
        starterCounterProofbodyHash: string;
        initialProofbody: ProofBodyStruct;
        disputeTimeout: number;
        disputeStartTimestamp: number;
        leftResponseSeconds: number;
        rightResponseSeconds: number;
        batchNonce?: number;
      };
    })
  | (JEventMetadata & {
      type: 'DisputeFinalized';
      data: {
        sender: string;
        counterentity: string;
        initialNonce: string;
        initialProofbodyHash: string;
        finalProofbodyHash: string;
        finalizationEvidenceHash: string;
        finalProofbody: ProofBodyStruct;
        batchNonce?: number;
      };
    })
  | (JEventMetadata & {
      type: 'CounterDisputeRegistered';
      data: {
        sender: string;
        counterentity: string;
        nonce: number;
        proposerIsLeft: boolean;
        proofbodyHash: string;
        counterProofbody: ProofBodyStruct;
      };
    })
  | (JEventMetadata & {
      // Cross-j pull settlement evidence, written by anyone. The whole witness
      // rides the event, so whoever watches this chain can carry it to the
      // other one without tracing the transaction.
      type: 'HashLadderRevealRegistered';
      data: {
        ladderHash: string;
        /** The second of the raise. A Source Pull does not count one after its window. */
        raisedAt: number;
        fillRatio: number;
        fullSecret: string;
        reveals: [string, string, string, string];
      };
    })
  | (JEventMetadata & {
      type: 'DebtEnforced';
      data: {
        debtor: string;
        creditor: string;
        tokenId: number;
        amountPaid: string;
        remainingAmount: string;
        newDebtIndex: number;
      };
    })
  | (JEventMetadata & {
      type: 'DebtForgiven';
      data: {
        debtor: string;
        creditor: string;
        tokenId: number;
        amountForgiven: string;
        debtIndex: number;
      };
    });

/** One event-bearing EVM block inside an ordered jurisdiction range. */
export interface JurisdictionEventBlock {
  blockNumber: number;
  blockHash: string;
  eventsHash: string;
  events: JurisdictionEvent[];
  disputeFinalizationEvidence?: DisputeFinalizationEvidence[];
  disputeFinalizationEvidenceHash?: string;
}

/**
 * One proposer-authenticated jurisdiction prefix. Validators compare this
 * exact ordered range with their own durable local history before signing the
 * enclosing Entity frame; the Entity Hanko is the only quorum certificate.
 */
export interface JurisdictionEventData {
  from: string;
  jurisdictionRef: string;
  baseHeight: number;
  scannedThroughHeight: number;
  tipBlockHash: string;
  eventHistoryRoot: string;
  rangeHash: string;
  blocks: JurisdictionEventBlock[];
  signature: string;
  observedAt: number;
}

/**
 * One canonical event-bearing jurisdiction block as observed by a validator.
 * This is local evidence until an Entity frame includes the same ordered
 * block in a J range and obtains the normal Entity Hanko.
 */
export interface ValidatorJEventBlock {
  jurisdictionRef: string;
  jHeight: number;
  jBlockHash: string;
  eventsHash: string;
  events: JurisdictionEvent[];
  disputeFinalizationEvidence?: DisputeFinalizationEvidence[];
  disputeFinalizationEvidenceHash?: string;
}

export interface ValidatorJBlockHeader {
  jHeight: number;
  jBlockHash: string;
}

/**
 * Validator-private, durable J-chain view. It is persisted with EntityReplica
 * metadata but deliberately excluded from EntityState and every consensus
 * hash: validators may be synchronized to different chain heights.
 */
export interface ValidatorJHistory {
  jurisdictionRef: string;
  scannedThroughHeight: number;
  /** Highest uninterrupted local scan, excluding isolated future receipts. */
  contiguousThroughHeight: number;
  tipBlockHash: string;
  eventBlocks: Map<number, ValidatorJEventBlock>;
  blockHashes: Map<number, string>;
}

/**
 * Exact validator-local J prefix body authorized for one Entity frame round.
 * A validator signs at most one claim per signer + target Entity height. A
 * later local scan stays durable and becomes the vote for the next height
 * after this round commits; it never mutates or supersedes this signed vote.
 */
export interface JPrefixClaim {
  jurisdictionRef: string;
  baseHeight: number;
  scannedThroughHeight: number;
  tipBlockHash: string;
  eventHistoryRoot: string;
  rangeHash: string;
  blocks: JurisdictionEventBlock[];
}

/**
 * One validator's signed, locally derived jurisdiction head.
 *
 * A signer commits to all relevant events and only bounded shared anchors.
 * Empty heights without a signed anchor are never quorum candidates.
 */
export interface JPrefixAttestation extends JPrefixClaim {
  version: 1;
  entityId: string;
  targetEntityHeight: number;
  parentFrameHash: string;
  validatorId: string;
  firstHash?: string;
  successorHash?: string;
  heartbeatHash?: string;
  checkpointHash?: string;
  signature: string;
}

/** Weighted certificate selecting the highest exact prefix common to its signed head set. */
export interface JPrefixCertificate {
  version: 1;
  entityId: string;
  targetEntityHeight: number;
  parentFrameHash: string;
  jurisdictionRef: string;
  baseHeight: number;
  selected: JPrefixClaim;
  attestations: Map<string, JPrefixAttestation>;
}

/** Validator-private durable collection for one Entity-height J-prefix round. */
export interface JPrefixRound {
  targetEntityHeight: number;
  parentFrameHash: string;
  jurisdictionRef: string;
  baseHeight: number;
  attestations: Map<string, JPrefixAttestation>;
  certificate?: JPrefixCertificate;
}

/** One current Entity-certified settlement-chain head. */
export interface JHistoryFinality {
  jurisdictionRef: string;
  baseHeight: number;
  finalizedThroughHeight: number;
  tipBlockHash: string;
  /** Rolling commitment advanced from the preceding certified root. */
  eventHistoryRoot: string;
  proposerSignerId: string;
  proposerSignature: string;
  entityHeight: number;
}
