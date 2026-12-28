import { SigningKey, hexlify } from 'ethers';
import { deriveSignerAddressSync, deriveSignerKeySync } from '../core/account/crypto';
import type { EntityState } from '../core/entity/types';
import { type CertifiedBoardNodeContext, hashCertifiedBoardNode, verifyCertifiedBoardProof } from '../core/jurisdiction/machine/board-registry';
import { createStructuredLogger } from '../core/support/logger';
import { RuntimeAdapterError } from '../core/node/api/runtime-adapter/errors';
import type {
  RuntimeAdapterReserveObserverSnapshot,
  RuntimeAdapterReservePage,
} from '../core/node/api/runtime-adapter/read/reserve-observer';
import { buildRuntimeAdapterOwnerBindingDigest } from '../core/node/api/runtime-adapter/security/owner-binding';
import { RemoteRuntimeAdapter } from '../core/node/api/runtime-adapter/remote';
import type {
  RuntimeAdapterFrameLog,
  RuntimeAdapterFrameReceiptResponse,
  RuntimeAdapterPaymentRoute,
  RuntimeAdapterPaymentRoutesResponse,
  RuntimeAdapterSendResult,
} from '../core/node/api/runtime-adapter/types';
import type { RuntimeInput } from '../core/runtime/types';
import type { EntityTx } from '../core/types/entity-tx';
import type { CertifiedBoardPatriciaNode } from '../core/types/entity-board-registry';
import type { PaymentDeliveryMode } from '../core/types/finance/payment';

type DaemonAuthKeyProvider = string | (() => string);
export type DaemonFrameLog = RuntimeAdapterFrameLog;
export type DaemonFrameReceiptResponse = RuntimeAdapterFrameReceiptResponse;
export type DaemonRoute = RuntimeAdapterPaymentRoute;

export type DaemonQueuePaymentResult = {
  sourceEntityId: string;
  signerId: string;
  targetEntityId: string;
  tokenId: number;
  amount: string;
  maxSenderDebit: string;
  route: string[];
  mode: PaymentDeliveryMode;
  description?: string;
  startedAtMs?: number;
  hashlock?: string;
  commandId: string;
  commandSequence: number;
};

type DaemonQueuePaymentParams = {
  sourceEntityId: string;
  signerId: string;
  targetEntityId: string;
  tokenId: number;
  amount: string;
  maxSenderDebit: string;
  description?: string;
  route: string[];
  mode: PaymentDeliveryMode;
  commandId: string;
  commandSequence?: number;
  onCommandPrepared?: (commandSequence: number) => void | Promise<void>;
};

const daemonLog = createStructuredLogger('custody.daemon');
const COMMIT_WAIT_MS = 45_000;
const COMMIT_POLL_MS = 150;
const ENTITY_ID_PATTERN = /^0x[0-9a-f]{64}$/;
const SIGNER_ID_PATTERN = /^0x[0-9a-f]{40}$/;
const HASHLOCK_PATTERN = /^0x[0-9a-f]{64}$/;

/** The daemon committed the command, yet its payment never started. Nothing proves it will not start later. */
export class PaymentNotStarted extends Error {
  constructor(commandId: string) {
    super(`CUSTODY_PAYMENT_NOT_STARTED:${commandId}`);
    this.name = 'PaymentNotStarted';
  }
}

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));
const normalizeEntityId = (value: unknown, code: string): string => {
  const entityId = String(value || '')
    .trim()
    .toLowerCase();
  if (!ENTITY_ID_PATTERN.test(entityId)) throw new RuntimeAdapterError('E_BAD_QUERY', code);
  return entityId;
};

const normalizePositiveInteger = (value: unknown, code: string): number => {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) throw new RuntimeAdapterError('E_BAD_QUERY', code);
  return parsed;
};

const normalizeSignerId = (value: unknown): string => {
  const signerId = String(value || '')
    .trim()
    .toLowerCase();
  if (!SIGNER_ID_PATTERN.test(signerId)) {
    throw new RuntimeAdapterError('E_BAD_QUERY', 'custody payment signer must be an EOA address');
  }
  return signerId;
};

