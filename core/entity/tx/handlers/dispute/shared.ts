import { decodeInt512, encodeInt512 } from '../../../../protocol/crypto/abi-money';
import { halt } from '../../processing/failures';

import type { AccountReplica } from '../../../../types/account';
import type { EntityState } from '../../../types';
import type { EntityRuntimeContext } from '../../../runtime-context';
import type { ProofBodyStruct } from '../../../../../jurisdictions/typechain-types/Depository.sol/Depository';
import { isUsableContractAddress } from '../../../../jurisdiction/machine/contract-address';
import { createEmptyBatch, initJBatch, type JBatch, type OptionalDisputeArgumentWarning } from '../../../../jurisdiction/machine/batch';
import { hashHtlcSecret } from '../../../../protocol/htlc/utils';
import type { DepositoryHankoDomain } from '../../../../protocol/dispute/proof-builder';
import { toUnixMs, toUnixS, unixSToUnixMsClamped, type UnixMs } from '../../../../protocol/units';
import { applyEntityAccountEnvelopeUpdate } from '../../../account-envelope-update';
import { addMessage } from '../../../frame-events';
import { scheduleDisputeDeadline } from '../../../scheduler/hook-state';
import { createStructuredLogger, shortId } from '../../../../support/logger';

export const disputeLog = createStructuredLogger('entity.dispute');

export const warnDisputeUnlessQuiet = (
  env: EntityRuntimeContext,
  message: string,
  fields: Record<string, unknown>,
): void => {
  if (env.quietRuntimeLogs === true) return;
  disputeLog.warn(message, fields);
};

/**
 * What no operator command drops: the queued steps of open disputes. The Account already counts them as done and
 * nobody drafts them a second time, so a dropped one leaves the Account frozen or loses the answer, the secret or the
 * claim. A secret goes with its committed payment: what this frame does to payments counts from the next frame on. A
 * claim is queued only for an open dispute, whose finality removes it.
 */
export const openDisputeWork = (state: EntityState, batch: JBatch): JBatch => {
  const isOpen = ({ counterentity }: { counterentity: string }): boolean =>
    Boolean(state.accounts.get(String(counterentity).toLowerCase())?.activeDispute);
  return {
    ...createEmptyBatch(),
    disputeStarts: batch.disputeStarts.filter(isOpen),
    counterDisputes: batch.counterDisputes.filter(isOpen),
    disputeFinalizations: batch.disputeFinalizations.filter(isOpen),
    revealSecrets: batch.revealSecrets.filter(({ secret }) => state.paybook.entries.has(hashHtlcSecret(secret))),
    hashLadderRegistrations: batch.hashLadderRegistrations,
  };
};

export const reportOptionalArgumentWarnings = (
  env: EntityRuntimeContext,
  counterpartyEntityId: string,
  warnings: readonly OptionalDisputeArgumentWarning[],
): void => {
  for (const warning of warnings) {
    warnDisputeUnlessQuiet(env, 'arguments.sanitized', {
      counterparty: shortId(counterpartyEntityId),
      ...warning,
    });
  }
};

const isProofBodyStruct = (value: unknown): value is ProofBodyStruct => {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Record<string, unknown>;
  return (
    Array.isArray(candidate['offdeltas']) &&
    Array.isArray(candidate['tokenIds']) &&
    Array.isArray(candidate['transformers'])
  );
};

const toBigIntStrict = (value: unknown, label: string): bigint => {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number' && Number.isInteger(value)) return BigInt(value);
  if (typeof value === 'string' && /^-?\d+$/.test(value)) return BigInt(value);
  throw halt('DISPUTE_FINALIZE_PROOFBODY_VALUE_INVALID', label);
};

const requireBytesLike = (value: unknown, label: string): string => {
  if (typeof value !== 'string' || !value.startsWith('0x')) {
    throw halt('DISPUTE_FINALIZE_PROOFBODY_BYTES_INVALID', label);
  }
  return value;
};

const requireAddressLike = (value: unknown, label: string): string => {
  if (!isUsableContractAddress(value)) {
    throw halt('DISPUTE_FINALIZE_PROOFBODY_ADDRESS_INVALID', label);
  }
  return value;
};

const requireResponseSeconds = (value: unknown, label: string): bigint => {
  const seconds = toBigIntStrict(value, label);
  if (seconds < 0n || seconds > 0xffff_ffffn) {
    throw halt('DISPUTE_FINALIZE_PROOFBODY_RESPONSE_SECONDS_INVALID', label);
  }
  return seconds;
};

