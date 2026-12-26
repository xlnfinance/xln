import { assertWatchtowerSubmissionSupported } from './submission-support';
import { hexlify, keccak256, randomBytes, toUtf8Bytes, Wallet } from 'ethers';
import type { AccountReplica } from '../../types/account';
import {
  buildAccountProofBodyFromJurisdictions,
  requireAccountClauseEvaluatorAddress,
} from '../../account/consensus/helpers';
import { buildDisputeArgumentsForCurrentState } from '../../entity/dispute-arguments';
import { collectKnownProofBodyPaymentRevealSecrets } from '../../entity/dispute-payment-reveals';
import type { EntityState } from '../../entity/types';
import { buildBoardQuorumHanko, buildSingleSignerHanko } from '../../hanko/batch';
import {
  buildTowerAppointmentOwnerMessage,
  computeWatchtowerCounterDisputeAuthorizationHash,
  deriveRuntimeRecoveryActionLookupKey,
  encryptTowerPayloadForWatchSeed,
} from '../storage/recovery/bundle/crypto';
import { deriveRuntimeSignerPrivateKey } from '../storage/recovery/bundle/seed-identity';
import { decodeTowerProofBody } from '../storage/recovery/tower-proof-body';
import type {
  EncryptedRuntimeRecoveryBundleV1,
  TowerAppointmentV1,
  TowerCounterDisputeRemedy,
  TowerLastResortPayloadV1,
  TowerProofBody,
} from '../storage/recovery/bundle/types';
import type { RecoveryTowerConfig } from '../storage/recovery/discovery/types';
import type { JReplica } from '../../types/jurisdiction-runtime';
import { encodeTowerCounterDisputeRemedy } from './action';

/**
 * Appointing a tower to answer a dispute the owner cannot answer themselves.
 *
 * One appointment is published per concrete bilateral account. The tower never
 * gets spend authority: it receives the latest counterparty-signed proof plus a
 * narrow owner authorization bound to the tower address, the exact account pair,
 * the proof nonce and the last-resort window. Every value here is rebuilt from
 * current Account state, so a stale cached ProofBody can never become a second
 * authority.
 */

export type LastResortTowerAppointmentUpload = {
  tower: RecoveryTowerConfig;
  appointment: TowerAppointmentV1;
  lookupKey: string;
  triggerHint: string;
};

/** One account whose appointment could not be built; the others are still published. */
type LastResortAppointmentFailure = {
  entityId: string;
  counterpartyId: string;
  error: string;
};

type LastResortAppointmentBuild = {
  uploads: LastResortTowerAppointmentUpload[];
  failures: LastResortAppointmentFailure[];
};

export type LastResortAppointmentContext = {
  /** Owner Runtime id, lowercase. Signs every appointment envelope with HD account 0. */
  runtimeId: string;
  seed: string;
  jReplicas: ReadonlyMap<string, JReplica>;
  tower: RecoveryTowerConfig;
  towerSignerAddress: string;
  encryptedBundle: EncryptedRuntimeRecoveryBundleV1;
};

/** One watched Entity, already resolved to its jurisdiction facts by the wallet. */
export type LastResortEntityContext = {
  entityId: string;
  signerDerivationIndex: number;
  chainId: number;
  depositoryAddress: string;
  rpcUrl: string;
  entityState: EntityState;
  /**
   * Optional on-chain `watchtowerMinSequence[entity]` floor observed after a prior
   * revocation. When greater than `claim.proofNonce`, the appointment uses this
   * sequence so a revoked owner can appoint a replacement tower for an active
   * dispute without waiting for a new proof nonce.
   */
  watchtowerMinSequence?: number;
  /**
   * Optional on-chain `watchtowerPairMinSequence[entity][counterparty]` floors
   * keyed by lowercase counterparty entity id.
   */
  watchtowerPairMinSequences?: Readonly<Record<string, number>>;
  /** A session refresh may sign only the explicitly selected accounts. An empty set authorizes none. */
  allowedCounterparties?: ReadonlySet<string>;
  /** Optional extra local derivation indices owned by this wallet for M-of-N board signing. */
  additionalSignerDerivationIndices?: readonly number[];
  /** Optional pre-collected M-of-N Hanko authorizing this counter-dispute appointment. */
  ownerAuthorizationHanko?: string;
};

