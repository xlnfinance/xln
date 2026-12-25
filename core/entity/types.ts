import type { AccountCreditorPolicyRecord } from '../account/credit-policy/types';
import type { OrderbookExtState } from '../books/swap';
import type { CrossJurisdictionSwapRoute } from '../types/cross-jurisdiction';
import type { DebtEntry } from '../types/finance/debt';
import type { JHistoryFinality, JPrefixAttestation, JPrefixCertificate, JPrefixRound, ValidatorJHistory } from '../types/jurisdiction-events';
import type { HankoString } from '../types/hanko';
import type { AccountOutput, RuntimeOverlayRecord } from '../types/account';
import type { HubRebalanceConfig } from '../types/finance/rebalance';
import type { LendingState } from '../types/finance/lending';
import type {
  EntityCommandNonceState,
  EntityTx,
  PendingSettlementContinuation,
} from '../types/entity-tx';
import type { JAdapterFailure } from '../types/jurisdiction-runtime';
import type { RuntimeFailureSignal } from '../protocol/errors/failure-taxonomy';
import type { CertifiedBoardRegistryState } from '../types/entity-board-registry';
import type { EntityRegistryActionState, EntityRegistryActionSubmitState } from '../types/entity-registry-actions';
import type { JBatchState } from '../jurisdiction/machine/batch';
import type { JInput } from '../jurisdiction/machine/input';
import type { JurisdictionConfig } from '../protocol/config/jurisdiction-config';
import type { CrontabState } from './scheduler/types';
import type { EntityInfraContext } from '../types/entity/infra-context';
import type { EntityAccountMap } from './state/persistent-account-map';
export type { JurisdictionConfig } from '../protocol/config/jurisdiction-config';

export interface ConsensusConfig {
  mode: 'proposer-based' | 'gossip-based';
  threshold: bigint;
  validators: string[];
  shares: { [validatorId: string]: bigint };
  jurisdiction?: JurisdictionConfig;
}


export interface EntityLeaderState {
  activeValidatorId: string;
  view: number;
  changedAtHeight: number;
}

export interface PaybookEntry {
  hashlock: string;
  /** Private invoice note, retained only by the payment owner/final recipient. */
  description?: string;
  tokenId?: number;
  amount?: bigint;
  /** Exact outbound lock debit when an originated payment includes routing fees. */
  senderLockAmount?: bigint;
  startedAtMs?: number;
  /** True when this Entity created the payment; remains true for a self-cycle's returning hop. */
  originated?: true;
  /** Accounts holding the same canonical hashlock; there are no per-hop Entity lock identifiers. */
  inboundEntity?: string;
  outboundEntity?: string;
  /** Self-cycle legs may commit in either order and are retained until both are terminal. */
  inboundSettled?: true;
  outboundSettled?: true;
  secret?: string;
  secretAckPending?: boolean;
  secretAckStartedAt?: number;
  secretAckDeadlineAt?: number;
  /** The preimage is public on chain, so no further transaction needs to reveal it. */
  revealedOnChain?: true;
  pendingFee?: bigint;
  createdTimestamp: number;
}

/** One Entity-owned payment machine. Each live payment has exactly one hashlock-keyed entry. */
interface PaybookState {
  entries: Map<string, PaybookEntry>;
  feesEarned: bigint;
}


export type EntityBftPhase = 'prepare' | 'commit';

export interface EntityBftVoteBody {
  phase: EntityBftPhase;
  entityId: string;
  boardHash: string;
  parentFrameHash: string;
  height: number;
  view: number;
  frameHash: string;
}

export interface EntityBftVote extends EntityBftVoteBody {
  voterId: string;
  signature: string;
}

export interface EntityBftQC extends EntityBftVoteBody {
  votes: Map<string, string>;
}