export const canonicalizeProofBodyStruct = (
  proofBody: unknown,
  entityId: string,
  counterpartyEntityId: string,
  source: string,
): ProofBodyStruct => {
  if (!isProofBodyStruct(proofBody)) {
    throw halt('DISPUTE_FINALIZE_PROOFBODY_INVALID', ` entity=${entityId} counterparty=${counterpartyEntityId} source=${source}`);
  }
  const leftResponseSeconds = requireResponseSeconds(proofBody.leftResponseSeconds, `${source}.leftResponseSeconds`);
  const rightResponseSeconds = requireResponseSeconds(proofBody.rightResponseSeconds, `${source}.rightResponseSeconds`);
  if (leftResponseSeconds + rightResponseSeconds > 365n * 24n * 60n * 60n) {
    throw halt('DISPUTE_FINALIZE_PROOFBODY_RESPONSE_TOTAL_INVALID', source);
  }
  return {
    watchSeed: requireBytesLike(proofBody.watchSeed, `${source}.watchSeed`),
    // ABI accepts bigint, but the canonical in-memory/WAL type is u32/number.
    // Keeping bigint here makes a persisted graph decode to different bytes.
    leftResponseSeconds: Number(leftResponseSeconds),
    rightResponseSeconds: Number(rightResponseSeconds),
    offdeltas: proofBody.offdeltas.map(entry => encodeInt512(decodeInt512(entry))),
    tokenIds: proofBody.tokenIds.map((entry, index) => toBigIntStrict(entry, `${source}.tokenIds[${index}]`)),
    transformers: proofBody.transformers.map(({ transformerAddress, encodedBatch, allowances }, index) => {
      const label = `${source}.transformers[${index}]`;
      return {
        transformerAddress: requireAddressLike(transformerAddress, `${label}.transformerAddress`),
        encodedBatch: requireBytesLike(encodedBatch, `${label}.encodedBatch`),
        allowances: allowances.map(({ deltaIndex, rightAllowance, leftAllowance }, allowanceIndex) => {
          const field = `${label}.allowances[${allowanceIndex}]`;
          return {
            deltaIndex: toBigIntStrict(deltaIndex, `${field}.deltaIndex`),
            rightAllowance: toBigIntStrict(rightAllowance, `${field}.rightAllowance`),
            leftAllowance: toBigIntStrict(leftAllowance, `${field}.leftAllowance`),
          };
        }),
      };
    }),
  };
};

export const resolveDepositoryHankoDomain = (entityState: EntityState): DepositoryHankoDomain | null => {
  const jurisdiction = entityState.config.jurisdiction;
  const address = jurisdiction?.depositoryAddress || '';
  if (!isUsableContractAddress(address)) return null;
  const chainId = Number(jurisdiction?.chainId);
  if (!Number.isSafeInteger(chainId) || chainId <= 0) {
    throw halt('DISPUTE_HANKO_CHAIN_ID_INVALID', String(jurisdiction?.chainId));
  }
  return { chainId, depositoryAddress: address };
};

/** The operations against this peer that wait in the draft and in the batch on its way. */
export const queuedForPeer = <F extends 'disputeStarts' | 'counterDisputes' | 'disputeFinalizations'>(
  { jBatchState }: EntityState,
  counterpartyEntityId: string,
  field: F,
): { draft: JBatch[F][number][]; sent: JBatch[F][number][] } => {
  const target = counterpartyEntityId.toLowerCase();
  const ofPeer = (batch: JBatch | undefined): JBatch[F][number][] =>
    (batch?.[field] ?? []).filter(({ counterentity }) => counterentity.toLowerCase() === target);
  return { draft: ofPeer(jBatchState?.batch), sent: ofPeer(jBatchState?.sentBatch?.batch) };
};

/** The step enters the draft; a batch in flight keeps it there. */
export const openDraftFor = (state: EntityState, step: 'disputeStart' | 'disputeFinalize'): void => {
  const { sentBatch } = state.jBatchState ??= initJBatch();
  if (!sentBatch) return;
  addMessage(state, `ℹ️ ${step} queued to current batch while sentBatch nonce=${sentBatch.entityNonce} is still pending`);
};

/** The latch says whether a finalization of this dispute waits in a batch. */
export const latchDisputeFinalize = (
  env: EntityRuntimeContext,
  counterpartyId: string,
  account: AccountReplica,
  activeDispute: NonNullable<AccountReplica['activeDispute']>,
  finalizeQueued: boolean,
): void => {
  applyEntityAccountEnvelopeUpdate(env, counterpartyId, account, {
    type: 'replaceDisputeLifecycle',
    status: account.status,
    activeDispute: { ...activeDispute, finalizeQueued },
  });
};

/** The operation waits: tell the person why and look at this dispute again at that time. */
export const deferDispute = (state: EntityState, counterpartyId: string, triggerAt: UnixMs, message: string): undefined => {
  if (state.crontabState) scheduleDisputeDeadline(state.crontabState, counterpartyId, triggerAt);
  addMessage(state, message);
};

/** Every second before T, then ever more rarely, up to 30 seconds apart. */
export const disputeRetryAt = (state: EntityState, timeoutSec: number): UnixMs => {
  const nowMs = toUnixMs(Number(state.timestamp ?? 0));
  const lateMs = timeoutSec > 0 ? nowMs - unixSToUnixMsClamped(toUnixS(timeoutSec)) : 0;
  return toUnixMs(nowMs + (lateMs > 0 ? Math.min(30_000, Math.floor(lateMs / 2) + 1_000) : 1_000));
};

export const collectDisputeEvidenceReadinessIssues = (state: EntityState, account: AccountReplica): string[] => {
  const issues: string[] = [];
  const now = state.timestamp;
  const readyAfter = Number(account.disputePrepare?.readyAfter ?? 0);
  if (readyAfter > now) issues.push(`cooldown:${readyAfter - now}ms`);
  // The Hub with the book keeps a route while a Pull or a dispute needs it, so its answer always comes.
  const pendingOrderbookRemovals = account.disputePrepare?.pendingOrderbookRemovalIds?.length ?? 0;
  if (pendingOrderbookRemovals > 0) {
    issues.push(`orderbookRemovals:${pendingOrderbookRemovals}`);
  }
  return issues;
};
