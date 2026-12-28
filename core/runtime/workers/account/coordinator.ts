import { projectPortableAccountDoc } from '../../../node/storage/read/projections';
import { compareStableText } from '../../../protocol/serialization';
import { buildCanonicalJReplicaSnapshot } from '../../../node/storage/wal/snapshot';
import {
  createBalancedTsAccountShardAssignment,
  normalizeTsWorkerAccountId,
  TS_ACCOUNT_LOGICAL_SHARDS,
  TsAccountCanonicalRoot,
  tsAccountLogicalShard,
  tsAccountWorkerForShard,
  validateTsAccountShardAssignment,
} from './sharding';
import type {
  TsApplyAccountInputsRequest,
  TsProposeAccountFramesRequest,
  TsAccountWorkerBatchResult,
  TsAccountWorkerCommittedHankoRow,
  TsAccountWorkerInitialization,
  TsAccountWorkerInstallHankosPayload,
  TsAccountWorkerInstallHankosResult,
  TsAccountWorkerInitPayload,
  TsAccountWorkerOptions,
  TsAccountWorkerPhasePayload,
  TsBookWorkerPayload,
  TsBookWorkerResult,
} from './protocol';
import {
  asWorkerError,
  parseWorkerInitResult,
  parseBookWorkerResult,
  requireWorkerFrameId,
  requireWorkerInteger,
  TsAccountWorkerClient,
} from './coordinator-client';
import {
  PAYBOOK_PHYSICAL_SLOT_COUNT,
  paybookPhysicalSlot,
  type BookIntentSlot,
} from '../../../entity/books/book-intents';
import type { EntityState } from '../../../entity/types';
import {
  aggregateWorkerPhaseResults,
  type ExpectedWorkerEffect,
} from './coordinator/result';
import { tsAccountWorkerThreadSlot } from './coordinator/pool';
import { FailureDispositionError, StorageFailureError } from '../../../protocol/errors/failure-taxonomy';

const toWorkerInitFatalError = (error: unknown): Error => {
  const cause = asWorkerError(error);
  return cause instanceof StorageFailureError
    ? cause
    : new FailureDispositionError(
        'halt_runtime',
        cause instanceof FailureDispositionError ? cause.code : 'TS_ACCOUNT_WORKER_INIT_FATAL',
        `TS_ACCOUNT_WORKER_INIT_FATAL:${cause.message}`,
        { cause },
      );
};

type PhaseDispatch = Readonly<{
  workerIndex: number;
  payload: TsAccountWorkerPhasePayload;
}>;

const expectedPhaseEffects = (
  dispatches: readonly PhaseDispatch[],
  count: number,
): readonly ExpectedWorkerEffect[] => {
  const slots: Array<ExpectedWorkerEffect | undefined> = Array.from({ length: count });
  const place = (
    workerIndex: number,
    row: Readonly<{ order: number; accountId: string }>,
    phase: ExpectedWorkerEffect['phase'],
  ): void => {
    if (!Number.isSafeInteger(row.order) || row.order < 0 || row.order >= count) {
      throw new Error(`TS_ACCOUNT_WORKER_EXPECTED_ORDER_RANGE:${workerIndex}:${row.order}:${count}`);
    }
    if (slots[row.order] !== undefined) {
      throw new Error(`TS_ACCOUNT_WORKER_EXPECTED_ORDER_DUPLICATE:${row.order}`);
    }
    slots[row.order] = { workerIndex, phase, accountId: row.accountId };
  };
  for (const { workerIndex, payload } of dispatches) {
    if (payload.phase === 'inbound') {
      for (const row of payload.inputs) place(workerIndex, row, 'inbound');
    } else {
      for (const row of payload.txs) place(workerIndex, row, 'outbound-enqueue');
      for (const row of payload.proposals) place(workerIndex, row, 'outbound-proposal');
    }
  }
  const missingOrder = slots.findIndex(slot => slot === undefined);
  if (missingOrder >= 0) {
    throw new Error(`TS_ACCOUNT_WORKER_EXPECTED_ORDER_MISSING:${missingOrder}:${count}`);
  }
  return slots as ExpectedWorkerEffect[];
};

type CoordinatorAttemptContext = Readonly<{
  entityTimestamp: number;
  finalizedJHeight: number;
  owningEntityIsHub: boolean;
  chainId?: number | undefined;
  localBoardAuthority?: NonNullable<TsApplyAccountInputsRequest['localBoardAuthority']>;
}>;

/**
 * Resident Account coordinator for one owner Entity replica. Its logical
 * workers are residents on the process-wide pool (`coordinator/pool.ts`):
 * Account replicas cross IPC once at initialization and leave workers only as
 * dirty checkpoint documents when explicitly due. Close and fatal poison free
 * only this owner's residents; the pool threads live for the process.
 */
