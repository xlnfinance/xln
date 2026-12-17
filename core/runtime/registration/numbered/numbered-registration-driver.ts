import { canonicalEntitySeed } from '../entity-creation';
import { deriveInitialBoardSeed } from '../entity-creation/crypto';
import { requireRuntimeJurisdictionConfigByName } from '../../../jurisdiction/machine/jurisdiction-runtime';
import { registrationEvidenceKey } from '../../../jurisdiction/machine/registration-evidence';
import { enqueueRuntimeInput } from '../../mempool/input-queue';
import { registerEnvChangeCallback, registerRuntimeFrameCommitCallback } from '../../replica/environment.ts';
import { ensureRuntimeInfrastructure } from '../../envelope/replica-envelope';
import type {
  NumberedRegistrationCommand,
  NumberedRegistrationCommandResult,
  NumberedRegistrationRequest,
  PendingNumberedRegistration,
  RuntimeReplica,
  RuntimeTx,
} from '../../types';
import type { JPreparedTransactionAcceptance } from '../../../jurisdiction/adapter/types';
import {
  buildNumberedRegistrationRequest,
  getNumberedRegistrationRecord,
  runNumberedRegistrationIntent,
  type RegistrationSubmission,
} from './numbered-registration-intent';
import {
  getTrustedRegistrationAdapter,
} from './numbered-registration';
export type {
  NumberedRegistrationCommand,
  NumberedRegistrationCommandResult,
} from '../../types';

const WAIT_TIMEOUT_MS = 15 * 60 * 1_000;
const WAIT_POLL_MS = 250;

export const assertNumberedRegistrationDriverActive = (
  env: RuntimeReplica,
  code: string,
): void => {
  if (env.infrastructure?.halted) throw new Error(`${code}_RUNTIME_HALTED`);
};

const driverFor = (env: RuntimeReplica) => {
  const infrastructure = ensureRuntimeInfrastructure(env);
  infrastructure.numberedRegistrationDriver ??= { inFlight: new Map(), resumeRun: null };
  return infrastructure.numberedRegistrationDriver;
};

const waitForCommitOrPoll = (env: RuntimeReplica, waitMs: number): Promise<void> =>
  new Promise(resolve => {
    let complete = false;
    let unsubscribe = (): void => {};
    const finish = (): void => {
      if (complete) return;
      complete = true;
      clearTimeout(timer);
      unsubscribe();
      resolve();
    };
    const timer = setTimeout(finish, waitMs);
    unsubscribe = registerEnvChangeCallback(env, finish);
  });

const waitFor = async (
  env: RuntimeReplica,
  code: string,
  predicate: () => boolean,
  poll?: () => Promise<void>,
): Promise<void> => {
  const deadline = Date.now() + WAIT_TIMEOUT_MS;
  while (!predicate()) {
    assertNumberedRegistrationDriverActive(env, code);
    if (Date.now() >= deadline) throw new Error(`${code}_TIMEOUT`);
    if (poll) await poll();
    assertNumberedRegistrationDriverActive(env, code);
    if (!predicate()) await waitForCommitOrPoll(env, WAIT_POLL_MS);
  }
};