export type EntityBftMessage =
  | { kind: 'vote'; vote: EntityBftVote }
  | { kind: 'qc'; qc: EntityBftQC }
  /**
   * This device's own order to ask that seat. It never crosses the network. When it names its own seat, the order is
   * to ask every other one and to sign nothing before they have answered. 'again' is the next question of a seat that
   * is held already. The two differ because a recording can bring back a hold whose answers are older than the loss.
   */
  | { kind: 'sync'; signerId: string; ask: true | 'again' }
  /**
   * Seat `signerId` asks for what it missed. `height` and `frameHash` are those of its last certified frame, `askedAt`
   * names its series of questions.
   */
  | { kind: 'sync'; signerId: string; height: number; frameHash: string; askedAt: number }
  /**
   * The answer of seat `signerId`, sent after everything else it holds for the asking seat. `height` is that of its
   * last certified frame. An asking seat that is behind and may receive it gets that frame, and the full state with it
   * when more than one frame is missing.
   */
  | {
      kind: 'synced';
      signerId: string;
      height: number;
      askedAt: number;
      /**
       * The chain height through which the answering seat has seen every activation. It signs nothing more for a board
       * that was replaced up to there. Zero while it may have voted to commit a frame above `height`.
       */
      watchedTo: number;
      /** Its last certified frame is the one that the question names, so it has the same state. */
      sameFrame?: true;
      frame?: EntityFrame;
      fullState?: EntityFullState;
    };

/** The full state right after its last certified frame, for a seat that cannot replay the frames before it. */
export type EntityFullState = {
  /** Canonical snapshot and the nodes of its board registry, in the format of the encrypted wallet backup. */
  snapshot: Uint8Array;
  /** Own Hankos that a transaction in flight or the public profile still needs, by the hash they sign. */
  hankos: Map<string, HankoString>;
  /** One seat without observers signs the Account envelopes only here (authority/account-envelopes.ts). */
  accountEnvelopesSignature?: string;
};

/** This seat signs nothing until the other seats have told it their last certified frame (authority/member-sync.ts). */
type MemberSync = {
  /** Highest certified height that is known to exist. */
  signsFrom: number;
  /**
   * This device signed until the hold began, so it knows every vote of this seat. Absent after a backup or an
   * invitation: the seat may have voted on a device that is lost.
   */
  knowsOwnVotes?: true;
  /**
   * The series of questions. `since` is when it began and is also its name in the answers, `last` is the time of the
   * last question and `times` counts them. Absent until the seat asks the board that its watcher shows now.
   */
  asked?: { since: number; last: number; times: number };
  /** What each other seat reported in answer to that series. */
  answers: Map<string, Readonly<{ height: number; watchedTo: number }>>;
};

export interface EntityBftRoundState {
  height: number;
  view: number;
  boardHash: string;
  parentFrameHash: string;
  frameHash: string;
  prepareVotes: Map<string, string>;
  commitVotes: Map<string, string>;
  prepareQC?: EntityBftQC;
  commitQC?: EntityBftQC;
  hankoReleased?: boolean;
  bufferedVotes?: EntityBftVote[];
}

export interface EntityBftVotedViews {
  height: number;
  prepare: Map<number, string>;
  commit: Map<number, string>;
  /** This device came back from a backup or an invitation: its seat may have more votes at this height. */
  incomplete?: true;
}

type BoardConsensusSafetyMode =
  | 'single-signer'
  | 'bft'
  | 'equivocation-safe-no-crash'
  | 'cft-only'
  | 'unsafe';

export interface BoardConsensusBounds {
  totalWeight: bigint;
  threshold: bigint;
  byzantineTolerance: bigint;
  crashTolerance: bigint;
  mode: BoardConsensusSafetyMode;
}

export interface EntityLeaderTimeoutVoteBody {
  entityId: string;
  targetHeight: number;
  previousFrameHash: string;
  fromView: number;
  toView: number;
  previousLeaderId: string;
  nextLeaderId: string;
}