export class TsAccountWorkerCoordinator {
  readonly #clients: TsAccountWorkerClient[];
  readonly #workerCount: number;
  readonly #logicalShardToWorker: readonly number[];
  readonly #rootTree: TsAccountCanonicalRoot;
  readonly #attemptTouchedWorkerIndexes = new Set<number>();
  readonly #candidateWorkerIndexes = new Set<number>();
  #candidateBaseRoot: string | null = null;
  #candidateBaseSnapshot: ReturnType<TsAccountCanonicalRoot['snapshot']> | null = null;
  #candidateFrameId: string | null = null;
  #outboundBaseRootSnapshot: ReturnType<TsAccountCanonicalRoot['snapshot']> | null = null;
  readonly #outboundCapturedWorkerIndexes = new Set<number>();
  readonly #outboundDispatchedWorkerIndexes = new Set<number>();
  #fatal: Error | null = null;
  #inFlight = false;
  #openFrameId: string | null = null;
  #openFrameContext: CoordinatorAttemptContext | null = null;
  #lastAttemptContext: CoordinatorAttemptContext | null = null;
  readonly #initialization: TsAccountWorkerInitialization;

  private constructor(
    clients: TsAccountWorkerClient[],
    logicalShardToWorker: readonly number[],
    rootTree: TsAccountCanonicalRoot,
    initialization: TsAccountWorkerInitialization,
  ) {
    this.#clients = clients;
    this.#workerCount = clients.length;
    this.#logicalShardToWorker = logicalShardToWorker;
    this.#rootTree = rootTree;
    this.#initialization = initialization;
  }

  get initialization(): TsAccountWorkerInitialization {
    return {
      ...this.#initialization,
      requestBytes: this.#clients.reduce((sum, client) => sum + client.initializationTransfer.requestBytes, 0),
      responseBytes: this.#clients.reduce((sum, client) => sum + client.initializationTransfer.responseBytes, 0),
    };
  }

  static async create(options: TsAccountWorkerOptions): Promise<TsAccountWorkerCoordinator> {
    const workerCount = requireWorkerInteger(options.workerCount, 'TS_ACCOUNT_WORKER_COUNT_INVALID');
    if (workerCount < 1 || workerCount > 64) {
      throw new Error(`TS_ACCOUNT_WORKER_COUNT_BOUNDS:${workerCount}:1:64`);
    }
    const logicalShardToWorker = validateTsAccountShardAssignment(
      options.logicalShardToWorker ?? createBalancedTsAccountShardAssignment(workerCount),
      workerCount,
    );
    const ownerEntityId = normalizeTsWorkerAccountId(options.ownerEntityId);
    const ownedShardBuckets = Array.from({ length: workerCount }, () => [] as number[]);
    logicalShardToWorker.forEach((workerIndex, shardId) => {
      const bucket = ownedShardBuckets[workerIndex];
      if (bucket === undefined) throw new Error(`TS_ACCOUNT_WORKER_BUCKET_MISSING:${workerIndex}`);
      bucket.push(shardId);
    });
    const accountBuckets = Array.from({ length: workerCount }, () =>
      [] as Array<readonly [string, Record<string, unknown>]>);
    for (const [accountIdInput, account] of [...options.accounts].sort(([left], [right]) =>
      compareStableText(left, right))) {
      const accountId = normalizeTsWorkerAccountId(accountIdInput);
      const workerIndex = tsAccountWorkerForShard(tsAccountLogicalShard(accountId), logicalShardToWorker);
      const bucket = accountBuckets[workerIndex];
      if (bucket === undefined) throw new Error(`TS_ACCOUNT_WORKER_ACCOUNT_BUCKET_MISSING:${workerIndex}`);
      bucket.push([accountId, projectPortableAccountDoc(account)]);
    }
    const clients = Array.from({ length: workerCount }, (_, workerIndex) =>
      new TsAccountWorkerClient(workerIndex, tsAccountWorkerThreadSlot(ownerEntityId, workerIndex)));
    const common = {
      ownerEntityId,
      workerCount,
      // Worker consensus needs the same replayable jurisdiction projection as
      // Runtime WAL. Live adapter-only fields must never leak across this pure
      // state-machine boundary.
      jReplicas: [...(options.jReplicas ?? new Map())].map(([name, replica]) => [
        name,
        buildCanonicalJReplicaSnapshot(replica),
      ] as const),
      settlementBoardAuthorities: [...(options.settlementBoardAuthorities ?? new Map())],
    } as const;
    try {
      const responses = await Promise.all(
        clients.map((client, workerIndex) => {
          const ownedShardIds = ownedShardBuckets[workerIndex];
          const accounts = accountBuckets[workerIndex];
          if (ownedShardIds === undefined || accounts === undefined) {
            throw new Error(`TS_ACCOUNT_WORKER_INIT_BUCKET_MISSING:${workerIndex}`);
          }
          const payload: TsAccountWorkerInitPayload = {
            ...common,
            workerIndex,
            ownedShardIds,
            accounts,
          };
          return client.initialize(payload);
        }),
      );
      const rootTree = new TsAccountCanonicalRoot();
      const shardIds = new Set<number>();
      const subroots = [] as import('./protocol').TsAccountWorkerSubroot[];
      let accounts = 0;
      for (const [workerIndex, response] of responses.entries()) {
        if (response === undefined) continue;
        const result = parseWorkerInitResult(response.value, workerIndex);
        accounts += result.accountCount;
        for (const subroot of result.subroots) {
          if (tsAccountWorkerForShard(subroot.shardId, logicalShardToWorker) !== workerIndex) {
            throw new Error(`TS_ACCOUNT_WORKER_INIT_SUBROOT_OWNER:${workerIndex}:${subroot.shardId}`);
          }
          if (shardIds.has(subroot.shardId)) {
            throw new Error(`TS_ACCOUNT_WORKER_INIT_SUBROOT_DUPLICATE:${subroot.shardId}`);
          }
          shardIds.add(subroot.shardId);
          subroots.push(subroot);
        }
      }
      if (accounts !== options.accounts.size) {
        throw new Error(`TS_ACCOUNT_WORKER_INIT_ACCOUNT_COUNT:${accounts}:${options.accounts.size}`);
      }
      rootTree.update(subroots);
      const initialization: TsAccountWorkerInitialization = {
        accounts,
        logicalShards: TS_ACCOUNT_LOGICAL_SHARDS,
        workers: workerCount,
        accountsRoot: rootTree.root,
        requestBytes: responses.reduce((sum, response) => sum + (response?.requestBytes ?? 0), 0),
        responseBytes: responses.reduce((sum, response) => sum + (response?.responseBytes ?? 0), 0),
      };
      return new TsAccountWorkerCoordinator(
        clients,
        logicalShardToWorker,
        rootTree,
        initialization,
      );
    } catch (error) {
      const fatal = toWorkerInitFatalError(error);
      for (const client of clients) client.close(fatal);
      throw fatal;
    }
  }