type FrozenProofClaim = {
  counterpartyId: string;
  proofNonce: number;
  proposerIsLeft: boolean;
  proofBodyHash: string;
  proofHanko: string;
  watchSeed: string;
};

const lowerId = (value: unknown): string =>
  String(value || '')
    .trim()
    .toLowerCase();

/**
 * Only an account that already carries a counterparty-signed proof can be
 * defended. Anything else has nothing for the tower to submit.
 */
const readFrozenProofClaim = (rawCounterpartyId: string, account: AccountReplica): FrozenProofClaim | null => {
  const counterpartyId = lowerId(rawCounterpartyId);
  const proofNonce = Math.max(0, Math.floor(Number(account.counterpartyDisputeProofNonce || 0)));
  const proposerIsLeft = account.counterpartyDisputeProofProposerIsLeft;
  const proofBodyHash = lowerId(account.counterpartyDisputeProofBodyHash);
  const proofHanko = String(account.counterpartyDisputeProofHanko || '').trim();
  const watchSeed = lowerId(account.state.watchSeed);
  if (
    !counterpartyId ||
    proofNonce <= 0 ||
    typeof proposerIsLeft !== 'boolean' ||
    !proofBodyHash ||
    !proofHanko ||
    !/^0x[0-9a-f]{64}$/.test(watchSeed)
  ) {
    return null;
  }
  return { counterpartyId, proofNonce, proposerIsLeft, proofBodyHash, proofHanko, watchSeed };
};

/**
 * The remedy is a counter-dispute payload for the watched entity, so only the
 * watched side arguments are stored. The dispute starter's side is bound by
 * DisputeStarted and must be injected by tower action from the on-chain event:
 * a local guess can fail the hash check or reveal the wrong transformer evidence.
 */
const buildWatchedSideArguments = (
  entity: LastResortEntityContext,
  jReplicas: ReadonlyMap<string, JReplica>,
  account: AccountReplica,
  claim: FrozenProofClaim,
  finalProofbody: TowerProofBody,
): { leftArguments: string; rightArguments: string } => {
  const transformers = finalProofbody.transformers;
  if (!Array.isArray(transformers) || transformers.length === 0) {
    return { leftArguments: '0x', rightArguments: '0x' };
  }
  const watchedSide =
    lowerId(account.state.leftEntity) === entity.entityId
      ? 'left'
      : lowerId(account.state.rightEntity) === entity.entityId
        ? 'right'
        : null;
  if (!watchedSide) {
    throw new Error(`WATCHTOWER_ACCOUNT_SIDE_UNKNOWN:${entity.entityId}:${claim.counterpartyId}`);
  }
  const built = buildDisputeArgumentsForCurrentState(
    account,
    { jReplicas },
    claim.proofBodyHash,
  );
  return watchedSide === 'left'
    ? { leftArguments: built.leftArguments, rightArguments: '0x' }
    : { leftArguments: '0x', rightArguments: built.rightArguments };
};