export interface EntityLeaderTimeoutVote extends EntityLeaderTimeoutVoteBody {
  voterId: string;
  signature: string;
  /** Exact locally locked frame body (without Hankos/collectedSigs) paired with `highQC`. */
  preparedFrame?: EntityFrame;
  /** Highest PrepareQC observed by this voter for `targetHeight`. */
  highQC?: EntityBftQC;
}


export interface EntityLeaderCertificate extends EntityLeaderTimeoutVoteBody {
  /** Compact signatures for certificates whose votes carry no lock evidence. */
  votes: Map<string, string>;
  /** Individual signed votes when prepared evidence differs per voter. */
  preparedVotes?: Map<string, EntityLeaderTimeoutVote>;
  /** Set only after selecting the highest verified PrepareQC across timeout votes. */
  preparedFrameHash?: string;
  /** Highest verified PrepareQC adopted by this timeout certificate. */
  highQC?: EntityBftQC;
}


export interface EntityInput {
  entityId: string;
  /**
   * Exact local signer/replica that must process this input.
   *
   * Do not "resolve later" from entityId alone. Entity ids can have imported
   * read-only replicas, sibling jurisdiction replicas, or several validators.
   * Late proposer guessing previously let a proposal be applied to whichever
   * local replica looked convenient after routing. In financial state machines
   * the route is part of the command: entity + signer +, for network delivery,
   * runtime.
   */
  signerId: string;
  runtimeId?: string;
  from?: string;
  entityTxs?: EntityTx[];
  proposedFrame?: EntityFrame;

  // HANKO PRECOMMITS: signerId -> array of EOA sigs (one per proposedFrame.hashesToSign[])
  // Validators sign ALL hashes, proposer collects and merges into hankos after threshold
  hashPrecommitFrame?: {
    height: number;
    frameHash: string;
  };
  hashPrecommits?: Map<string, string[]>;
  /** Dedicated reliable lane for validator-local signed J-prefix evidence. */
  jPrefixAttestations?: Map<string, JPrefixAttestation>;
  leaderTimeoutVote?: EntityLeaderTimeoutVote;
  bftMessage?: EntityBftMessage;
}


/**
 * A committed Entity may address an application message to another Entity
 * without choosing that Entity's validator replica.
 *
 * The destination Entity and payload are consensus bytes. The validator and
 * Runtime route are local delivery decisions made by the parent Runtime before
 * its frame is committed. Keeping those fields unrepresentable here prevents
 * validator topology from leaking into Entity consensus.
 */
type EntityAddressedOutput = Omit<
  EntityInput,
  'signerId' | 'runtimeId' | 'from'
> & {
  signerId?: never;
  runtimeId?: never;
  from?: never;
};


/**
 * Entity consensus emits either an exact validator-to-validator protocol
 * message or an application message addressed only to its destination Entity.
 */
export type EntityOutput = EntityInput | EntityAddressedOutput;


export interface Proposal {
  id: string; // hash of the proposal
  proposer: string;
  /** Board hash in the exact authority epoch that created and may finish this proposal. */
  boardHash: string;
  /** Exact certified activation epoch; prevents A0 proposals reviving after A0 → B1 → A2. */
  boardEpoch: number;
  action: ProposalAction;
  /** Full canonical commitment to action.data, independently recomputed. */
  actionHash: string;
  // Votes: signerId → vote (string for simple votes, object for commented votes)
  votes: Map<string, 'yes' | 'no' | 'abstain' | { choice: 'yes' | 'no' | 'abstain'; comment: string }>;
  created: number; // entity timestamp when proposal was created (deterministic)
  /** The votes were enough, but the command was refused for this reason. Closed: the next draft of its author replaces it. */
  refused?: string;
}


export type ProposalAction =
  | {
      type: 'collective_message';
      data: { message: string };
    }
  | {
      type: 'entity_transaction';
      data: {
        version: 1;
        actionHash: string;
        txs: EntityTx[];
      };
    };


export interface EntitySwapPair {
  baseTokenId: number;
  quoteTokenId: number;
  pairId: string; // canonical sorted token key used by orderbook books map
}