const commitRuntimeTxs = async (
  env: RuntimeReplica,
  intentId: string,
  runtimeTxs: RuntimeTx[],
): Promise<JPreparedTransactionAcceptance> => {
  const resolves = runtimeTxs.some(tx => tx.type === 'resolveNumberedRegistrationIntent');
  const expectedType = resolves
    ? 'resolveNumberedRegistrationIntent'
    : runtimeTxs.some(tx => tx.type === 'replaceNumberedRegistrationIntent')
      ? 'replaceNumberedRegistrationIntent'
      : 'recordNumberedRegistrationIntent';
  let committed = false;
  const commitCode = resolves
    ? 'NUMBERED_REGISTRATION_RESOLUTION_COMMIT'
    : 'NUMBERED_REGISTRATION_INTENT_COMMIT';
  const unsubscribe = registerRuntimeFrameCommitCallback(env, ({ runtimeInput }) => {
    if (runtimeInput.runtimeTxs.some(tx => tx.type === expectedType &&
      (tx.type === 'recordNumberedRegistrationIntent'
        ? tx.data.request.intentId
        : tx.data.intentId) === intentId)) committed = true;
  });
  try {
    enqueueRuntimeInput(env, { runtimeTxs, entityInputs: [] });
    await waitFor(env, commitCode, () => committed);
  } finally {
    unsubscribe();
  }
  const record = getNumberedRegistrationRecord(env, intentId);
  if (resolves ? !record || record.status === 'pending' : !record) {
    throw new Error('NUMBERED_REGISTRATION_COMMIT_CALLBACK_STATE_MISMATCH');
  }
  return 'accepted';
};

const primaryRegistrationJurisdiction = (request: NumberedRegistrationRequest) => {
  const jurisdiction = request.entities[0]?.config.jurisdiction;
  if (!jurisdiction) throw new Error('NUMBERED_REGISTRATION_PRIMARY_JURISDICTION_MISSING');
  return jurisdiction;
};

const waitForCertifiedSubmission = async (
  env: RuntimeReplica,
  request: NumberedRegistrationRequest,
  transactionHash: string,
  submission: Extract<RegistrationSubmission, { kind: 'receipt' }>,
): Promise<void> => waitFor(
  env,
  'NUMBERED_REGISTRATION_EVIDENCE',
  () => submission.registrations.every((registration, index) => {
    const evidence = env.infrastructure?.certifiedRegistrationEvidence?.get(
      registrationEvidenceKey(request.stackKey, registration.entityId),
    );
    const planned = request.entities[index];
    return Boolean(
      evidence && planned &&
      evidence.transactionHash === transactionHash &&
      evidence.boardHash === planned.boardHash &&
      evidence.logIndex === registration.logIndex,
    );
  }),
  async () => {
    const adapter = getTrustedRegistrationAdapter(env, primaryRegistrationJurisdiction(request));
    await adapter.pollNow?.();
  },
);

const executeRequest = async (
  env: RuntimeReplica,
  request: NumberedRegistrationRequest,
): Promise<NumberedRegistrationCommandResult> => {
  const adapter = getTrustedRegistrationAdapter(env, primaryRegistrationJurisdiction(request));
  const results = await runNumberedRegistrationIntent(
    env,
    adapter,
    request,
    runtimeTxs => commitRuntimeTxs(env, request.intentId, runtimeTxs),
    submission => waitForCertifiedSubmission(env, request, submission.receipt.hash.toLowerCase(), submission),
  );
  const completed = getNumberedRegistrationRecord(env, request.intentId);
  if (!completed || completed.status !== 'completed') {
    throw new Error('NUMBERED_REGISTRATION_COMPLETION_NOT_DURABLE');
  }
  return {
    intentId: request.intentId,
    transactionHash: completed.transactionHash,
    committedHeight: env.state.height,
    entities: results.map((result, index) => {
      const planned = request.entities[index];
      if (!planned) throw new Error(`NUMBERED_REGISTRATION_PLANNED_ENTITY_MISSING:${index}`);
      const localSignerId = planned.localSignerId;
      const boardIndex = localSignerId === null
        ? -1
        : planned.config.validators.findIndex(signer => signer.toLowerCase() === localSignerId);
      return {
        ...result,
        localSignerId,
        isProposer: boardIndex === 0,
        imported: localSignerId !== null,
      };
    }),
  };
};