const buildLastResortPayload = async (
  context: LastResortAppointmentContext,
  entity: LastResortEntityContext,
  account: AccountReplica,
  claim: FrozenProofClaim,
  lastResortWindowSeconds: number,
  finalProofbody: TowerProofBody,
  paymentSecrets: string[],
): Promise<TowerLastResortPayloadV1> => {
  const totalResponseSeconds =
    Number(finalProofbody.leftResponseSeconds) + Number(finalProofbody.rightResponseSeconds);
  if (
    !Number.isSafeInteger(lastResortWindowSeconds)
    || lastResortWindowSeconds <= 0
    || (Number.isSafeInteger(totalResponseSeconds) && lastResortWindowSeconds > totalResponseSeconds)
  ) {
    throw new Error(
      `WATCHTOWER_LAST_RESORT_WINDOW_INVALID:${entity.entityId}:${claim.counterpartyId}:${String(lastResortWindowSeconds)}`,
    );
  }
  if (
    entity.watchtowerMinSequence !== undefined
    && (!Number.isSafeInteger(entity.watchtowerMinSequence) || entity.watchtowerMinSequence < 0)
  ) {
    throw new Error(
      `WATCHTOWER_MIN_SEQUENCE_INVALID:${entity.entityId}:${String(entity.watchtowerMinSequence)}`,
    );
  }
  const minSequence = entity.watchtowerMinSequence ?? 0;
  const rawPairMin = entity.watchtowerPairMinSequences?.[claim.counterpartyId.toLowerCase()];
  if (rawPairMin !== undefined && (!Number.isSafeInteger(rawPairMin) || rawPairMin < 0)) {
    throw new Error(
      `WATCHTOWER_MIN_SEQUENCE_INVALID:${entity.entityId}:${claim.counterpartyId}:${String(rawPairMin)}`,
    );
  }
  const pairMinSequence = rawPairMin ?? 0;
  const appointmentSequence = Math.max(claim.proofNonce, minSequence, pairMinSequence);
  const ownerAuthorizationHash = computeWatchtowerCounterDisputeAuthorizationHash(
    entity.chainId,
    entity.depositoryAddress,
    context.towerSignerAddress,
    entity.entityId,
    claim.counterpartyId,
    claim.proofNonce,
    claim.proofBodyHash,
    lastResortWindowSeconds,
    appointmentSequence,
  );
  const { leftArguments, rightArguments } = buildWatchedSideArguments(
    entity,
    context.jReplicas,
    account,
    claim,
    finalProofbody,
  );
  const resolveOwnerAuthorizationHanko = (): string => {
    if (entity.ownerAuthorizationHanko && entity.ownerAuthorizationHanko.trim().startsWith('0x')) {
      return entity.ownerAuthorizationHanko.trim();
    }
    const config = entity.entityState.config;
    const validators = config?.validators ?? [];
    const threshold = config?.threshold ?? 1n;
    const isMultiSignerBoard = validators.length > 1;
    if (!isMultiSignerBoard) {
      const singleValidator = validators[0];
      const normalizedShares = new Map<string, bigint>();
      for (const [key, value] of Object.entries(config?.shares ?? {})) {
        normalizedShares.set(key.trim().toLowerCase(), value);
      }
      const weight = singleValidator
        ? (normalizedShares.get(singleValidator.trim().toLowerCase()) ?? threshold)
        : threshold;
      return buildSingleSignerHanko(
        entity.entityId,
        ownerAuthorizationHash,
        deriveRuntimeSignerPrivateKey(context.seed, entity.signerDerivationIndex),
        {
          weight,
          threshold,
        },
      );
    }
    const indices = [...new Set([entity.signerDerivationIndex, ...(entity.additionalSignerDerivationIndices ?? [])])];
    const privateKeysByAddress = new Map<string, string>();
    for (const index of indices) {
      const pk = deriveRuntimeSignerPrivateKey(context.seed, index);
      privateKeysByAddress.set(new Wallet(pk).address.toLowerCase(), pk);
    }
    return buildBoardQuorumHanko({
      entityId: entity.entityId,
      hash: ownerAuthorizationHash,
      validators,
      shares: config.shares ?? {},
      threshold,
      privateKeysByAddress,
    });
  };
  const remedy: TowerCounterDisputeRemedy = {
    version: 1,
    type: 'counter_dispute_remedy',
    rpcUrl: entity.rpcUrl,
    chainId: entity.chainId,
    depositoryAddress: entity.depositoryAddress,
    watchedEntityId: entity.entityId,
    towerAddress: context.towerSignerAddress,
    lastResortWindowSeconds,
    appointmentSequence,
    ownerAuthorizationHanko: resolveOwnerAuthorizationHanko(),
    paymentSecrets,
    latestProof: {
      counterentity: claim.counterpartyId,
      finalNonce: claim.proofNonce,
      proposerIsLeft: claim.proposerIsLeft,
      finalProofbody,
      leftArguments,
      rightArguments,
      sig: claim.proofHanko,
    },
  };
  // The Runtime owns the remedy wire format. Reusing its tagged codec keeps
  // signed int256/uint256 values as bigint across encrypt/decrypt instead of
  // letting a JSON replacer silently turn financial values into decimal strings
  // that the fail-closed watchtower must reject.
  return {
    triggerHint: `chain:${entity.chainId}:acct:${entity.entityId}:${claim.counterpartyId}`,
    watch: {
      rpcUrl: entity.rpcUrl,
      chainId: entity.chainId,
      depositoryAddress: entity.depositoryAddress,
      watchedEntityId: entity.entityId,
      counterentity: claim.counterpartyId,
    },
    encryptedRemedy: await encryptTowerPayloadForWatchSeed(
      encodeTowerCounterDisputeRemedy(remedy),
      claim.watchSeed,
    ),
    actionKind: 'counter_dispute_only',
    appointmentSequence,
    proofNonce: claim.proofNonce,
    proofBodyHash: claim.proofBodyHash,
    responseMode: 'last_resort',
    lastResortWindowSeconds,
  };
};