  get accountsRoot(): string {
    return this.#rootTree.root;
  }

  /** Roll back a recoverably rejected Entity fitting attempt to its exact Account parent. */
  async discardAccountFrame(frameIdInput: string): Promise<void> {
    const frameId = requireWorkerFrameId(frameIdInput);
    this.#assertUsable();
    let rollbackWorkers: ReadonlySet<number>;
    let context: CoordinatorAttemptContext;
    if (this.#openFrameId !== null) {
      if (this.#openFrameId !== frameId || this.#openFrameContext === null) {
        throw new Error(`TS_ACCOUNT_WORKER_DISCARD_FRAME_MISMATCH:${frameId}:${this.#openFrameId}`);
      }
      rollbackWorkers = this.#attemptTouchedWorkerIndexes;
      context = this.#openFrameContext;
    } else if (
      this.#candidateFrameId === frameId
      && this.#candidateWorkerIndexes.size > 0
      && this.#lastAttemptContext !== null
    ) {
      rollbackWorkers = this.#candidateWorkerIndexes;
      context = this.#lastAttemptContext;
    } else {
      return;
    }
    if (this.#candidateBaseSnapshot === null || this.#candidateBaseRoot === null) {
      throw new Error(`TS_ACCOUNT_WORKER_DISCARD_BASE_MISSING:${frameId}`);
    }
    const dispatches: PhaseDispatch[] = [...rollbackWorkers]
      .sort((left, right) => left - right)
      .map(workerIndex => ({
        workerIndex,
        payload: {
          phase: 'inbound',
          needShardRoot: false,
          frameId,
          restorePrevious: true,
          entityTimestamp: context.entityTimestamp,
          finalizedJHeight: context.finalizedJHeight,
          owningEntityIsHub: context.owningEntityIsHub,
          ...(context.chainId !== undefined ? { chainId: context.chainId } : {}),
          ...(context.localBoardAuthority
            ? { localBoardAuthority: context.localBoardAuthority }
            : {}),
          inputs: [],
        },
    }));
    await this.#runPhase(dispatches, true, 0, false);
    this.#rootTree.restore(this.#candidateBaseSnapshot);
    if (this.#rootTree.root !== this.#candidateBaseRoot) {
      throw new Error(
        `TS_ACCOUNT_WORKER_DISCARD_ROOT_MISMATCH:${this.#candidateBaseRoot}:${this.#rootTree.root}`,
      );
    }
    this.#attemptTouchedWorkerIndexes.clear();
    this.#candidateWorkerIndexes.clear();
    this.#outboundBaseRootSnapshot = null;
    this.#outboundCapturedWorkerIndexes.clear();
    this.#outboundDispatchedWorkerIndexes.clear();
    this.#candidateBaseRoot = null;
    this.#candidateBaseSnapshot = null;
    this.#candidateFrameId = null;
    this.#lastAttemptContext = null;
    this.#openFrameId = null;
    this.#openFrameContext = null;
  }