type ExternalWalletBalanceRecord = {
  tokenAddress: string;
  tokenId?: number;
  balance: bigint;
  jHeight: number;
  transactionHash?: string;
};


type ExternalWalletAllowanceRecord = {
  tokenAddress: string;
  spender: string;
  allowance: bigint;
  jHeight: number;
  transactionHash?: string;
};


export type ExternalWalletState = {
  balances: Map<string, Map<string, ExternalWalletBalanceRecord>>;
  allowances: Map<string, Map<string, ExternalWalletAllowanceRecord>>;
};


export interface EntityState {
  entityId: string; // The entity ID this state belongs to
  height: number;
  timestamp: number;
  nonces: Map<string, number>;
  /** Bounded exact-once namespace for independently signed board-member commands. */
  entityCommandNonces?: EntityCommandNonceState;
  proposals: Map<string, Proposal>;
  config: ConsensusConfig;
  prevFrameHash?: string; // Chain linkage for BFT consensus (keccak256 of previous frame)
  leaderState?: EntityLeaderState;

  // 💰 Financial state
  // Financial invariant: entity reserves are always keyed by numeric tokenId.
  // Never persist or pass string token keys through live state.
  reserves: Map<number, bigint>; // tokenId -> amount only, metadata from TOKEN_REGISTRY
  // The Entity commits the deterministic Account replica envelope; the nested
  // Account frame commits only AccountState through accountStateRoot.
  accounts: EntityAccountMap; // committed Patricia root or explicit ephemeral frame overlay
  // External EOA balances/allowances observed through finalized J snapshots.
  // Keyed by owner EOA, then token/spender keys, so multi-validator entities
  // keep one deterministic map instead of signer-local side-channel state.
  externalWallet?: ExternalWalletState;
  // Exact settlement approvals waiting for Account mempool + ACK quiescence.
  // Bounded one-per-account; value is the governance-approved workspace hash.
  deferredAccountProposals?: Map<string, string>;
  // Exact Entity-owned continuations waiting for their bilateral Account
  // workspace to collect both Hankos. The workspace hash prevents a same-height
  // collision from executing work authorized for a different settlement.
  settlementContinuations?: Map<string, PendingSettlementContinuation>;
  /**
   * Exact multiset of self-continuation tx hashes committed by prior certified
   * Entity frames and not yet consumed (keccak256(XLN_SELF_CONTINUATION_V1, tx) -> count).
   * Prevents a minority validator or forged runtimeOutput from fabricating or
   * replaying self-continuations (prepareDispute, j_abort_sent_batch, settle_execute, etc.).
   */
  pendingSelfContinuations?: Map<string, number>;
  // 🔭 J-machine tracking (JBlock consensus)
  lastFinalizedJHeight: number;           // Last finalized J-block height
  // Finalized J-event bodies are durable J-consensus records, never live Entity
  // state. Consensus retains only the current linked-list finality anchor.
  jHistoryFinality?: JHistoryFinality;
  /** Entity-finalized active board authority for this exact jurisdiction stack. */
  certifiedBoardState?: CertifiedBoardRegistryState;

  // ⏰ Declarative entity-local schedule. Persisted as pure data and rebound to handlers at runtime.
  crontabState?: CrontabState;

  // 📦 J-Batch system - accumulates operations for on-chain submission (typed in j-batch.ts)
  jBatchState?: JBatchState;
  /** Bounded current EntityRegistry nonce plus at most one committed action. */
  entityRegistryActionState?: EntityRegistryActionState;
  /** One Entity-wide X25519 public key. The private key is Runtime infrastructure only. */
  entityEncryptionPublicKey: string;

  // Public entity-owned profile fields.
  // These are part of consensus state and are the source of truth for gossip.
  profile: {
    name: string;
    isHub: boolean;
    entityKind?: import('./profile').ProfileEntityKind;
    sectors?: import('./profile').ProfileEntitySector[];
    avatar: string;
    bio: string;
    website: string;
  };