const buildAccountLastResortAppointment = async (
  context: LastResortAppointmentContext,
  entity: LastResortEntityContext,
  rawCounterpartyId: string,
  account: AccountReplica,
): Promise<LastResortTowerAppointmentUpload | null> => {
  assertWatchtowerSubmissionSupported(entity.chainId);
  const claim = readFrozenProofClaim(rawCounterpartyId, account);
  if (!claim) return null;

  // A disputing Account is frozen. Rebuild the one proof from that state;
  // never resurrect a historical ProofBody cache as a second authority.
  const currentProof = buildAccountProofBodyFromJurisdictions({ jReplicas: context.jReplicas }, account);
  if (lowerId(currentProof.proofBodyHash) !== claim.proofBodyHash) {
    throw new Error(
      `WATCHTOWER_FROZEN_PROOF_MISMATCH:${entity.entityId}:${claim.counterpartyId}:` +
        `${claim.proofBodyHash}:${currentProof.proofBodyHash}`,
    );
  }
  const finalProofbody = decodeTowerProofBody(currentProof.proofBodyStruct);
  const totalResponseSeconds =
    Number(finalProofbody.leftResponseSeconds) + Number(finalProofbody.rightResponseSeconds);
  if (!Number.isSafeInteger(totalResponseSeconds) || totalResponseSeconds <= 0) {
    // A zero-window account has no delayed phase for a tower to enter. Do not
    // invent a global substitute: the bilateral ProofBody is the complete timing
    // authority and the owner may intentionally choose zero.
    return null;
  }
  if (lowerId(finalProofbody.watchSeed) !== claim.watchSeed) {
    throw new Error(`WATCHTOWER_PROOF_BODY_WATCH_SEED_MISMATCH:${entity.entityId}:${claim.counterpartyId}`);
  }
  // Delegate only the second half. For a one-second dispute the owner's
  // exclusive second exhausts registration, but a post-timeout rescue remains possible.
  const lastResortWindowSeconds = Math.max(1, Math.floor(totalResponseSeconds / 2));
  // A payment that is already past its deadline is the tower's to skip: it reads the chain's own clock.
  const paymentSecrets = collectKnownProofBodyPaymentRevealSecrets(
    currentProof.proofBodyStruct,
    hashlock => entity.entityState.paybook.entries.get(hashlock),
    claim.counterpartyId,
    requireAccountClauseEvaluatorAddress({ jReplicas: context.jReplicas }, account.state),
    0,
  );
  const lastResortPayload = await buildLastResortPayload(
    context,
    entity,
    account,
    claim,
    lastResortWindowSeconds,
    finalProofbody,
    paymentSecrets,
  );
  // Last-resort appointments use a separate blind lookup namespace so towers
  // cannot infer backup availability from the action channel and vice versa.
  // The ciphertext stays opaque to the tower either way.
  const lookupKey = deriveRuntimeRecoveryActionLookupKey(
    context.runtimeId,
    context.seed,
    entity.entityId,
    claim.counterpartyId,
  );
  const signedAt = Date.now();
  // Keep delayed_last_resort unlinkable to blind backups and avoid storing N
  // duplicate copies of the full backup ciphertext across counterparties.
  const iv = hexlify(randomBytes(12));
  const ciphertext = hexlify(randomBytes(16));
  const appointmentBundle: EncryptedRuntimeRecoveryBundleV1 = {
    version: 1,
    runtimeId: context.runtimeId,
    lookupKey,
    height: context.encryptedBundle.height,
    createdAt: signedAt,
    bundleHash: keccak256(
      toUtf8Bytes(`xln:tower:action-envelope:v1|${context.runtimeId}|${lookupKey}|${signedAt}|${iv}|${ciphertext}`),
    ),
    iv,
    ciphertext,
  };
  const signature = await new Wallet(deriveRuntimeSignerPrivateKey(context.seed, 0)).signMessage(
    buildTowerAppointmentOwnerMessage(
      context.runtimeId,
      'delayed_last_resort',
      lookupKey,
      0,
      appointmentBundle,
      signedAt,
      lastResortPayload,
    ),
  );
  return {
    tower: context.tower,
    lookupKey,
    triggerHint: lastResortPayload.triggerHint,
    appointment: {
      type: 'tower_appointment',
      version: 1,
      towerMode: 'delayed_last_resort',
      lookupKey,
      slot: 0,
      bundle: appointmentBundle,
      lastResortPayload,
      ownerProof: { runtimeId: context.runtimeId, signedAt, signature },
    },
  };
};

