import type { CertifiedBoardNodeStore } from '../types/entity-board-registry';
import type { JReplica } from '../types/jurisdiction-runtime';
import type { LogCategory } from '../types/logging';
import type { EntityReplica, EntityState } from './types';
import type { EntityInfraContext, FailedEntityProposal } from '../types/entity/infra-context';
import type { AccountAuthorityExecutionScope } from '../account/consensus/context';
import type { AccountInput, AccountReplica } from '../types/account';
import type { EntityTx } from '../types/entity-tx';
import type { HankoString } from '../types/hanko';
import type { BookIntentSlot } from './books/book-intents';
import type { AccountEnvelopeUpdate } from '../account/envelope/entity-update';

export type AccountAuthorityFrameBeginRequest = Readonly<{
  ownerEntityId: string;
  /** Parent Account root reconciles a held Rust candidate without Commit/Abort RPCs. */
  expectedAccountsRoot: string;
  entityState: EntityState;
  entityContext: EntityInfraContext;
  entityTxs: readonly EntityTx[];
  accounts: ReadonlyMap<string, AccountReplica>;
  accountForWrite(accountId: string): AccountReplica | undefined;
  createInboundAccount(input: AccountInput): Readonly<{
    account: AccountReplica;
    clauseEvaluator: string;
  }>;
  entityTimestamp: number;
  finalizedJHeight: number;
}>;

export type AccountAuthorityFrameOutboundRequest = Readonly<{
  entityState: EntityState;
  entityHeight: number;
  accounts: ReadonlyMap<string, AccountReplica>;
  accountForWrite(accountId: string): AccountReplica | undefined;
  proposalAccountIds: readonly string[];
  forcedProposalAccountIds?: ReadonlySet<string>;
  timestamp: number;
  jHeight: number;
}>;

export type AccountAuthorityFrameBooksRequest = Readonly<{
  entityState: EntityState;
  slots: readonly BookIntentSlot[];
}>;

export type AccountAuthorityCommittedHanko = Readonly<{
  hash: string;
  hanko: HankoString;
  type: 'accountFrame' | 'dispute' | 'settlement';
  entityHeight: number;
  createdAt: number;
}>;

export type AccountAuthorityCommittedHankosRequest = Readonly<{
  ownerEntityId: string;
  entityState: EntityState;
  entityHeight: number;
  touchedAccountIds: readonly string[];
  hankos: ReadonlyMap<string, AccountAuthorityCommittedHanko>;
}>;

/** Pre-worker Account snapshot used by Entity admission guards on H1 so worker execution never hides pre-state. */
export type AccountAuthorityInboundPreState = Readonly<{
  currentHeight: number;
  locks: ReadonlyMap<string, import('../types/account').HtlcLock>;
}>;

export type AccountAuthorityEntityStageCheckpoint = Readonly<{
  inboundCursor: number;
  admissionRequestsLen: number;
  admissionCausalOrdersLen: number;
  outboundEventSeq: number;
  outboundGenesisKeys: ReadonlySet<string>;
  stagedTxs: ReadonlyMap<string, readonly import('../types/account').AccountTx[]>;
  envelopeUpdatesLen: number;
  generatedAdmissionCursor: number;
}>;

/** Narrow child-machine capability; lifecycle ownership remains in Runtime. */
export interface AccountAuthorityEntityStageCapability extends AccountAuthorityExecutionScope {
  /** Account work queued in this Entity frame; it reaches `mempool` only when the workers apply it. */
  stagedAccountTxs(accountId: string): readonly import('../types/account').AccountTx[];
  checkpoint?(): AccountAuthorityEntityStageCheckpoint;
  rollbackTo?(checkpoint: AccountAuthorityEntityStageCheckpoint): void;
  hasPreStage1OutboundLock?(accountId: string, hashlock: string, iAmLeft: boolean): boolean;
  peekInboundPreState?(
    accountId: string,
    input: import('../types/account').AccountInput,
  ): AccountAuthorityInboundPreState | undefined;
  beginEntityAccountFrame(request: AccountAuthorityFrameBeginRequest): Promise<void>;
  /** The inputs of this Entity frame that the Account batch refused. None of them changed its Account. */
  refusedAccountInputs?(): ReadonlySet<unknown>;
  executeEntityBooks(request: AccountAuthorityFrameBooksRequest): Promise<void>;
  recordAccountEnvelopeUpdate(
    accountId: string,
    update: AccountEnvelopeUpdate,
    preUpdateGenesisAccount?: import('../types/account').AccountReplica,
  ): void;
  prepareEntityAccountOutbound(request: AccountAuthorityFrameOutboundRequest): Promise<void>;
  finishEntityAccountFrame(): void;
  discardFinishedAttempt?(): Promise<void>;
  hasMatchingAccountsRoot?(expectedAccountsRoot: string): Promise<boolean>;
  installCommittedAccountHankos(request: AccountAuthorityCommittedHankosRequest): Promise<void>;
}

/**
 * Runtime-owned capabilities visible during one Entity transition.
 *
 * This is deliberately structural: Entity never imports RuntimeReplica and
 * cannot inspect Runtime mempools, WAL handles, transport state, or lifecycle
 * machinery. RuntimeReplica satisfies this contract at the call boundary.
 *
 * The remaining fields are the measured transition surface. Shrink this
 * interface when a dependency becomes an explicit input; never widen it
 * merely to avoid threading a value through the owning composition root.
 */
export interface EntityRuntimeContext {
  /** The exact committed parent State visible to this Entity transition. */
  state: {
    eReplicas: Map<string, EntityReplica>;
    jReplicas: Map<string, JReplica>;
    height: number;
    timestamp: number;
  };
  runtimeSeed?: string | undefined;
  runtimeId?: string | undefined;
  /** Active only during one EntityInput; never State, WAL, or recovery data. */
  accountAuthorityEntityStage?: AccountAuthorityEntityStageCapability | undefined;
  /** Process-local diagnostics accumulator for non-double-counted entityStep timing; never State/WAL. */
  nestedPerfUs?: { value: number } | undefined;
  activeJurisdiction?: string | undefined;
  quietRuntimeLogs?: boolean | undefined;
  runtimeConfig?: {
    entityConsensusStateWarningBytes?: number;
  } | undefined;
  infrastructure?: {
    /** Current process-local Runtime frame phase; diagnostics only. */
    runtimeFramePhase?: string | null;
    /** Entity-wide encryption secrets keyed by canonical entityId. */
    entityEncryptionPrivateKeys?: Map<string, string>;
    /** Proposer-only snapshot of unverified socket liveness; never used implicitly. */
    observeOnlineEntityIds?: (entityIds: readonly string[]) => ReadonlySet<string>;
    /** Exact WAL-committed contexts installed only while replaying one Runtime frame. */
    replayEntityContexts?: Map<string, EntityInfraContext>;
    /** Failed attempts of this Runtime frame. `journaled` is what replay still has to repeat, empty while live. */
    failedEntityProposals?: { journaled: FailedEntityProposal[]; recorded: FailedEntityProposal[] };
    certifiedBoardNodes?: CertifiedBoardNodeStore;
    pendingCertifiedBoardNodes?: CertifiedBoardNodeStore;
  } | undefined;
  error: (
    category: LogCategory,
    message: string,
    data?: Record<string, unknown>,
    entityId?: string,
  ) => void;
  info: (
    category: LogCategory,
    message: string,
    data?: Record<string, unknown>,
    entityId?: string,
  ) => void;
}
