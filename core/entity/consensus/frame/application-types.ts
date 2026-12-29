import type { AccountInput, RuntimeOverlayRecord } from '../../../types/account';
import type { EntityCandidateEffect, EntityOutput, EntityState, HashType } from '../../types';
import type { EntityRuntimeContext } from '../../runtime-context';
import type { AccountConsensusContext } from '../../../account/consensus/context';
import type { JInput } from '../../../jurisdiction/machine/input';
import type { EntityTx } from '../../../types/entity-tx';
import type {
  SwapCancelEvent,
  SwapCancelRequestEvent,
  SwapOfferEvent,
} from '../../tx/handlers/account';
import type { EntityInfraContext } from '../../../types/entity/infra-context';
import type { PreparedHtlcEntry } from '../../../types/entity/htlc-infra-context';
import type { ProposableAccountMap } from '../account/canonical-worklist';
import type { BookIntentProgram } from '../../books/book-intents';
import type { ActivatedBoard } from '../authority/board-activation';
import type { EntityFrameProfile } from './profile';

export type PlainTxErrorPolicy = 'halt' | 'reject';

/** What the transactions of one frame, or of one atomic stage inside it, have emitted so far. */
export type EntityFrameQueues = {
  allOutputs: EntityOutput[];
  allJOutputs: JInput[];
  collectedHashes: Array<{ hash: string; type: HashType; context: string }>;
  collectedHashManifest: Map<string, { type: HashType; context: string }>;
  proposableAccounts: ProposableAccountMap;
  /** Exact forced peer responses produced by Account transitions in this frame. */
  forcedAccountInputs: Map<string, AccountInput>;
  allSwapOffersCreated: SwapOfferEvent[];
  allSwapCancelRequests: SwapCancelRequestEvent[];
  allSwapOffersCancelled: SwapCancelEvent[];
  acknowledgedBookFrames: Map<string, string>;
  candidateEffects: EntityCandidateEffect[];
  storageChanges: RuntimeOverlayRecord[];
};

export type ApplyEntityTxsInOrderContext = EntityFrameQueues & {
  env: EntityRuntimeContext;
  entityContext: EntityInfraContext;
  /** Frame-local O(1) view over the already validated HTLC infra entries. */
  preparedHtlcEntriesByBinding: ReadonlyMap<string, PreparedHtlcEntry>;
  accountConsensusContext: AccountConsensusContext;
  /** Unmodified pre-frame accounts map shared across inline and worker execution paths. */
  entityFrameStartAccounts: EntityState['accounts'];
  /** The state from before this frame. */
  frameStart: Pick<EntityState, 'crossJurisdictionAuthorizations'>;
  /** Savings deposits of this frame that the bank never countersigns, judged on the state from before it. */
  refusedFrames: ReadonlyMap<AccountInput, string>;
  entityTxs: EntityTx[];
  bookIntents: BookIntentProgram;
  profile: EntityFrameProfile;
  /** What allows the ordinary transactions of this list; absent at the top of a frame, where only protocol ones stand. */
  authorizedBy?: 'command' | 'collective' | 'runtimeOutput';
  atomicCommand?: boolean | undefined;
  /** The board which this frame's own BoardActivated chain puts in charge. */
  activatedBoard?: ActivatedBoard;
  /** Origin/phase guard: pre-commit proposal downgrades unexpected plain Errors to tx reject; certified catch-up halts. */
  plainTxErrorPolicy?: PlainTxErrorPolicy;
};