const enqueueRequest = (
  env: RuntimeReplica,
  request: NumberedRegistrationRequest,
): Promise<NumberedRegistrationCommandResult> => {
  const driver = driverFor(env);
  const existing = driver.inFlight.get(request.intentId);
  if (existing) return existing;
  const task = executeRequest(env, request);
  driver.inFlight.set(request.intentId, task);
  void task.finally(() => {
    if (driver.inFlight.get(request.intentId) === task) driver.inFlight.delete(request.intentId);
  }).catch(() => undefined);
  return task;
};

/** Changing the import seed must never buy a second registration on retry.
 * The original request can be resumed only if its exact intent already exists.
 * The regular driver checks the durable request hash before any submission. */
export const resolveNumberedRegistrationRequest = (
  env: RuntimeReplica,
  command: NumberedRegistrationCommand,
): NumberedRegistrationRequest => {
  const jurisdiction = requireRuntimeJurisdictionConfigByName(env, command.jurisdictionRef);
  const input = { jurisdiction, payerSignerId: command.payerSignerId, entities: command.entities };
  const request = buildNumberedRegistrationRequest(env, input);
  const records = env.infrastructure?.numberedRegistrationIntents;
  const [entity] = command.entities;
  if (!records?.size || records.has(request.intentId) || !env.runtimeSeed || !entity?.localSignerId ||
      command.entities.length !== 1 || entity.validators.length !== 1 || !jurisdiction.chainId) return request;
  const root = canonicalEntitySeed(env.runtimeSeed);
  if (entity.entitySeed === root || entity.entitySeed !== deriveInitialBoardSeed(root, {
    chainId: jurisdiction.chainId, registry: request.entityRegistryAddress, name: entity.name,
    members: entity.validators, threshold: Number(entity.threshold),
  })) return request;
  const original = buildNumberedRegistrationRequest(env, {
    ...input, entities: [{ ...entity, entitySeed: root }],
  });
  return records.has(original.intentId) ? original : request;
};

export const registerNumberedEntities = (
  env: RuntimeReplica,
  command: NumberedRegistrationCommand,
): Promise<NumberedRegistrationCommandResult> =>
  enqueueRequest(env, resolveNumberedRegistrationRequest(env, command));

const reportResumeFailure = (env: RuntimeReplica, record: PendingNumberedRegistration, error: unknown): void => {
  const resolved = getNumberedRegistrationRecord(env, record.request.intentId);
  const fields = { intentId: record.request.intentId, transactionHash: record.transactionHash };
  if (resolved?.status === 'quarantined') {
    env.warn('system', 'NUMBERED_REGISTRATION_RESUME_QUARANTINED', { ...fields, reason: resolved.reason });
    return;
  }
  // The intent stays durably pending; the next resume scan retries this exact wire.
  env.error('system', 'NUMBERED_REGISTRATION_RESUME_FAILED', {
    ...fields,
    error: error instanceof Error ? error.message : String(error),
  });
};

// A resumed registration can wait up to 15 minutes each for mining, finality
// and evidence. Each one runs in the background in isolation: startup ingress
// and the other registrations never wait for, or fail with, one stuck wire.
const resumePendingNumberedRegistrations = async (env: RuntimeReplica): Promise<void> => {
  const pending = [...(env.infrastructure?.numberedRegistrationIntents?.values() ?? [])]
    .filter((record): record is PendingNumberedRegistration => record.status === 'pending')
    .sort((left, right) => left.transactionNonce - right.transactionNonce);
  for (const record of pending) {
    void enqueueRequest(env, record.request).catch(error => reportResumeFailure(env, record, error));
  }
};

/** Call after signer prewarm, J-adapter attach, watcher start, and Runtime-loop start. */
export const ensurePendingNumberedRegistrationsResumed = (env: RuntimeReplica): Promise<void> => {
  const driver = driverFor(env);
  if (driver.resumeRun) return driver.resumeRun;
  const run = resumePendingNumberedRegistrations(env);
  const tracked = run.finally(() => {
    if (driver.resumeRun === tracked) driver.resumeRun = null;
  });
  driver.resumeRun = tracked;
  return tracked;
};