const normalizePositiveAmount = (value: unknown): string => {
  const amount = String(value || '').trim();
  try {
    if (BigInt(amount) <= 0n) throw new Error('non-positive');
  } catch {
    throw new RuntimeAdapterError('E_BAD_QUERY', 'custody payment amount must be a positive integer string');
  }
  return amount;
};

const normalizePaymentMode = (value: unknown): PaymentDeliveryMode => {
  if (value === 'instant' || value === 'async' || value === 'direct' || value === 'trusted') return value;
  throw new RuntimeAdapterError('E_BAD_QUERY', 'custody payment mode is invalid');
};

const normalizeRoute = (route: string[] | undefined, source: string, target: string): string[] => {
  if (!Array.isArray(route) || route.length < 2) {
    throw new RuntimeAdapterError('E_BAD_QUERY', 'custody payment route must contain source and target');
  }
  const normalized = route.map((entry, index) =>
    normalizeEntityId(entry, `custody payment route[${index}] is invalid`),
  );
  if (normalized[0] !== source || normalized.at(-1) !== target) {
    throw new RuntimeAdapterError('E_BAD_QUERY', 'custody payment route endpoints do not match the request');
  }
  if (new Set(normalized).size !== normalized.length) {
    throw new RuntimeAdapterError('E_BAD_QUERY', 'custody payment route contains a cycle');
  }
  return normalized;
};

const normalizeDescription = (value: unknown): string | undefined => {
  if (value === undefined) return undefined;
  const description = String(value);
  if (!description.trim()) throw new RuntimeAdapterError('E_BAD_QUERY', 'custody payment description cannot be empty');
  return description;
};

const eventData = (log: DaemonFrameLog): Record<string, unknown> =>
  log.data && typeof log.data === 'object' && !Array.isArray(log.data) ? log.data : {};

type AdapterLane = {
  adapter: RemoteRuntimeAdapter | null;
  connectPromise: Promise<RemoteRuntimeAdapter> | null;
  connectedAt: number;
  inFlight: number;
};

const createAdapterLane = (): AdapterLane => ({
  adapter: null,
  connectPromise: null,
  connectedAt: 0,
  inFlight: 0,
});

/**
 * Canonical custody transport. Reads use an isolated read lane while durable
 * payment retries use a dedicated vault-owner lane so routine reads never tear
 * down an in-flight payment submission or reset its command frontier.
 */
export class DaemonRpcClient {
  private static readonly PROACTIVE_REFRESH_MS = 4 * 60_000;
  private readonly readLane: AdapterLane = createAdapterLane();
  private readonly ownerLane: AdapterLane = createAdapterLane();
  readonly ownerRuntimeId: string | null;
  private readonly ownerSigningKey: SigningKey | null;

  constructor(
    private readonly url: string,
    private readonly authKey: DaemonAuthKeyProvider = '',
    ownerRuntimeSeed = '',
  ) {
    const seed = String(ownerRuntimeSeed || '').trim();
    this.ownerRuntimeId = seed ? deriveSignerAddressSync(seed, '1').toLowerCase() : null;
    this.ownerSigningKey = seed ? new SigningKey(hexlify(deriveSignerKeySync(seed, '1'))) : null;
  }

  isConnected(): boolean {
    return this.readLane.adapter?.status === 'connected' || this.ownerLane.adapter?.status === 'connected';
  }

  async close(): Promise<void> {
    this.resetLane(this.readLane);
    this.resetLane(this.ownerLane);
  }

  private currentAuthKey(): string {
    const key = typeof this.authKey === 'function' ? this.authKey() : this.authKey;
    const normalized = String(key || '').trim();
    if (!normalized) throw new RuntimeAdapterError('E_UNAUTHORIZED', 'custody daemon auth key is required');
    return normalized;
  }

  private resetLane(lane: AdapterLane): void {
    lane.adapter?.disconnect();
    lane.adapter = null;
    lane.connectPromise = null;
    lane.connectedAt = 0;
  }

  private laneFor(requireOwner: boolean): AdapterLane {
    return requireOwner ? this.ownerLane : this.readLane;
  }

