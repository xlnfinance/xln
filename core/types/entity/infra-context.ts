import type { Profile } from '../../entity/profile';
import type { HtlcPreparedInfraContext } from './htlc-infra-context';

/**
 * Deterministic, public infrastructure facts committed for one EntityReplica.
 * Private Entity key material must never enter this frame-owned context.
 */
export type EntityInfraContext = Readonly<{
  version: 1;
  proposerReplicaId: string;
  entityId: string;
  proposerSignerId: string;
  parentFrameHash: string;
  height: number;
  gossipProfiles: Profile[];
  /** Unverified proposer liveness assertions for exactly the referenced peers. */
  peerAssertions: ReadonlyArray<Readonly<{
    entityId: string;
    online: boolean;
  }>>;
  htlc: HtlcPreparedInfraContext;
}>;

/**
 * One failed proposal attempt whose transactions read live infrastructure: routes, profiles, liveness.
 * The WAL keeps the context of the committed frame only, and this attempt saw another one or none, so
 * replay cannot derive the failure again. It repeats this outcome instead. Every other failure depends
 * on State alone, and replay derives it.
 */
export type FailedEntityProposal = Readonly<{
  entityId: string;
  signerId: string;
  /** Entity height that the attempt was building. */
  height: number;
  /** Transactions in the attempt, and the position of the rejected one. */
  txCount: number;
  rejectedIndex: number;
}>;
