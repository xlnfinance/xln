import type {
  EntityCandidateEffect,
  EntityInput,
  EntityOutput,
  EntityReplica,
  EntityState,
} from '../../types';
import type { EntityRuntimeContext } from '../../runtime-context';
import type { JInput } from '../../../jurisdiction/machine/input';
import type { RuntimeOverlayRecord } from '../../../types/account';
import type { EntityInfraContext } from '../../../types/entity/infra-context';
import type { FullStateCodec } from '../authority/full-state';

/**
 * Entity-facing view of one Runtime-routed input.
 *
 * Runtime owns transport and durability. Entity sees only provenance required
 * to order or atomically pair already-admitted inputs; it cannot inspect the
 * parent Runtime queue or transport implementation.
 */
export interface EntityConsensusInput extends EntityInput {
  sourceRuntimeFrame?: {
    height: number;
    timestamp: number;
  };
  atomicCrossJurisdictionPair?: {
    phase: 'proposal' | 'ack';
    pairKey: string;
  };
}

export type EntityInputOutcome =
  | { kind: 'committed' }
  | { kind: 'noop'; reason: string }
  | { kind: 'deferred'; reason: string }
  | { kind: 'rejected'; code: string };

export type ApplyEntityInputResult = {
  outcome: EntityInputOutcome;
  newState: EntityState;
  outputs: EntityOutput[];
  jOutputs: JInput[];
  workingReplica: EntityReplica;
  candidateEffects: EntityCandidateEffect[];
  storageChanges: RuntimeOverlayRecord[];
  canonicalAppliedInput?: EntityInput;
  /** Exact Entity frame context produced or accepted by this input. */
  entityContext?: EntityInfraContext;
  /** The full state came from another device: no frame was applied here. */
  fullStateInstalled?: true;
};

export type ApplyEntityInputContext = {
  env: EntityRuntimeContext;
  entityInput: EntityInput;
  workingReplica: EntityReplica;
  entityOutbox: EntityOutput[];
  jOutbox: JInput[];
  candidateEffects: EntityCandidateEffect[];
  storageChanges: RuntimeOverlayRecord[];
  frameHash: string;
  /** False while Runtime stages one touched-only Entity candidate. */
  promoteCandidateState: boolean;
  canonicalAppliedInput?: EntityInput;
  entityContext?: EntityInfraContext;
  fullStateCodec?: FullStateCodec;
  fullStateInstalled?: true;
  /** Pool Hanko recovery for the proposal candidates, started at proposal start. */
  hankoPriming?: Promise<number> | null;
};

export const commitEntityConsensusInput = (
  context: ApplyEntityInputContext,
): ApplyEntityInputResult => ({
  outcome: { kind: 'committed' },
  newState: context.workingReplica.state,
  outputs: context.entityOutbox,
  jOutputs: context.jOutbox,
  workingReplica: context.workingReplica,
  candidateEffects: context.candidateEffects,
  storageChanges: context.storageChanges,
  ...(context.canonicalAppliedInput
    ? { canonicalAppliedInput: context.canonicalAppliedInput }
    : {}),
  ...(context.entityContext ? { entityContext: context.entityContext } : {}),
  ...(context.fullStateInstalled ? { fullStateInstalled: context.fullStateInstalled } : {}),
});

/** Nothing leaves this replica and nothing is stored. */
export const effectFreeResult = (workingReplica: EntityReplica, outcome: EntityInputOutcome): ApplyEntityInputResult => ({
  outcome,
  newState: workingReplica.state,
  outputs: [],
  jOutputs: [],
  workingReplica,
  candidateEffects: [],
  storageChanges: [],
});

export const noopEntityConsensusInput = (
  { workingReplica }: ApplyEntityInputContext,
  reason: string,
): ApplyEntityInputResult => effectFreeResult(workingReplica, { kind: 'noop', reason });

export const deferEntityConsensusInput = (
  { workingReplica }: ApplyEntityInputContext,
  reason: string,
): ApplyEntityInputResult => effectFreeResult(workingReplica, { kind: 'deferred', reason });

export const rejectEntityConsensusInput = (
  { workingReplica }: ApplyEntityInputContext,
  code = 'ENTITY_CONSENSUS_REJECTED',
): ApplyEntityInputResult => effectFreeResult(workingReplica, { kind: 'rejected', code });