  private async connect(requireOwner: boolean): Promise<RemoteRuntimeAdapter> {
    const lane = this.laneFor(requireOwner);
    const dynamicAuth = typeof this.authKey === 'function';
    if (lane.adapter) {
      const staleToken =
        dynamicAuth &&
        lane.inFlight === 0 &&
        lane.connectedAt > 0 &&
        Date.now() - lane.connectedAt >= DaemonRpcClient.PROACTIVE_REFRESH_MS;
      if (lane.adapter.status === 'connected' && !staleToken) {
        if (!requireOwner || lane.adapter.commandLaneKind === 'owner') return lane.adapter;
      }
      if (lane.inFlight === 0 || lane.adapter.status !== 'connected') {
        this.resetLane(lane);
      } else if (!requireOwner || lane.adapter.commandLaneKind === 'owner') {
        return lane.adapter;
      }
    }
    if (lane.connectPromise) {
      const connected = await lane.connectPromise;
      if (connected.status === 'connected' && (!requireOwner || connected.commandLaneKind === 'owner')) {
        return connected;
      }
      if (lane.inFlight === 0 || connected.status !== 'connected') {
        this.resetLane(lane);
      }
    }
    if (requireOwner && (!this.ownerRuntimeId || !this.ownerSigningKey)) {
      throw new RuntimeAdapterError(
        'E_UNAUTHORIZED',
        'durable custody payment retry requires the daemon vault-owner binding',
      );
    }

    const adapter = new RemoteRuntimeAdapter();
    const authKey = this.currentAuthKey();
    const pending: Promise<RemoteRuntimeAdapter> = adapter
      .connect({
        mode: 'remote',
        wsUrl: this.url,
        authKey,
        ...(this.ownerRuntimeId ? { runtimeId: this.ownerRuntimeId } : {}),
        ...(this.ownerRuntimeId && this.ownerSigningKey
          ? {
              ownerBindingSigner: ({ runtimeId, challenge, capability }) =>
                this.ownerSigningKey!.sign(
                  buildRuntimeAdapterOwnerBindingDigest(runtimeId, challenge, capability),
                ).serialized.toLowerCase(),
            }
          : {}),
        requestTimeoutMs: 12_000,
      })
      .then(async () => {
        if (requireOwner) await adapter.ensureOwnerCommandLane();
        if (lane.connectPromise !== pending) {
          adapter.disconnect();
          throw new RuntimeAdapterError('E_INTERNAL', 'custody daemon client reset during connect');
        }
        lane.adapter = adapter;
        lane.connectedAt = Date.now();
        return adapter;
      })
      .catch(error => {
        adapter.disconnect();
        if (lane.adapter === adapter) {
          lane.adapter = null;
          lane.connectedAt = 0;
        }
        throw error;
      })
      .finally(() => {
        if (lane.connectPromise === pending) lane.connectPromise = null;
      });
    lane.connectPromise = pending;
    return await pending;
  }