  // 🔒 One payment machine. Account locks, forwarding, secret propagation and fees share one entry.
  paybook: PaybookState;

  // 💳 Debt ledger — mirrored on both debtor and creditor sides from canonical j-events.
  outDebtsByToken?: Map<number, Map<string, DebtEntry>>;
  inDebtsByToken?: Map<number, Map<string, DebtEntry>>;

  // 📊 Orderbook Extension - Hub matching engine (typed in orderbook/types.ts)
  orderbookExt?: OrderbookExtState;

  // 💱 Swap market config
  // Kept in entity state so UI and runtime use one source of truth.
  swapTradingPairs?: EntitySwapPair[];

  // Cross-jurisdiction swap routes are duplicated into sibling entities so
  // target-side recovery does not depend on relay/profile gossip.
  crossJurisdictionSwaps?: Map<string, CrossJurisdictionSwapRoute>;
  // Exact one-shot user authorization. Both user sibling Entities record the
  // same immutable intent before either prepared Account leg is admissible.
  crossJurisdictionAuthorizations?: Map<string, CrossJurisdictionSwapRoute>;

  // 🔄 Rebalance Configuration - Hub-level matching strategy
  hubRebalanceConfig?: HubRebalanceConfig;

  // 🏦 Hub lending pools and term loans. This is hub-local consensus state:
  // borrowers receive ordinary bilateral credit, while the hub records term,
  // rate, and maturity here.
  lending?: LendingState;

  // What each counterparty may owe this Entity. Private to the Entity: part of
  // its own state root, never of the bilateral AccountStateRoot.
  accountCreditPolicies?: Record<string, AccountCreditorPolicyRecord>;

  // Signers outside the consensus that get every certified frame and the full state, such as a future director. They
  // sign, propose and vote nothing. Sorted signer addresses; absent when there is none.
  observers?: string[];

}


/** Derived open swap order entry for UI/debug projections */
export interface SwapBookEntry {
  offerId: string;
  accountId: string;        // counterparty entity ID where order lives
  giveTokenId: number;
  giveAmount: bigint;       // remaining amount
  wantTokenId: number;
  wantAmount: bigint;       // remaining want
  createdHeight: number;
  priceTicks: bigint;
}


/** Hash type for entity-level signing */
export type HashType =
  | 'entityFrame'
  | 'entityOutput'
  | 'accountFrame'
  | 'dispute'
  | 'settlement'
  | 'profile'
  | 'jBatch'
  | 'entityRegistryAction'
  | 'accountEnvelopes';


/** Hash with type info for entity-level signing */
export interface HashToSign {
  hash: string;
  type: HashType;
  context: string;  // e.g., "account:0002:frame:1" or "account:0002:dispute"
}


export interface EntityFrame {
  height: number;
  /** Exact predecessor committed by this frame hash. Never inferred from transport order. */
  parentFrameHash: string;
  /** Exact post-replay consensus root signed by every validator. */
  stateRoot: string;
  /** Signed compact post-state authority commitment for durable lineage verification. */
  authorityRoot: string;
  /** Proposer-chosen deterministic frame time; validators replay with this value. */
  timestamp: number;
  /** Exact proposer-observed public infrastructure used for deterministic replay. */
  entityContext: EntityInfraContext;
  txs: EntityTx[];
  /**
   * Deterministic activity produced while replaying `txs`.
   *
   * Events belong to the signed frame carried by the bounded Runtime WAL, never to the
   * ever-growing EntityState. This keeps replay auditable without making every
   * future state transition carry all past presentation data.
   */
  events: EntityFrameEvent[];
  hash: string;
  leader: {
    proposerSignerId: string;
    view: number;
    prepareSignature?: string;
    certificate?: EntityLeaderCertificate;
    /** View-change authorization to relay this exact already-prepared frame. */
    relayCertificate?: EntityLeaderCertificate;
  };
  /** Irreversible CommitQC certifying multi-signer finality for this frame. */
  commitQC?: EntityBftQC;