/**
 * Build every last-resort appointment this owner can publish to one tower.
 *
 * Callers resolve which Entity replicas they own and which jurisdiction each one
 * settles in; this decides what a tower is allowed to submit on their behalf.
 * The highest proof nonce wins per lookup key, so a re-run never downgrades an
 * already published appointment. An account that cannot be built is returned
 * as a failure: one such account used to leave every other account unprotected.
 */
export async function buildDelayedLastResortAppointments(
  context: LastResortAppointmentContext,
  entities: readonly LastResortEntityContext[],
): Promise<LastResortAppointmentBuild> {
  const uploads = new Map<string, LastResortTowerAppointmentUpload>();
  const failures: LastResortAppointmentFailure[] = [];
  for (const entity of entities) {
    for (const [rawCounterpartyId, account] of entity.entityState.accounts.entries()) {
      if (entity.allowedCounterparties && !entity.allowedCounterparties.has(lowerId(rawCounterpartyId))) continue;
      let upload: LastResortTowerAppointmentUpload | null;
      try {
        upload = await buildAccountLastResortAppointment(context, entity, rawCounterpartyId, account);
      } catch (error) {
        failures.push({
          entityId: entity.entityId,
          counterpartyId: lowerId(rawCounterpartyId),
          error: error instanceof Error ? error.message : String(error),
        });
        continue;
      }
      if (!upload) continue;
      const previous = uploads.get(upload.lookupKey);
      const previousNonce = previous?.appointment.lastResortPayload?.proofNonce || 0;
      if (!previous || previousNonce < (upload.appointment.lastResortPayload?.proofNonce || 0)) {
        uploads.set(upload.lookupKey, upload);
      }
    }
  }
  return { uploads: [...uploads.values()], failures };
}

export { readOnchainWatchtowerMinSequence } from './min-sequence';