  private async withAdapter<T>(
    requireOwner: boolean,
    operation: (adapter: RemoteRuntimeAdapter) => Promise<T>,
  ): Promise<T> {
    const lane = this.laneFor(requireOwner);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const adapter = await this.connect(requireOwner);
      lane.inFlight += 1;
      try {
        return await operation(adapter);
      } catch (error) {
        if (!(error instanceof RuntimeAdapterError) || error.code !== 'E_UNAUTHORIZED' || attempt > 0) throw error;
        if (lane.adapter === adapter) this.resetLane(lane);
      } finally {
        lane.inFlight -= 1;
      }
    }
    throw new RuntimeAdapterError('E_UNAUTHORIZED', 'custody daemon authentication failed');
  }

  async getFrameReceipts(params: {
    fromHeight: number;
    toHeight?: number;
    limit?: number;
    entityId?: string;
    eventNames?: string[];
  }): Promise<DaemonFrameReceiptResponse> {
    return await this.withAdapter(false, adapter => adapter.read('frame-receipts', params));
  }

  /** Whether this exact payment still waits to start, at the committed Runtime height named in the answer. */
  async queuedPayment(entityId: string, description: string): Promise<{ height: number; queued: boolean }> {
    const answer = await this.withAdapter(false, adapter =>
      adapter.read<{ height: unknown; queued: unknown }>(`entity/${entityId}/queued-payment`, { q: description }),
    );
    if (typeof answer.queued !== 'boolean')
      throw new RuntimeAdapterError('E_INTERNAL', 'queued payment answer invalid');
    return { height: normalizePositiveInteger(answer.height, 'queued payment height invalid'), queued: answer.queued };
  }

  private reconstructReserveObserver(
    snapshot: RuntimeAdapterReserveObserverSnapshot,
    entity: string,
    payer?: string,
  ): {
    env: CertifiedBoardNodeContext;
    observerState: EntityState;
    custodyEntityId: string;
    hubEntityIds: string[];
  } {
    if (
      !snapshot ||
      typeof snapshot !== 'object' ||
      String(snapshot.entityId || '').toLowerCase() !== entity ||
      !Number.isSafeInteger(snapshot.timestamp) ||
      snapshot.timestamp < 0 ||
      !Number.isSafeInteger(snapshot.lastFinalizedJHeight) ||
      snapshot.lastFinalizedJHeight < 0 ||
      !snapshot.config ||
      (snapshot.config.mode !== 'proposer-based' && snapshot.config.mode !== 'gossip-based') ||
      !Array.isArray(snapshot.config.validators) ||
      !snapshot.config.shares ||
      typeof snapshot.config.shares !== 'object' ||
      !Array.isArray(snapshot.hubEntityIds)
    ) {
      throw new RuntimeAdapterError('E_INTERNAL', 'reserve observer snapshot invalid');
    }
    const hubEntityIds = snapshot.hubEntityIds.map(id =>
      normalizeEntityId(id, 'reserve observer hub entityId is invalid'),
    );
    const certifiedBoardState = snapshot.certifiedBoardState ? { ...snapshot.certifiedBoardState } : null;
    const certifiedBoardNodes = new Map<string, CertifiedBoardPatriciaNode>();
    if (payer && certifiedBoardState) {
      const proof = snapshot.certifiedBoardProof;
      if (!proof || proof.stackKey !== certifiedBoardState.stackKey || proof.entityId.toLowerCase() !== payer) {
        throw new RuntimeAdapterError('E_INTERNAL', 'reserve observer certified board proof invalid');
      }
      verifyCertifiedBoardProof(certifiedBoardState.boardRegistryRoot, proof);
      for (const node of proof.nodes) {
        const frozen =
          node.type === 'leaf'
            ? Object.freeze({ ...node, record: Object.freeze({ ...node.record }) })
            : Object.freeze({ ...node });
        certifiedBoardNodes.set(hashCertifiedBoardNode(frozen), frozen);
      }
    }
    const observerState = {
      entityId: entity,
      timestamp: snapshot.timestamp,
      config: {
        mode: snapshot.config.mode,
        validators: [...snapshot.config.validators],
        shares: { ...snapshot.config.shares },
        threshold: BigInt(snapshot.config.threshold),
        ...(snapshot.config.jurisdiction ? { jurisdiction: { ...snapshot.config.jurisdiction } } : {}),
      },
      lastFinalizedJHeight: snapshot.lastFinalizedJHeight,
      ...(snapshot.jHistoryFinality ? { jHistoryFinality: { ...snapshot.jHistoryFinality } } : {}),
      ...(certifiedBoardState ? { certifiedBoardState } : {}),
    } as EntityState;
    const env: CertifiedBoardNodeContext = { infrastructure: { certifiedBoardNodes } };
    return { env, observerState, custodyEntityId: entity, hubEntityIds };
  }

  /** Reads the committed reserve observer anchor, authorized hubs, and optional payer certified-board proof. */
  async getReserveObserver(custodyEntityId: string, payerEntityId?: string, hubIds?: readonly string[]) {
    const entity = normalizeEntityId(custodyEntityId, 'custody entityId is invalid');
    const payer =
      payerEntityId !== undefined ? normalizeEntityId(payerEntityId, 'payer entityId is invalid') : undefined;
    const normalizedHubIds =
      hubIds === undefined
        ? undefined
        : hubIds.length === 0
          ? ''
          : hubIds.map(id => normalizeEntityId(id, 'reserve hub entityId is invalid')).join(',');
    const query =
      payer !== undefined || normalizedHubIds !== undefined
        ? {
            ...(payer !== undefined ? { q: payer } : {}),
            ...(normalizedHubIds !== undefined ? { hubIds: normalizedHubIds } : {}),
          }
        : undefined;
    const snapshot = await this.withAdapter(false, adapter =>
      adapter.read<RuntimeAdapterReserveObserverSnapshot>(`entity/${entity}/reserve-observer`, query),
    );
    const observer = this.reconstructReserveObserver(snapshot, entity, payer);
    if (hubIds !== undefined) {
      const allowed = new Set(hubIds.map(id => normalizeEntityId(id, 'reserve hub entityId is invalid')));
      if (allowed.size === 0) return { ...observer, hubEntityIds: [] };
      if (observer.hubEntityIds.some(id => !allowed.has(id.toLowerCase()))) {
        throw new RuntimeAdapterError('E_INTERNAL', 'reserve observer hub entityId not in allowlist');
      }
    }
    return observer;
  }

  /** Reads one finalized reserve-deposit page anchored to the daemon's current committed J finality. */
  async getReservePage(
    custodyEntityId: string,
    fromHeight: number,
    hubIds?: readonly string[],
    limit = 64,
  ) {
    const entity = normalizeEntityId(custodyEntityId, 'custody entityId is invalid');
    if (!Number.isSafeInteger(fromHeight) || fromHeight < 0) {
      throw new RuntimeAdapterError('E_BAD_QUERY', 'reserve page fromHeight invalid');
    }
    if (!Number.isSafeInteger(limit) || limit <= 0) {
      throw new RuntimeAdapterError('E_BAD_QUERY', 'reserve page limit invalid');
    }
    const normalizedHubIds =
      hubIds === undefined
        ? undefined
        : hubIds.length === 0
          ? ''
          : hubIds.map(id => normalizeEntityId(id, 'reserve hub entityId is invalid')).join(',');
    const page = await this.withAdapter(false, adapter =>
      adapter.read<RuntimeAdapterReservePage>(`entity/${entity}/reserve-page`, {
        fromHeight,
        limit,
        ...(normalizedHubIds !== undefined ? { hubIds: normalizedHubIds } : {}),
      }),
    );
    if (
      !page ||
      typeof page !== 'object' ||
      !Number.isSafeInteger(page.fromHeight) ||
      !Number.isSafeInteger(page.toHeight) ||
      !Array.isArray(page.items)
    ) {
      throw new RuntimeAdapterError('E_INTERNAL', 'reserve page invalid');
    }
    const observer = this.reconstructReserveObserver(page.observer, entity);
    if (
      page.fromHeight !== fromHeight ||
      page.toHeight < 0 ||
      !Number.isSafeInteger(page.anchor?.height) ||
      typeof page.anchor.blockHash !== 'string' ||
      page.anchor.height > observer.observerState.lastFinalizedJHeight ||
      page.toHeight > page.anchor.height ||
      (page.items.length === 0 ? page.toHeight < page.fromHeight - 1 : page.toHeight < page.fromHeight)
    ) {
      throw new RuntimeAdapterError(
        'E_INTERNAL',
        `CUSTODY_RESERVE_PAGE_RANGE_INVALID:${fromHeight - 1}:${String(page.fromHeight)}:${String(page.toHeight)}:${observer.observerState.lastFinalizedJHeight}`,
      );
    }
    if (hubIds !== undefined) {
      const allowed = new Set(hubIds.map(id => normalizeEntityId(id, 'reserve hub entityId is invalid')));
      if (allowed.size === 0) {
        return { observer: { ...observer, hubEntityIds: [] }, anchor: page.anchor, fromHeight: page.fromHeight, toHeight: page.toHeight, items: page.items };
      }
      if (observer.hubEntityIds.some(id => !allowed.has(id.toLowerCase()))) {
        throw new RuntimeAdapterError('E_INTERNAL', 'reserve observer hub entityId not in allowlist');
      }
    }
    return {
      observer,
      anchor: page.anchor,
      fromHeight: page.fromHeight,
      toHeight: page.toHeight,
      items: page.items,
    };
  }

  async findRoutes(params: {
    sourceEntityId: string;
    targetEntityId: string;
    tokenId: number;
    amount: string;
  }): Promise<{ routes: DaemonRoute[] }> {
    const query = {
      sourceEntityId: normalizeEntityId(params.sourceEntityId, 'custody route source entity is invalid'),
      targetEntityId: normalizeEntityId(params.targetEntityId, 'custody route target entity is invalid'),
      tokenId: normalizePositiveInteger(params.tokenId, 'custody route tokenId must be positive'),
      amount: normalizePositiveAmount(params.amount),
    };
    return await this.withAdapter(false, adapter =>
      adapter.read<RuntimeAdapterPaymentRoutesResponse>('payment-routes', query),
    );
  }

  private async waitForInitiatedEvent(
    accepted: RuntimeAdapterSendResult,
    commandId: string,
    expected: {
      sourceEntityId: string;
      targetEntityId: string;
      tokenId: number;
      amount: string;
      route: string[];
      description?: string;
    },
  ): Promise<{ hashlock: string; startedAtMs?: number }> {
    const height = Math.floor(Number(accepted.height || 0));
    // A fresh daemon accepts at height 0 and may start the payment in frame 1.
    let cursor = Math.max(1, accepted.status === 'observed' ? height : height + 1);
    const deadline = Date.now() + COMMIT_WAIT_MS;
    while (Date.now() < deadline) {
      const page = await this.getFrameReceipts({
        fromHeight: cursor,
        limit: 100,
        entityId: expected.sourceEntityId,
        eventNames: ['HtlcInitiated'],
      });
      for (const frame of page.receipts) {
        for (const log of frame.logs) {
          const data = eventData(log);
          if (
            log.message !== 'HtlcInitiated' ||
            String(data['entityId'] ?? data['fromEntity'] ?? '').toLowerCase() !== expected.sourceEntityId ||
            String(data['toEntity'] ?? '').toLowerCase() !== expected.targetEntityId ||
            Number(data['tokenId']) !== expected.tokenId ||
            String(data['amount'] ?? '') !== expected.amount ||
            String(data['description'] ?? '') !== String(expected.description ?? '')
          )
            continue;
          const route = Array.isArray(data['route']) ? data['route'].map(String) : [];
          if (
            route.length !== expected.route.length ||
            route.some((entry, index) => entry.toLowerCase() !== expected.route[index])
          ) {
            throw new RuntimeAdapterError(
              'E_INTERNAL',
              'committed custody payment route does not match durable intent',
            );
          }
          const hashlock = String(data['hashlock'] ?? '').toLowerCase();
          if (!HASHLOCK_PATTERN.test(hashlock)) {
            throw new RuntimeAdapterError('E_INTERNAL', 'committed custody payment event is missing its hashlock');
          }
          const startedAtMs = Number(data['startedAtMs']);
          return {
            hashlock,
            ...(Number.isSafeInteger(startedAtMs) && startedAtMs > 0 ? { startedAtMs } : {}),
          };
        }
      }
      if (page.toHeight >= cursor) cursor = page.toHeight + 1;
      await sleep(COMMIT_POLL_MS);
    }
    if (accepted.status === 'observed') throw new PaymentNotStarted(commandId);
    throw new RuntimeAdapterError(
      'E_COMMAND_PENDING',
      'custody payment is not durably committed yet',
      true,
      COMMIT_POLL_MS,
    );
  }

  async queuePayment(params: DaemonQueuePaymentParams): Promise<DaemonQueuePaymentResult> {
    const sourceEntityId = normalizeEntityId(params.sourceEntityId, 'custody payment source entity is invalid');
    const signerId = normalizeSignerId(params.signerId);
    const targetEntityId = normalizeEntityId(params.targetEntityId, 'custody payment target entity is invalid');
    const tokenId = normalizePositiveInteger(params.tokenId, 'custody payment tokenId must be positive');
    const amount = normalizePositiveAmount(params.amount);
    const maxSenderDebit = normalizePositiveAmount(params.maxSenderDebit);
    if (BigInt(maxSenderDebit) < BigInt(amount)) {
      throw new RuntimeAdapterError('E_BAD_QUERY', 'custody payment maxSenderDebit is below recipient amount');
    }
    const route = normalizeRoute(params.route, sourceEntityId, targetEntityId);
    const description = normalizeDescription(params.description);
    const mode = normalizePaymentMode(params.mode);
    if (mode === 'direct' && route.length !== 2) {
      throw new RuntimeAdapterError('E_BAD_QUERY', 'direct custody payment requires a bilateral route');
    }
    if (mode === 'trusted' && route.length !== 3) {
      throw new RuntimeAdapterError('E_BAD_QUERY', 'trusted custody payment requires source, gateway, and recipient');
    }
    const commandId = String(params.commandId || '').trim();
    if (!/^[A-Za-z0-9._:-]{16,128}$/.test(commandId)) {
      throw new RuntimeAdapterError('E_BAD_QUERY', 'custody payment commandId must be a stable withdrawal intent id');
    }

    const data = { targetEntityId, tokenId, amount: BigInt(amount), route, ...(description ? { description } : {}) };
    const entityTx: EntityTx =
      mode === 'instant' || mode === 'async'
        ? { type: 'htlcPayment', data: { ...data, maxSenderDebit: BigInt(maxSenderDebit), deliveryMode: mode } }
        : {
            type: 'directPayment',
            data: {
              ...data,
              deliveryMode: mode,
              ...(mode === 'trusted' ? { senderAmount: BigInt(maxSenderDebit), trustedGatewayEntityId: route[1]! } : {}),
            },
          };
    const input: RuntimeInput = {
      runtimeTxs: [],
      entityInputs: [{ entityId: sourceEntityId, signerId, entityTxs: [entityTx] }],
    };

    let preparedSequence = params.commandSequence;
    const accepted = await this.withAdapter(true, async adapter => {
      const commandSequence =
        preparedSequence ??
        normalizePositiveInteger(adapter.nextCommandSequence, 'custody owner command frontier is unavailable');
      if (preparedSequence === undefined) {
        preparedSequence = commandSequence;
        await params.onCommandPrepared?.(commandSequence);
      }
      daemonLog.info('payment.send', { commandId, commandSequence, status: 'sending' });
      const result = await adapter.send(input, { commandId, commandSequence });
      return { result, commandSequence };
    });
    daemonLog.info('payment.accepted', {
      commandId,
      commandSequence: accepted.commandSequence,
      status: accepted.result.status ?? 'pending',
    });

    const committed =
      mode === 'instant' || mode === 'async'
        ? await this.waitForInitiatedEvent(accepted.result, commandId, {
            sourceEntityId,
            targetEntityId,
            tokenId,
            amount,
            route,
            ...(description ? { description } : {}),
          })
        : {};
    return {
      sourceEntityId,
      signerId,
      targetEntityId,
      tokenId,
      amount,
      maxSenderDebit,
      route,
      mode,
      ...(description ? { description } : {}),
      ...committed,
      commandId,
      commandSequence: accepted.commandSequence,
    };
  }
}