  /** Independent board authorization for the exact J prefix, when one is due. */
  jPrefixCertificate?: JPrefixCertificate;

  // HANKO SYSTEM:
  // 1. During frame creation: proposer collects hashes that need signing
  hashesToSign: HashToSign[];  // Entity frame hash + account-level hashes with types

  // 2. During precommit: validators send EOA signatures (one per hash)
  // signerId -> array of EOA signatures (indexes match hashesToSign[])
  collectedSigs?: Map<string, string[]>;

  // 3. After threshold: only the EntityFrame quorum Hanko (hashesToSign[0]).
  // Secondary Hankos are materialized at commit and retained only by their
  // latest Account/dispute/output/J payload, never duplicated in lineage.
  hankos?: HankoString[];
}


export type EntityFrameEvent =
  | {
      type: 'status';
      message: string;
    }
  | {
      type: 'text';
      /** Validator whose signed Entity command authored this text event. */
      validatorId: string;
      message: string;
    };


/**
 * Durable quorum certificate for one Entity state transition.
 *
 * The full frame carries one validator signature bundle variant, while
 * `postAuthority` exposes only the compact authority fields committed by the
 * signed `authorityRoot`. Storage validates and deterministically selects one
 * individually valid certificate variant for each immutable frame body.
 */
export interface EntityFrameAuthority {
  config: ConsensusConfig;
  leaderState: EntityLeaderState;
}


export interface CertifiedEntityFrameLink {
  frame: EntityFrame;
  postAuthority: EntityFrameAuthority;
}


/** Locally trusted genesis/checkpoint root published by the authoritative R-frame WAL. */
export type EntityCandidateEffect =
  | Extract<AccountOutput, { kind: 'runtimeEvent' | 'debug' }>
  | {
      kind: 'entityFrameCommitted';
      entityId: string;
      signerId: string;
      link: CertifiedEntityFrameLink;
    }
  | {
      kind: 'accountFrameCommitted';
      entityId: string;
      counterpartyId: string;
    };


/**
 * Validator-private candidate for one exact proposed Entity frame.
 *
 * Certified `EntityReplica.state` remains unchanged until the matching Hanko
 * commits this bundle. The frame hash and height make its speculative state,
 * outputs and storage delta indivisible: restore must never combine pieces
 * from different proposals. This is durable local metadata, not protocol
 * payload and never a second certified State.
 */
export interface EntityCandidate {
  frameHash: string;
  height: number;
  state: EntityState;
  outputs: EntityOutput[];
  jOutputs: JInput[];
  hashesToSign: HashToSign[];
  /** Notifications interpreted only after this exact frame commits. */
  candidateEffects: EntityCandidateEffect[];
  /** Storage invalidations interpreted only after this exact frame commits. */
  storageChanges: RuntimeOverlayRecord[];
  /** Proposal-envelope Account ids; unioned with storageChanges at Hanko attachment. */
  proposableAccounts?: readonly string[];
  /** Authority already computed by the proposer; lets the certified link skip a recompute. */
  authority?: EntityFrameAuthority;
}