  /** Install post-Entity-quorum proof bytes without reopening financial state. */
  async installCommittedAccountHankos(
    input: TsAccountWorkerInstallHankosPayload,
  ): Promise<readonly TsAccountWorkerInstallHankosResult[]> {
    requireWorkerInteger(input.entityHeight, 'TS_ACCOUNT_WORKER_HANKO_HEIGHT_INVALID');
    this.#assertUsable();
    if (this.#openFrameId !== null) {
      throw new Error(`TS_ACCOUNT_WORKER_HANKO_FRAME_OPEN:${this.#openFrameId}`);
    }
    if (input.expectedAccountsRoot !== undefined) {
      const expected = input.expectedAccountsRoot.trim().toLowerCase();
      if (this.#rootTree.root !== expected) {
        throw new Error(`TS_ACCOUNT_WORKER_HANKO_ROOT_MISMATCH:${expected}:${this.#rootTree.root}`);
      }
    }
    this.#candidateFrameId = null;
    this.#lastAttemptContext = null;
    const buckets = Array.from(
      { length: this.#workerCount },
      () => [] as TsAccountWorkerCommittedHankoRow[],
    );
    for (const row of input.rows) {
      const accountId = normalizeTsWorkerAccountId(row.accountId);
      const workerIndex = tsAccountWorkerForShard(
        tsAccountLogicalShard(accountId),
        this.#logicalShardToWorker,
      );
      const bucket = buckets[workerIndex];
      if (!bucket) throw new Error(`TS_ACCOUNT_WORKER_HANKO_BUCKET_MISSING:${workerIndex}`);
      bucket.push({ accountId, hankos: row.hankos });
    }
    this.#inFlight = true;
    try {
      return await Promise.all(buckets.flatMap((rows, workerIndex) => {
        if (rows.length === 0) return [];
        const client = this.#clients[workerIndex];
        if (!client) throw new Error(`TS_ACCOUNT_WORKER_HANKO_CLIENT_MISSING:${workerIndex}`);
        return [client.request('install_hankos', { entityHeight: input.entityHeight, rows }).then(response => {
          const result = response.value as TsAccountWorkerInstallHankosResult;
          if (
            result?.workerIndex !== workerIndex
            || !Number.isSafeInteger(result.accounts)
            || result.accounts !== rows.length
            || !Number.isSafeInteger(result.attached)
            || typeof result.accountsRoot !== 'string'
          ) throw new Error(`TS_ACCOUNT_WORKER_HANKO_RESULT_INVALID:${workerIndex}`);
          return result;
        })];
      }));
    } catch (error) {
      throw this.#poison(error);
    } finally {
      this.#inFlight = false;
    }
  }

  /** Explicit owner shutdown for bounded diagnostics and process teardown. */
  close(): void {
    if (this.#inFlight) throw new Error('TS_ACCOUNT_WORKER_COORDINATOR_CLOSE_IN_FLIGHT');
    if (!this.#fatal) this.#fatal = new Error('TS_ACCOUNT_WORKER_COORDINATOR_CLOSED');
    for (const client of this.#clients) client.close(this.#fatal);
  }

  #assertUsable(): void {
    if (this.#fatal) throw this.#fatal;
    if (this.#inFlight) throw new Error('TS_ACCOUNT_WORKER_COORDINATOR_CONCURRENT_PHASE');
  }

  #poison(error: unknown): Error {
    const cause = asWorkerError(error);
    if (!this.#fatal) {
      const message = `TS_ACCOUNT_WORKER_COORDINATOR_FATAL:${cause.message}`;
      this.#fatal = cause instanceof StorageFailureError
        ? new StorageFailureError(cause.code, message, cause)
        : new FailureDispositionError(
            'halt_runtime',
            cause instanceof FailureDispositionError ? cause.code : 'TS_ACCOUNT_WORKER_COORDINATOR_FATAL',
            message,
            { cause },
          );
      for (const client of this.#clients) client.close(this.#fatal);
    }
    return this.#fatal;
  }

  /** Stateless Stage-2 callback over active transient Paybook slots. */
  async applyBookIntents(
    state: EntityState,
    slots: readonly BookIntentSlot[],
  ): Promise<Readonly<{ activeSlots: number; workers: number }>> {
    this.#assertUsable();
    if (this.#openFrameId === null) throw new Error('TS_BOOK_WORKER_FRAME_NOT_OPEN');
    this.#inFlight = true;
    try {
      const intentsBySlot = Array.from(
        { length: PAYBOOK_PHYSICAL_SLOT_COUNT },
        () => [] as BookIntentSlot['intents'][number][],
      );
      let expectedPosition = 0;
      for (const slot of slots) {
        if (slot.position !== expectedPosition) {
          throw new Error(`TS_BOOK_WORKER_INPUT_POSITION:${slot.position}:${expectedPosition}`);
        }
        expectedPosition += 1;
        for (const intent of slot.intents) {
          const physicalSlot = intent.kind === 'paybookFeesSet'
            ? 0
            : paybookPhysicalSlot(intent.hashlock);
          intentsBySlot[physicalSlot]?.push(intent);
        }
      }
      const activePhysicalSlots = intentsBySlot.flatMap((intents, physicalSlot) =>
        intents.length === 0 ? [] : [physicalSlot]);
      const activeSet = new Set(activePhysicalSlots);
      const buckets = Array.from({ length: this.#workerCount }, () => [] as TsBookWorkerPayload['slots'][number][]);
      activePhysicalSlots.forEach((physicalSlot, activeIndex) => {
        const bucket = buckets[activeIndex % this.#workerCount];
        const intents = intentsBySlot[physicalSlot];
        if (!bucket || !intents) throw new Error(`TS_BOOK_WORKER_BUCKET_MISSING:${physicalSlot}`);
        bucket.push({ physicalSlot, intents });
      });
      const pending = buckets.flatMap((workerSlots, workerIndex) => {
        if (workerSlots.length === 0) return [];
        const client = this.#clients[workerIndex];
        if (!client) throw new Error(`TS_BOOK_WORKER_CLIENT_MISSING:${workerIndex}`);
        return [client.request('books', { slots: workerSlots }).then(response => ({ workerIndex, response }))];
      });
      const responses = await Promise.all(pending);
      const fixedResults: Array<TsBookWorkerResult['slots'][number] | undefined> =
        Array.from({ length: PAYBOOK_PHYSICAL_SLOT_COUNT });
      for (const { workerIndex, response } of responses) {
        const result = parseBookWorkerResult(response.value, workerIndex);
        for (const slot of result.slots) {
          if (!activeSet.has(slot.physicalSlot) || fixedResults[slot.physicalSlot] !== undefined) {
            throw new Error(`TS_BOOK_WORKER_RESULT_SLOT:${slot.physicalSlot}`);
          }
          fixedResults[slot.physicalSlot] = slot;
        }
      }
      const missing = activePhysicalSlots.find(physicalSlot => fixedResults[physicalSlot] === undefined);
      if (missing !== undefined) throw new Error(`TS_BOOK_WORKER_RESULT_MISSING:${missing}`);
      for (const physicalSlot of activePhysicalSlots) {
        const result = fixedResults[physicalSlot];
        if (!result) throw new Error(`TS_BOOK_WORKER_RESULT_MISSING:${physicalSlot}`);
        for (const hashlock of result.deletes) state.paybook.entries.delete(hashlock);
        for (const [hashlock, entry] of result.puts) state.paybook.entries.set(hashlock, entry);
        if (result.feesEarned !== undefined) state.paybook.feesEarned = result.feesEarned;
      }
      return { activeSlots: activePhysicalSlots.length, workers: responses.length };
    } catch (error) {
      throw this.#poison(error);
    } finally {
      this.#inFlight = false;
    }
  }

  async #runPhase(
    dispatches: readonly PhaseDispatch[],
    includePostAccounts: boolean,
    expectedEffects: number,
    needShardRoot: boolean,
  ): Promise<TsAccountWorkerBatchResult> {
    this.#assertUsable();
    this.#inFlight = true;
    try {
      const expected = expectedPhaseEffects(dispatches, expectedEffects);
      const dispatchStartedAt = performance.now();
      const pending = dispatches.map(async ({ workerIndex, payload }) => {
        const client = this.#clients[workerIndex];
        if (!client) throw new Error(`TS_ACCOUNT_WORKER_DISPATCH_SLOT:${workerIndex}`);
        return { workerIndex, response: await client.request('phase', payload) };
      });
      const dispatchedAt = performance.now();
      const responses = await Promise.all(pending);
      const joinedAt = performance.now();
      return aggregateWorkerPhaseResults({
        responses,
        logicalShardToWorker: this.#logicalShardToWorker,
        includePostAccounts,
        expectedEffects: expected,
        needShardRoot,
        rootTree: this.#rootTree,
        dispatchMs: dispatchedAt - dispatchStartedAt,
        joinMs: joinedAt - dispatchedAt,
      });
    } catch (error) {
      throw this.#poison(error);
    } finally {
      this.#inFlight = false;
    }
  }

  #buildInboundDispatches(
    frameId: string,
    input: TsApplyAccountInputsRequest,
    restorePrevious: boolean,
  ): { dispatches: PhaseDispatch[]; dispatchWorkerIndexes: Set<number> } {
    const buckets = Array.from({ length: this.#workerCount }, () =>
      [] as Array<{
        order: number;
        accountId: string;
        input: typeof input.inputs[number]['input'];
        initialAccount?: Record<string, unknown>;
        counterpartyBoardAuthority?: NonNullable<typeof input.inputs[number]['counterpartyBoardAuthority']>;
        refusalReason?: string;
      }>);
    input.inputs.forEach((item, order) => {
      const accountId = normalizeTsWorkerAccountId(item.accountId);
      const workerIndex = tsAccountWorkerForShard(
        tsAccountLogicalShard(accountId),
        this.#logicalShardToWorker,
      );
      const bucket = buckets[workerIndex];
      if (bucket === undefined) throw new Error(`TS_ACCOUNT_WORKER_INBOUND_BUCKET_MISSING:${workerIndex}`);
      bucket.push({
        order,
        accountId,
        input: item.input,
        ...(item.counterpartyBoardAuthority ? { counterpartyBoardAuthority: item.counterpartyBoardAuthority } : {}),
        ...(item.refusalReason === undefined ? {} : { refusalReason: item.refusalReason }),
        ...(item.initialAccount === undefined ? {} : { initialAccount: item.initialAccount }),
      });
    });
    const dispatchWorkerIndexes = new Set(buckets.flatMap((inputs, workerIndex) =>
      inputs.length === 0 ? [] : [workerIndex]));
    if (restorePrevious) {
      for (const workerIndex of this.#candidateWorkerIndexes) dispatchWorkerIndexes.add(workerIndex);
    }
    const dispatches: PhaseDispatch[] = [...dispatchWorkerIndexes].sort((left, right) => left - right)
      .map(workerIndex => {
        const inputs = buckets[workerIndex];
        if (inputs === undefined) throw new Error(`TS_ACCOUNT_WORKER_INBOUND_BUCKET_MISSING:${workerIndex}`);
        return {
          workerIndex,
          payload: {
            phase: 'inbound',
            needShardRoot: false,
            frameId,
            restorePrevious: restorePrevious && this.#candidateWorkerIndexes.has(workerIndex),
            entityTimestamp: input.entityTimestamp,
            finalizedJHeight: input.finalizedJHeight,
            owningEntityIsHub: input.owningEntityIsHub,
            ...(input.chainId !== undefined ? { chainId: input.chainId } : {}),
            ...(input.localBoardAuthority ? { localBoardAuthority: input.localBoardAuthority } : {}),
            ...(input.extraCertifiedBoards?.length ? { extraCertifiedBoards: input.extraCertifiedBoards } : {}),
            ...(input.creditorPolicySnapshot ? { creditorPolicySnapshot: input.creditorPolicySnapshot } : {}),
            inputs,
          },
        };
      });
    return { dispatches, dispatchWorkerIndexes };
  }

  /** Inbound Account stage for exactly one Entity frame. */
  async applyAccountInputs(input: TsApplyAccountInputsRequest): Promise<TsAccountWorkerBatchResult> {
    const frameId = requireWorkerFrameId(input.frameId);
    const expectedAccountsRoot = input.expectedAccountsRoot.trim().toLowerCase();
    if (!/^0x[0-9a-f]{64}$/.test(expectedAccountsRoot)) {
      throw new Error(`TS_ACCOUNT_WORKER_EXPECTED_ROOT_INVALID:${input.expectedAccountsRoot}`);
    }
    requireWorkerInteger(input.entityTimestamp, 'TS_ACCOUNT_WORKER_INBOUND_TIMESTAMP_INVALID');
    requireWorkerInteger(input.finalizedJHeight, 'TS_ACCOUNT_WORKER_INBOUND_JHEIGHT_INVALID');
    this.#assertUsable();
    if (this.#openFrameId !== null) {
      throw new Error(`TS_ACCOUNT_WORKER_FRAME_ALREADY_OPEN:${this.#openFrameId}`);
    }
    let restorePrevious = false;
    if (
      expectedAccountsRoot === this.#candidateBaseRoot
      && this.#candidateBaseSnapshot !== null
      && (this.#candidateFrameId !== null || expectedAccountsRoot !== this.#rootTree.root)
    ) {
      restorePrevious = true;
      this.#rootTree.restore(this.#candidateBaseSnapshot);
      this.#candidateFrameId = null;
      this.#lastAttemptContext = null;
    } else if (expectedAccountsRoot === this.#rootTree.root) {
      this.#candidateBaseRoot = expectedAccountsRoot;
      this.#candidateBaseSnapshot = this.#rootTree.snapshot();
      this.#candidateWorkerIndexes.clear();
      this.#candidateFrameId = null;
      this.#lastAttemptContext = null;
    } else {
      throw new Error(`TS_ACCOUNT_WORKER_EXPECTED_ROOT_MISMATCH:${expectedAccountsRoot}:${this.#rootTree.root}`);
    }
    this.#attemptTouchedWorkerIndexes.clear();
    this.#outboundBaseRootSnapshot = null;
    this.#outboundCapturedWorkerIndexes.clear();
    this.#outboundDispatchedWorkerIndexes.clear();
    const { dispatches, dispatchWorkerIndexes } = this.#buildInboundDispatches(frameId, input, restorePrevious);
    const result = await this.#runPhase(dispatches, true, input.inputs.length, false);
    for (const workerIndex of dispatchWorkerIndexes) this.#attemptTouchedWorkerIndexes.add(workerIndex);
    this.#openFrameId = frameId;
    this.#openFrameContext = {
      entityTimestamp: input.entityTimestamp,
      finalizedJHeight: input.finalizedJHeight,
      owningEntityIsHub: input.owningEntityIsHub,
      ...(input.chainId !== undefined ? { chainId: input.chainId } : {}),
      ...(input.localBoardAuthority ? { localBoardAuthority: input.localBoardAuthority } : {}),
    };
    return result;
  }

  #outboundWorkerIndex(accountId: string): number {
    return tsAccountWorkerForShard(
      tsAccountLogicalShard(accountId),
      this.#logicalShardToWorker,
    );
  }

  #outboundBuckets(input: TsProposeAccountFramesRequest, prefix: 'OUTBOUND' | 'CONTINUATION') {
    const envelopeUpdateBuckets = Array.from({ length: this.#workerCount }, () =>
      [] as Array<typeof input.envelopeUpdates[number]>);
    for (const item of input.envelopeUpdates) {
      const accountId = normalizeTsWorkerAccountId(item.accountId);
      const workerIndex = this.#outboundWorkerIndex(accountId);
      const bucket = envelopeUpdateBuckets[workerIndex];
      if (!bucket) throw new Error(`TS_ACCOUNT_WORKER_ENVELOPE_BUCKET_MISSING:${workerIndex}`);
      bucket.push({
        accountId,
        update: item.update,
        ...(item.causalOrder === undefined ? {} : { causalOrder: item.causalOrder }),
        ...(item.initialAccount === undefined ? {} : { initialAccount: item.initialAccount }),
      });
    }
    const txBuckets = Array.from({ length: this.#workerCount }, () =>
      [] as Array<{
        order: number;
        accountId: string;
        txs: typeof input.txs[number]['txs'];
        causalOrder?: number;
        initialAccount?: Record<string, unknown>;
        counterpartyBoardAuthority?: NonNullable<typeof input.txs[number]['counterpartyBoardAuthority']>;
      }>);
    input.txs.forEach((item, order) => {
      const accountId = normalizeTsWorkerAccountId(item.accountId);
      const workerIndex = this.#outboundWorkerIndex(accountId);
      const bucket = txBuckets[workerIndex];
      if (!bucket) throw new Error(`TS_ACCOUNT_WORKER_${prefix}_TX_BUCKET_MISSING:${workerIndex}`);
      bucket.push({
        order,
        accountId,
        txs: item.txs,
        ...(item.causalOrder === undefined ? {} : { causalOrder: item.causalOrder }),
        ...(item.initialAccount === undefined ? {} : { initialAccount: item.initialAccount }),
        ...(item.counterpartyBoardAuthority ? { counterpartyBoardAuthority: item.counterpartyBoardAuthority } : {}),
      });
    });
    const proposals = input.proposals.map((item, index) => ({
      order: input.txs.length + index,
      accountId: normalizeTsWorkerAccountId(item.accountId),
      ...(item.selectedMempoolPositions === undefined ? {} : { selectedMempoolPositions: item.selectedMempoolPositions }),
      ...(item.counterpartyBoardAuthority ? { counterpartyBoardAuthority: item.counterpartyBoardAuthority } : {}),
    }));
    if (new Set(proposals.map(proposal => proposal.accountId)).size !== proposals.length) {
      throw new Error(`TS_ACCOUNT_WORKER_${prefix}_PROPOSAL_DUPLICATE`);
    }
    const proposalBuckets = Array.from({ length: this.#workerCount }, () => [] as typeof proposals);
    for (const proposal of proposals) {
      const workerIndex = this.#outboundWorkerIndex(proposal.accountId);
      const bucket = proposalBuckets[workerIndex];
      if (!bucket) throw new Error(`TS_ACCOUNT_WORKER_${prefix}_PROPOSAL_BUCKET_MISSING:${workerIndex}`);
      bucket.push(proposal);
    }
    return { envelopeUpdateBuckets, txBuckets, proposalBuckets };
  }

  #buildOutboundDispatches(
    frameId: string,
    input: TsProposeAccountFramesRequest,
    workerIndexes: readonly number[],
    buckets: {
      envelopeUpdateBuckets: ReadonlyArray<Array<TsProposeAccountFramesRequest['envelopeUpdates'][number]>>;
      txBuckets: ReadonlyArray<Array<{
        order: number;
        accountId: string;
        txs: TsProposeAccountFramesRequest['txs'][number]['txs'];
        causalOrder?: number;
        initialAccount?: Record<string, unknown>;
        counterpartyBoardAuthority?: NonNullable<TsProposeAccountFramesRequest['txs'][number]['counterpartyBoardAuthority']>;
      }>>;
      proposalBuckets: ReadonlyArray<Array<{
        order: number;
        accountId: string;
        selectedMempoolPositions?: readonly number[];
        counterpartyBoardAuthority?: NonNullable<TsProposeAccountFramesRequest['proposals'][number]['counterpartyBoardAuthority']>;
      }>>;
    },
    captureOutboundBase = false,
  ): PhaseDispatch[] {
    const { envelopeUpdateBuckets, txBuckets, proposalBuckets } = buckets;
    return workerIndexes.map(workerIndex => {
      const envelopeUpdates = envelopeUpdateBuckets[workerIndex];
      const txs = txBuckets[workerIndex];
      const proposalsForWorker = proposalBuckets[workerIndex];
      if (!envelopeUpdates || !txs || !proposalsForWorker) {
        throw new Error(`TS_ACCOUNT_WORKER_DISPATCH_BUCKET_MISSING:${workerIndex}`);
      }
      return {
        workerIndex,
        payload: {
          phase: 'outbound',
          needShardRoot: true,
          prepareAttempt: !this.#attemptTouchedWorkerIndexes.has(workerIndex),
          ...(captureOutboundBase && !this.#outboundCapturedWorkerIndexes.has(workerIndex)
            ? { captureOutboundBase: true }
            : {}),
          frameId,
          timestamp: input.timestamp,
          jHeight: input.jHeight,
          ...(input.localBoardAuthority ? { localBoardAuthority: input.localBoardAuthority } : {}),
          ...(input.extraCertifiedBoards?.length ? { extraCertifiedBoards: input.extraCertifiedBoards } : {}),
          ...(input.creditorPolicySnapshot ? { creditorPolicySnapshot: input.creditorPolicySnapshot } : {}),
          envelopeUpdates,
          txs,
          proposals: proposalsForWorker,
        },
      };
    });
  }

  /** Outbound Account proposal stage after Entity-owned work has completed. */
  async prepareAccountFrames(input: TsProposeAccountFramesRequest): Promise<TsAccountWorkerBatchResult> {
    const frameId = requireWorkerFrameId(input.frameId);
    requireWorkerInteger(input.timestamp, 'TS_ACCOUNT_WORKER_OUTBOUND_TIMESTAMP_INVALID');
    requireWorkerInteger(input.jHeight, 'TS_ACCOUNT_WORKER_OUTBOUND_JHEIGHT_INVALID');
    this.#assertUsable();
    if (this.#openFrameId !== frameId) {
      throw new Error(`TS_ACCOUNT_WORKER_FRAME_NOT_OPEN:${frameId}:${this.#openFrameId ?? 'none'}`);
    }
    const buckets = this.#outboundBuckets(input, 'OUTBOUND');
    const { envelopeUpdateBuckets, txBuckets, proposalBuckets } = buckets;
    const activeWorkerIndexes = this.#clients
      .map((_client, workerIndex) => workerIndex)
      .filter(workerIndex =>
        (envelopeUpdateBuckets[workerIndex]?.length ?? 0) > 0
        || (txBuckets[workerIndex]?.length ?? 0) > 0
        || (proposalBuckets[workerIndex]?.length ?? 0) > 0,
      );
    const selectedWorkerIndexes = [...new Set([...this.#attemptTouchedWorkerIndexes, ...activeWorkerIndexes])]
      .sort((left, right) => left - right);
    if (this.#outboundBaseRootSnapshot === null) {
      this.#outboundBaseRootSnapshot = this.#rootTree.snapshot();
    }
    const dispatches = this.#buildOutboundDispatches(
      frameId,
      input,
      selectedWorkerIndexes,
      buckets,
      true,
    );
    const result = await this.#runPhase(
      dispatches,
      true,
      input.txs.length + input.proposals.length,
      true,
    );
    for (const workerIndex of selectedWorkerIndexes) {
      this.#attemptTouchedWorkerIndexes.add(workerIndex);
      this.#outboundCapturedWorkerIndexes.add(workerIndex);
      this.#outboundDispatchedWorkerIndexes.add(workerIndex);
    }
    return result;
  }

  /** Roll back speculative Wave 1 outbound execution to the captured post-Stage-2 snapshot. */
  async rollbackOutboundToPostStage2(frameIdInput: string): Promise<void> {
    const frameId = requireWorkerFrameId(frameIdInput);
    this.#assertUsable();
    if (this.#openFrameId !== frameId || this.#openFrameContext === null) {
      throw new Error(`TS_ACCOUNT_WORKER_OUTBOUND_ROLLBACK_FRAME_MISMATCH:${frameId}:${this.#openFrameId ?? 'none'}`);
    }
    if (this.#outboundBaseRootSnapshot === null) {
      throw new Error(`TS_ACCOUNT_WORKER_OUTBOUND_ROLLBACK_BASE_MISSING:${frameId}`);
    }
    const context = this.#openFrameContext;
    const dispatches: PhaseDispatch[] = [...this.#outboundDispatchedWorkerIndexes]
      .sort((left, right) => left - right)
      .map(workerIndex => ({
        workerIndex,
        payload: {
          phase: 'outbound',
          needShardRoot: false,
          prepareAttempt: false,
          restoreOutboundBase: true,
          frameId,
          timestamp: context.entityTimestamp,
          jHeight: context.finalizedJHeight,
          ...(context.localBoardAuthority ? { localBoardAuthority: context.localBoardAuthority } : {}),
          envelopeUpdates: [],
          txs: [],
          proposals: [],
        },
      }));
    if (dispatches.length > 0) {
      await this.#runPhase(dispatches, false, 0, false);
    }
    this.#rootTree.restore(this.#outboundBaseRootSnapshot);
    this.#outboundDispatchedWorkerIndexes.clear();
  }

  /** Canonical outbound with no generated continuation rows. */
  async proposeAccountFrames(input: TsProposeAccountFramesRequest): Promise<TsAccountWorkerBatchResult> {
    const result = await this.prepareAccountFrames(input);
    await this.finishAccountFrames({ ...input, envelopeUpdates: [], txs: [], proposals: [] });
    return result;
  }

  /** One Rust-compatible continuation for genuine failed HTLC proposal followups. */
  async finishAccountFrames(input: TsProposeAccountFramesRequest): Promise<TsAccountWorkerBatchResult | undefined> {
    const frameId = requireWorkerFrameId(input.frameId);
    requireWorkerInteger(input.timestamp, 'TS_ACCOUNT_WORKER_CONTINUATION_TIMESTAMP_INVALID');
    requireWorkerInteger(input.jHeight, 'TS_ACCOUNT_WORKER_CONTINUATION_JHEIGHT_INVALID');
    this.#assertUsable();
    if (this.#openFrameId !== frameId) {
      throw new Error(`TS_ACCOUNT_WORKER_CONTINUATION_FRAME_NOT_OPEN:${frameId}:${this.#openFrameId ?? 'none'}`);
    }
    if (input.envelopeUpdates.length !== 0) {
      throw new Error('TS_ACCOUNT_WORKER_CONTINUATION_ENVELOPE_UPDATE_FORBIDDEN');
    }
    const buckets = this.#outboundBuckets(input, 'CONTINUATION');
    const { txBuckets, proposalBuckets } = buckets;
    const workerIndexes = this.#clients
      .map((_client, workerIndex) => workerIndex)
      .filter(workerIndex => (txBuckets[workerIndex]?.length ?? 0) > 0
        || (proposalBuckets[workerIndex]?.length ?? 0) > 0);
    const dispatches = this.#buildOutboundDispatches(
      frameId,
      input,
      workerIndexes,
      buckets,
    );
    const result = dispatches.length === 0
      ? undefined
      : await this.#runPhase(dispatches, true, input.txs.length + input.proposals.length, true);
    for (const workerIndex of workerIndexes) this.#attemptTouchedWorkerIndexes.add(workerIndex);
    this.#candidateWorkerIndexes.clear();
    for (const workerIndex of this.#attemptTouchedWorkerIndexes) {
      this.#candidateWorkerIndexes.add(workerIndex);
    }
    this.#attemptTouchedWorkerIndexes.clear();
    this.#outboundBaseRootSnapshot = null;
    this.#outboundCapturedWorkerIndexes.clear();
    this.#outboundDispatchedWorkerIndexes.clear();
    this.#candidateFrameId = this.#candidateWorkerIndexes.size > 0 ? frameId : null;
    this.#lastAttemptContext = this.#candidateWorkerIndexes.size > 0 ? this.#openFrameContext : null;
    this.#openFrameId = null;
    this.#openFrameContext = null;
    return result;
  }

}