export const MAX_RESERVE_PAGE_BLOCKS = 64;

const isReservePageTooLargeError = (error: unknown): boolean =>
  /response too large/i.test(error instanceof Error ? error.message : String(error));

/**
 * Adaptive reserve-page reader mirroring JournalGate: halves the block limit on
 * `runtime adapter response too large` down to 1 block, then doubles back up on success.
 */
export function createAdaptiveReservePageFetcher<Page>(
  fetchPage: (fromHeight: number, limit: number) => Promise<Page>,
  options: { maxBlocks?: number; onShrink?: (fromHeight: number, nextLimit: number) => void } = {},
) {
  const maxBlocks = options.maxBlocks ?? MAX_RESERVE_PAGE_BLOCKS;
  let currentLimit = maxBlocks;
  return {
    getCurrentLimit: () => currentLimit,
    async fetch(fromHeight: number): Promise<Page> {
      let limit = Math.max(1, Math.min(maxBlocks, currentLimit));
      while (true) {
        try {
          const page = await fetchPage(fromHeight, limit);
          if (limit < maxBlocks) {
            currentLimit = Math.min(maxBlocks, limit * 2);
          }
          return page;
        } catch (error) {
          if (!isReservePageTooLargeError(error) || limit <= 1) throw error;
          limit = Math.max(1, Math.floor(limit / 2));
          currentLimit = limit;
          options.onShrink?.(fromHeight, limit);
        }
      }
    },
  };
}