export interface EntityReplica {
  entityId: string;
  signerId: string;
  state: EntityState;
  mempool: EntityTx[];
  /** The queued commands that this seat signed itself (RAM-only: no checkpoint is cut while work waits). */
  ownCommands?: ReadonlySet<EntityTx>;
  proposal?: EntityFrame;
  lockedFrame?: EntityFrame; // Frame this validator is locked/precommitted to
  /** Active Jolteon-BFT round state for the current pending height (RAM-only). */
  bftRound?: EntityBftRoundState;
  /** Highest verified PrepareQC locked by this validator for the current height (RAM-only). */
  lockedQC?: EntityBftQC;
  /** Verified PrepareQC received before its matching proposal body arrived (RAM-only). */
  pendingPrepareQC?: EntityBftQC;
  /** Irreversible CommitQC certifying the active height while Hanko shares finish (RAM-only). */
  commitQC?: EntityBftQC;
  /** Per-(height, view, phase) signed vote fence preventing cross-branch equivocation (RAM-only). */
  bftVotedViews?: EntityBftVotedViews;
  /** Present while this seat may not sign. */
  memberSync?: MemberSync;
  /** When this device last asked each observer who then answered that it has the same state (RAM-only). */
  confirmedObservers?: ReadonlyMap<string, number>;
  /**
   * Local RAM-only wake suppression while all queued payments wait for a local
   * Account queue deferral deadline (`MAX_PENDING_FRAME_DEFERRAL_MS`). Never
   * serialized, never hashed, and invalidated on any height or mempool change.
   */
  paymentHoldWake?: Readonly<{ retryAt: number; entityHeight: number; mempoolLength: number }>;
  /** One validator-local speculative frame; commits never trust proposer-supplied post-state. */
  candidate?: EntityCandidate;
  /** Current finalized certificate only; older frames are available only while retained in the Runtime WAL. */
  certifiedFrameHead?: CertifiedEntityFrameLink;
  isProposer: boolean;
  leaderVotes?: Map<string, EntityLeaderTimeoutVote>;
  pendingLeaderCertificate?: EntityLeaderCertificate;
  /** Highest view timeout vote signed by this replica for the current height; never wiped by peer vote collections. */
  localLeaderTimeoutView?: { targetHeight: number; toView: number };
  lastConsensusProgressAt?: number;
  /** Validator-private durable J-chain evidence; never part of EntityState. */
  jHistory?: ValidatorJHistory;
  /** Signed validator heads for the current Entity-height J-prefix round. */
  jPrefixRound?: JPrefixRound;
  /** Validator-private J submission receipt; never part of EntityState consensus. */
  jSubmitState?: {
    jurisdictionName: string;
    batchHash: string;
    entityNonce: number;
    batchGeneration: number;
    submitAttempts: number;
    lastSubmittedAt: number;
    txHash?: string;
    lastFailure?: {
      message: string;
      failedAt: number;
      failure: RuntimeFailureSignal;
      adapterFailure?: JAdapterFailure;
    };
    terminalFailure?: {
      message: string;
      failedAt: number;
      failure: RuntimeFailureSignal;
      adapterFailure?: JAdapterFailure;
    };
    lastResultAttemptId?: string;
    lastResultAt?: number;
    lastResultOutcome?: 'submitted' | 'eventBarrier' | 'transientFailure' | 'terminalFailure' | 'reconciled';
    /** Canonical full payload of lastResultAttemptId; detects conflicting WAL duplicates. */
    lastResultFingerprint?: string;
    /** Bounded durable fingerprints for recent processed attempt IDs. */
    resultFingerprints?: Record<string, string>;
    /** Oldest-to-newest deterministic order for the bounded dedupe journal. */
    resultFingerprintOrder?: string[];
  };
  /** Validator-local EntityRegistry submit receipt; never part of Entity consensus. */
  entityRegistryActionSubmitState?: EntityRegistryActionSubmitState;
  // Position is RELATIVE to j-machine (jurisdiction)
  // Frontend calculates: worldPos = jMachine.position + relativePosition
  position?: {
    x: number;      // Relative X offset from j-machine center
    y: number;      // Relative Y offset from j-machine center
    z: number;      // Relative Z offset from j-machine center
    jurisdiction?: string; // Which j-machine this entity belongs to (defaults to activeJurisdiction)
  };

  // HANKO WITNESS STORAGE (NOT part of state hash - stored alongside, not inside)
  // Persists finalized hankos for on-chain disputes, settlements, batch submissions
  hankoWitness?: Map<string, {
    hanko: HankoString;
    type: 'accountFrame' | 'dispute' | 'profile' | 'settlement' | 'jBatch' | 'entityRegistryAction';
    entityHeight: number;  // Height when created
    createdAt: number;     // Timestamp
  }>;
}
