/**
 * Relay Router — pure message routing. No RuntimeReplica, no decryption.
 *
 * Receives parsed relay messages, looks up targets in the store,
 * and delegates to callbacks for local delivery and sending.
 */

import { serializeWsMessage, type RuntimeWsMessage } from '../p2p/ws-protocol';
import {
  type RelayDebugEvent,
  type RelaySocketLike,
  type RelayStore,
  pushDebugEvent,
  gossipProfilePrecheckRefusal,
  storeVerifiedGossipProfile,
  getProfileBatchPage,
  getAllGossipJurisdictions,
  storeVerifiedJurisdictionAnnouncement,
  registerClient,
  unregisterClient,
} from './store';
import { createReadBudgets, GOSSIP_READS_PER_SOCKET, gossipReadFloor, gossipReadPrice, type ReadBudget } from './reads/read-budget';
import { parseProfile, type Profile } from '../../../entity/profile';
import { verifyProfileSignature, type ProfileVerifyResult } from '../../../entity/profile/profile-signing';
import { verifyHelloAuth, verifyRuntimeWsFrameAuth } from '../p2p/auth/hello-auth';
import { isRuntimeId, normalizeRuntimeId } from '../p2p/auth/runtime-id';
import type { HelloChallengeBinding } from '../p2p/auth/hello-challenge';
import { createStructuredLogger } from '../../../support/logger';
import { safeStringify } from '../../../protocol/serialization';
import { requireBoundaryRecord, requireExactBoundaryKeys } from '../../../protocol/boundary-validation';
import {
  MAX_JURISDICTION_GOSSIP_BATCH_RECORDS,
  type JurisdictionGossipAnnouncement,
} from '../../../protocol/gossip-announcement';
import { DEFAULT_GOSSIP_BATCH_LIMIT, decodeGossipProfileBatchRequest } from '../p2p/gossip/profile-batch';
import { countOp } from '../../../support/performance/op-counters';
import { deliveryAccepted, deliveryFailure } from '../../../protocol/payments/delivery-result';
import { classifyWebSocketSendResult, type WebSocketSendResult } from '../websocket-send-result';
import { probeSession, settleSessionProbe, type ProbedSession } from '../session-probe';
import { ProfileAuthorityHttpError, ProfileAuthorityUnavailableError } from './profile-authority-error';

/** What the relay remembers about one socket for as long as the socket lives. */
type RelaySocketSession = ProbedSession & {
  /** Bound by a verified hello. */
  runtimeId?: string;
  auth?: HelloChallengeBinding & { encryptionPubKey: string; lastAuthTimestamp: number };
  gossipBudget?: { windowStartedAt: number; profileCount: number };
  gossipReads?: ReadBudget;
  duplicateClosing?: true;
  /** One durable incident per socket: a peer must not fill the journal with bad frames. */
  parseIncidentPersisted?: true;
  marketIncidentPersisted?: true;
  peerIncidentPersisted?: true;
};
const SOCKET_SESSION = Symbol('xln.relay.socketSession');
export const relaySocketSession = (
  ws: RelaySocketLike & { [SOCKET_SESSION]?: RelaySocketSession },
): RelaySocketSession => (ws[SOCKET_SESSION] ??= {});
const GOSSIP_BUDGET_WINDOW_MS = 60_000;
const GOSSIP_PROFILES_PER_WINDOW = 10_000;
// Peer-to-peer frames the relay never forwards: receivers treat relay-session
// frames as relay-authored, so forwarding them let any client forge a gossip
// response or recovery error to another Runtime and kill its relay session.
const PEER_ONLY_MESSAGE_TYPES = new Set([
  'gossip_response',
  'recovery_bundle_request',
  'recovery_bundle_response',
  'peer_ready',
]);
const MAX_MISSED_RELAY_TARGETS = 10_000;
const MAX_MISSED_SENDERS_PER_TARGET = 256;
const MAX_MISSED_TARGETS_PER_SENDER = 256;

// Relay reconnect republishes readiness for the sender's routes. Keep live
// waiters, and reclaim abandoned entries without a disconnect-time table scan.
const pruneDisconnected = (store: RelayStore, senders: Set<string>): void => {
  for (const id of senders) if (!store.clients.has(id)) senders.delete(id);
};

const recordMissedRelayTarget = (context: RelayRouteContext): void => {
  const { config: { store }, ws, toKey: targetKey, fromKey: senderKey } = context;
  if (!targetKey || !senderKey || targetKey === senderKey) return;
  const sender = store.clients.get(senderKey);
  if (sender?.ws !== ws) return;
  const byTarget = store.missedRelayTargets;
  let senders = byTarget.get(targetKey);
  if (senders?.has(senderKey)) {
    (sender.waitingFor ??= new Set()).add(targetKey);
    return;
  }
  if ((sender.waitingFor?.size ?? 0) >= MAX_MISSED_TARGETS_PER_SENDER && !sender.waitingFor?.has(targetKey)) {
    return;
  }
  if (!senders) {
    // Rotate one bounded bucket per new target under pressure. The next
    // registration will inspect a different bucket even if all senders stayed.
    // A full table drops the oldest one: a stranger must not hold every place.
    if (byTarget.size >= MAX_MISSED_RELAY_TARGETS * 0.8) {
      const oldest = byTarget.entries().next().value;
      if (oldest) {
        const [target, waiting] = oldest;
        const full = byTarget.size >= MAX_MISSED_RELAY_TARGETS;
        pruneDisconnected(store, waiting);
        byTarget.delete(target);
        if (full) {
          for (const id of waiting) store.clients.get(id)?.waitingFor?.delete(target);
        } else if (waiting.size) byTarget.set(target, waiting);
      }
    }
    senders = new Set();
    byTarget.set(targetKey, senders);
  }
  if (senders.size >= MAX_MISSED_SENDERS_PER_TARGET) {
    pruneDisconnected(store, senders);
    if (senders.size >= MAX_MISSED_SENDERS_PER_TARGET) return;
  }
  senders.add(senderKey);
  (sender.waitingFor ??= new Set()).add(targetKey);
};

const notifyMissedRelayWaiters = (
  store: RelayStore,
  targetKey: string,
  send: (ws: RelaySocketLike, message: Uint8Array) => WebSocketSendResult,
): void => {
  const waiters = store.missedRelayTargets.get(targetKey);
  if (!waiters) return;
  store.missedRelayTargets.delete(targetKey);
  for (const senderKey of waiters) {
    if (senderKey === targetKey) continue;
    const waiter = store.clients.get(senderKey);
    waiter?.waitingFor?.delete(targetKey);
    if (!waiter || waiter.ws.readyState !== 1) continue;
    if (relaySocketSession(waiter.ws).runtimeId !== senderKey) continue;
    const sent = send(waiter.ws, serializeWsMessage({ type: 'peer_ready', from: targetKey, to: senderKey }));
    if (classifyWebSocketSendResult(sent) === 'dropped') waiter.ws.close?.(1013, 'relay-busy');
  }
};
const relayRouterLog = createStructuredLogger('relay.router');

type RelayMeterCategory = 'gossip' | 'recovery' | 'debug' | 'control' | 'error';

const relayMeterCategory = (type: string): RelayMeterCategory => {
  if (type.startsWith('gossip_')) return 'gossip';
  if (type.startsWith('recovery_bundle_')) return 'recovery';
  if (type === 'debug_event') return 'debug';
  if (type === 'error') return 'error';
  return 'control';
};

const countRelaySocket = (direction: 'in' | 'out', type: string, bytes: number): void => {
  countOp(`socket.relayRouter.${direction}`, bytes);
  countOp(`socket.relayRouter.${direction}.${relayMeterCategory(type)}`, bytes);
};

/** A relay socket is authenticated once its verified hello bound a Runtime id to it. */
export const isRelaySocketAuthenticated = (ws: RelaySocketLike): boolean =>
  relaySocketSession(ws).runtimeId !== undefined;

export const forgetRelaySocketRuntimeId = (store: RelayStore, ws: RelaySocketLike): string | null => {
  const session = relaySocketSession(ws);
  const { runtimeId } = session;
  settleSessionProbe(session);
  delete session.runtimeId;
  delete session.auth;
  delete session.gossipBudget;
  delete session.gossipReads;
  return runtimeId && unregisterClient(store, runtimeId, ws) ? runtimeId : null;
};

const closeDuplicateRuntimeSocket = (ws: RelaySocketLike): void => {
  relaySocketSession(ws).duplicateClosing = true;
  try {
    ws.close?.(4009, 'duplicate-runtime');
  } catch (error) {
    relayRouterLog.warn('duplicate_socket.close_failed', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
};

const closeInvalidRelaySession = (
  store: RelayStore,
  ws: RelaySocketLike,
  reason = 'relay-session-auth-invalid',
): void => {
  forgetRelaySocketRuntimeId(store, ws);
  try {
    ws.close?.(4003, reason);
  } catch (error) {
    relayRouterLog.warn('invalid_session_socket.close_failed', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
};

const consumeGossipBudget = (ws: RelaySocketLike, profileCount: number, now = Date.now()): boolean => {
  const session = relaySocketSession(ws);
  const previous = session.gossipBudget;
  const budget =
    !previous || now - previous.windowStartedAt >= GOSSIP_BUDGET_WINDOW_MS
      ? { windowStartedAt: now, profileCount: 0 }
      : previous;
  if (budget.profileCount + profileCount > GOSSIP_PROFILES_PER_WINDOW) return false;
  budget.profileCount += profileCount;
  session.gossipBudget = budget;
  return true;
};

/** Reads never touch the announce budget: overdrawing that one ends the session. */
const gossipReadBudgets = (ws: RelaySocketLike): ReadBudget[] => {
  const own = relaySocketSession(ws).gossipReads ??= createReadBudgets(GOSSIP_READS_PER_SOCKET)('socket');
  const shared = ws.data?.relaySlot?.addressReads;
  return shared ? [own, shared] : [own];
};

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

/**
 * The relay forwards sealed user-to-user envelopes between authenticated
 * Runtime sessions. The recipient verifies the source signature and target
 * binding; the relay cannot decrypt or commit financial work. Peer control
 * and error frames are never forwarded as relay-authored responses.
 */
export type RelayRouterConfig = {
  store: RelayStore;
  /** Thin wrapper over the binary production WebSocket codec. */
  send: (ws: RelaySocketLike, data: Uint8Array) => WebSocketSendResult;
  /** Hook to mirror gossip into env. */
  onGossipStore?: (profile: Profile) => void;
  helloSkewMs?: number;
  consumeHelloChallenge?: (ws: object, claim: unknown) => HelloChallengeBinding | null;
  verifyProfile?: (profile: Profile) => Promise<ProfileVerifyResult> | ProfileVerifyResult;
};

const DEFAULT_HELLO_SKEW_MS = 5 * 60 * 1000;

const createRelayRouteContext = (
  config: RelayRouterConfig,
  ws: RelaySocketLike,
  msg: RuntimeWsMessage,
  rawBytes: Uint8Array,
) => {
  const { type } = msg;
  const fromKey = normalizeRuntimeId(msg.from);
  const toKey = normalizeRuntimeId(msg.to);
  return {
    config,
    ws,
    msg,
    rawBytes,
    type,
    to: msg.to,
    from: msg.from,
    payload: msg.payload,
    id: msg.id,
    fromKey,
    toKey,
    traceId:
      typeof msg.id === 'string' && msg.id.length > 0
        ? msg.id
        : `relay-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`,
    rememberedRuntimeId: relaySocketSession(ws).runtimeId,
    fromEncryptionPubKey: typeof msg.fromEncryptionPubKey === 'string' ? msg.fromEncryptionPubKey : null,
  };
};

type RelayRouteContext = ReturnType<typeof createRelayRouteContext>;

type RelayRejection = Pick<RelayDebugEvent, 'runtimeId' | 'to'> & {
  event?: 'hello';
  status?: 'unsupported';
  reason: string;
  /** Text sent to the client; the reason itself by default. */
  error?: string;
  details?: Record<string, unknown>;
  /** Extra fields of the error frame. */
  wire?: Pick<RuntimeWsMessage, 'inReplyTo' | 'to'>;
  persistIncident?: boolean;
};

/** Records one refused frame and answers its sender. */
const rejectFrame = (context: RelayRouteContext, rejection: RelayRejection): void => {
  const { config, ws, type, from, traceId } = context;
  const { reason, error = reason, details, wire, persistIncident = false, ...event } = rejection;
  pushDebugEvent(config.store, {
    event: 'error',
    from,
    msgType: type,
    status: 'rejected',
    reason,
    details: { traceId, ...details },
    ...event,
  }, { persistIncident });
  config.send(ws, serializeWsMessage({ type: 'error', error, ...wire }));
};

const handleHello = (context: RelayRouteContext): boolean => {
  const { config, ws, type, from, fromKey, traceId, fromEncryptionPubKey } = context;
  const { store, send } = config;
  if (type !== 'hello' || !from) return false;
  if (!isRuntimeId(from)) {
    rejectFrame(context, { reason: 'Invalid runtimeId in hello', persistIncident: false });
    return true;
  }
  const binding =
    config.consumeHelloChallenge?.(ws as object, {
      challenge: context.msg.auth?.nonce,
      audience: context.msg.audience,
    }) ?? null;
  const authError = !binding
    ? 'Hello challenge missing, expired, or already consumed'
    : !fromEncryptionPubKey
      ? 'Missing fromEncryptionPubKey'
      : verifyHelloAuth(
          fromKey,
          fromEncryptionPubKey,
          context.msg.auth,
          config.helloSkewMs ?? DEFAULT_HELLO_SKEW_MS,
          binding.audience,
          typeof context.msg.sessionPubKey === 'string' ? context.msg.sessionPubKey : undefined,
        );
  if (!binding || !fromEncryptionPubKey || authError) {
    const errorMessage = authError || 'Hello auth failed';
    rejectFrame(context, {
      event: 'hello',
      runtimeId: from,
      reason: 'HELLO_AUTH_INVALID',
      error: errorMessage,
      details: { authError: errorMessage },
      persistIncident: false,
    });
    ws.close?.(4003, 'hello-auth-invalid');
    return true;
  }
  const session = relaySocketSession(ws);
  session.auth = { ...binding, encryptionPubKey: fromEncryptionPubKey, lastAuthTimestamp: 0 };
  // Match the direct Account transport's single-writer admission: possessing
  // the same key does not prove the old session drained its committed ACKs.
  // A second wallet must not evict the live writer and strand both runtimes.
  // A first session without a sign of life ends, so the next try of this one is accepted.
  if (!registerClient(store, from, ws)) {
    const first = store.clients.get(fromKey);
    if (first) probeSession(relaySocketSession(first.ws), first.ws);
    rejectFrame(context, {
      event: 'hello',
      runtimeId: from,
      reason: 'DUPLICATE_RUNTIME_CONNECTION',
      error: `DUPLICATE_RUNTIME_CONNECTION:${fromKey}`,
    });
    closeDuplicateRuntimeSocket(ws);
    return true;
  }
  session.runtimeId = fromKey;
  const ack = send(ws, serializeWsMessage({ type: 'hello_ack', to: fromKey }));
  if (classifyWebSocketSendResult(ack) === 'dropped') {
    forgetRelaySocketRuntimeId(store, ws);
    ws.close?.(1013, 'relay-busy');
    return true;
  }
  ws.data?.relaySlot?.activate();
  pushDebugEvent(store, {
    event: 'hello',
    runtimeId: from,
    from,
    msgType: type,
    status: 'connected',
    details: { traceId },
  });
  notifyMissedRelayWaiters(store, fromKey, send);
  return true;
};

const storeAnnouncedProfiles = async (
  context: RelayRouteContext,
  profiles: unknown[],
) => {
  const { config, from, fromKey, type, traceId } = context;
  const result = {
    received: profiles.length,
    stored: 0,
    droppedMalformed: 0,
    droppedInvalidSignature: 0,
    droppedRuntimeBinding: 0,
    droppedAuthorityUnavailable: 0,
  };
  const verifyProfile = config.verifyProfile ?? verifyProfileSignature;
  for (const value of profiles) {
    try {
      const profile = parseProfile(value);
      // A Runtime announces only its own Entities' routes (Rust RUNTIME_BINDING).
      // Anyone can self-sign a lazy Entity profile; without this binding it
      // could claim a victim Runtime's id with another key or endpoint.
      if (profile.runtimeId && normalizeRuntimeId(profile.runtimeId) !== fromKey) {
        result.droppedRuntimeBinding += 1;
        pushDebugEvent(config.store, {
          event: 'error',
          from,
          msgType: type,
          status: 'rejected',
          reason: 'GOSSIP_PROFILE_RUNTIME_BINDING',
          details: { entityId: String(profile.entityId ?? ''), traceId },
        }, { persistIncident: false });
        continue;
      }
      const normalized: Profile = { ...profile, runtimeId: profile.runtimeId || fromKey };
      // Cheap staleness + per-runtime quota gate runs BEFORE expensive HTTP/ECDSA signature verification.
      const precheckRefusal = gossipProfilePrecheckRefusal(config.store, normalized);
      if (precheckRefusal) {
        if (precheckRefusal !== 'GOSSIP_PROFILE_STALE') {
          pushDebugEvent(config.store, {
            event: 'gossip_drop',
            from,
            msgType: type,
            status: 'dropped',
            reason: precheckRefusal,
            details: { entityId: normalized.entityId, runtimeId: normalized.runtimeId, traceId },
          }, { persistIncident: false });
        }
        continue;
      }
      const verified = await verifyProfile(normalized);
      if (config.store.clients.get(fromKey)?.ws !== context.ws) break;
      if (!verified.valid) {
        result.droppedInvalidSignature += 1;
        pushDebugEvent(config.store, {
          event: 'error',
          from,
          msgType: type,
          status: 'rejected',
          reason: 'GOSSIP_PROFILE_SIGNATURE_INVALID',
          details: {
            entityId: typeof normalized.entityId === 'string' ? normalized.entityId : null,
            verifyReason: verified.reason || 'invalid',
            traceId,
          },
        }, { persistIncident: false });
        continue;
      }
      if (storeVerifiedGossipProfile(config.store, normalized)) {
        result.stored += 1;
        // Propagate into the host Runtime/DB only when the relay catalog
        // actually admitted the profile (never bypass the relay catalog cap).
        config.onGossipStore?.(normalized);
      }
    } catch (error) {
      const authorityUnavailable = error instanceof ProfileAuthorityUnavailableError || error instanceof ProfileAuthorityHttpError;
      if (authorityUnavailable) result.droppedAuthorityUnavailable += 1;
      else result.droppedMalformed += 1;
      pushDebugEvent(config.store, {
        event: 'error',
        from,
        msgType: type,
        status: 'rejected',
        reason: authorityUnavailable ? 'GOSSIP_PROFILE_AUTHORITY_UNAVAILABLE' : 'GOSSIP_PROFILE_DROPPED_MALFORMED',
        details: {
          entityId:
            value && typeof value === 'object' && 'entityId' in value
              ? String((value as { entityId?: unknown }).entityId ?? '')
              : null,
          message: error instanceof Error ? error.message : String(error),
          traceId,
        },
      }, { persistIncident: false });
    }
  }
  return result;
};

// Profiles are pull-only: the relay stores what hubs and users announce and
// answers gossip_request (set/ids/routeTo) — it never fans profiles out. Only
// fresh jurisdiction discovery (rare, tiny, cluster-wide) is still pushed.
const broadcastGossipJurisdictions = (
  context: RelayRouteContext,
  storedJurisdictions: JurisdictionGossipAnnouncement[] = [],
): number => {
  if (storedJurisdictions.length === 0) return 0;
  const { config, fromKey, id } = context;
  let targets = 0;
  for (const [runtimeId, client] of config.store.clients.entries()) {
    if (!client?.ws || (fromKey && runtimeId === fromKey)) continue;
    config.send(
      client.ws,
      serializeWsMessage({
        type: 'gossip_update',
        id: `gossip_update_${Date.now()}`,
        from: config.store.serverId,
        to: runtimeId,
        timestamp: Date.now(),
        payload: { profiles: [], jurisdictions: storedJurisdictions },
        ...(id ? { inReplyTo: id } : {}),
      }),
    );
    targets += 1;
  }
  return targets;
};

const handleGossipAnnounce = async (context: RelayRouteContext): Promise<boolean> => {
  const { config, ws, payload, type, from, fromKey, rememberedRuntimeId, traceId } = context;
  if (type !== 'gossip_announce') return false;
  if (!fromKey || rememberedRuntimeId !== fromKey) {
    rejectFrame(context, {
      reason: 'GOSSIP_ANNOUNCE_UNREGISTERED_RUNTIME',
      error: 'Gossip announce requires registered relay hello',
    });
    return true;
  }
  const value = requireBoundaryRecord(payload, 'RELAY_GOSSIP_ANNOUNCE_INVALID');
  requireExactBoundaryKeys(value, ['profiles', 'jurisdictions'], [], 'RELAY_GOSSIP_ANNOUNCE_FIELDS_INVALID');
  if (!Array.isArray(value['profiles']) || !Array.isArray(value['jurisdictions'])) {
    throw new Error('RELAY_GOSSIP_ANNOUNCE_ARRAYS_INVALID');
  }
  const announced = value['profiles'];
  const jurisdictionValues = value['jurisdictions'];
  if (
    announced.length > DEFAULT_GOSSIP_BATCH_LIMIT ||
    jurisdictionValues.length > MAX_JURISDICTION_GOSSIP_BATCH_RECORDS ||
    !consumeGossipBudget(ws, announced.length + jurisdictionValues.length)
  ) {
    rejectFrame(context, {
      reason: 'GOSSIP_ANNOUNCE_RATE_LIMITED',
      details: {
        announced: announced.length,
        jurisdictions: jurisdictionValues.length,
        maxBatch: DEFAULT_GOSSIP_BATCH_LIMIT,
      },
    });
    closeInvalidRelaySession(config.store, ws, 'relay-gossip-rate-limited');
    return true;
  }
  const stored = await storeAnnouncedProfiles(context, announced);
  const storedJurisdictions: JurisdictionGossipAnnouncement[] = [];
  for (const jurisdiction of jurisdictionValues) {
    try {
      const accepted = storeVerifiedJurisdictionAnnouncement(config.store, jurisdiction);
      if (accepted) storedJurisdictions.push(accepted);
    } catch (error) {
      pushDebugEvent(config.store, {
        event: 'error',
        from,
        msgType: type,
        status: 'rejected',
        reason: 'GOSSIP_JURISDICTION_DROPPED_INVALID',
        details: { message: error instanceof Error ? error.message : String(error), traceId },
      }, { persistIncident: false });
    }
  }
  const broadcastTargets = broadcastGossipJurisdictions(context, storedJurisdictions);
  pushDebugEvent(config.store, {
    event: 'gossip_store',
    from,
    msgType: type,
    status: 'stored',
    details: {
      ...stored,
      jurisdictionsStored: storedJurisdictions.length,
      broadcastTargets,
      traceId,
    },
  });
  return true;
};

const handleSimpleRelayMessage = (context: RelayRouteContext): boolean => {
  const { config, ws, payload, type, from, to, id, traceId } = context;
  if (type === 'gossip_request') {
    const request = decodeGossipProfileBatchRequest(payload);
    const now = Date.now();
    const requestCost = gossipReadFloor(request, config.store, now);
    const budgets = gossipReadBudgets(ws);
    if (!budgets.every(budget => budget.admits(requestCost, now))) {
      rejectFrame(context, {
        reason: 'GOSSIP_REQUEST_RATE_LIMITED',
        details: { requestCost },
        wire: id ? { inReplyTo: id } : {},
      });
      return true;
    }
    const page = getProfileBatchPage(config.store, request, now);
    const { profiles } = page;
    const jurisdictions = request.includeJurisdictions === true ? getAllGossipJurisdictions(config.store) : [];
    const price = gossipReadPrice(requestCost, profiles.length + jurisdictions.length, page.searchSteps);
    for (const budget of budgets) budget.charge(price, now);
    pushDebugEvent(config.store, {
      event: 'gossip_request',
      from,
      to,
      msgType: type,
      details: {
        returnedProfiles: profiles.length,
        returnedJurisdictions: jurisdictions.length,
        idCount: Array.isArray(request.ids) ? request.ids.length : 0,
        set: request.set ?? (request.routeTo || (request.ids?.length ?? 0) > 0 ? null : 'default'),
        routeTo: request.routeTo ? { source: request.routeTo.source, target: request.routeTo.target } : null,
        limit: request.limit ?? DEFAULT_GOSSIP_BATCH_LIMIT,
        traceId,
      },
    });
    config.send(
      ws,
      serializeWsMessage({
        type: 'gossip_response',
        id: `gossip_${Date.now()}`,
        from: config.store.serverId,
        ...(from ? { to: from } : {}),
        timestamp: Date.now(),
        payload: {
          profiles,
          jurisdictions,
          ...(page.cursor === undefined
            ? {}
            : {
                cursor: page.cursor,
                hasMore: page.hasMore ?? false,
              }),
        },
        ...(id ? { inReplyTo: id } : {}),
      }),
    );
    return true;
  }
  if (type === 'debug_event') {
    pushDebugEvent(config.store, {
      event: 'debug_event',
      from,
      to,
      msgType: type,
      size: context.rawBytes.byteLength,
      details: {
        traceId,
        payloadBytes: new TextEncoder().encode(safeStringify(payload)).byteLength,
      },
    });
    return true;
  }
  if (type === 'ping') {
    config.send(ws, serializeWsMessage({ type: 'pong', ...(id ? { inReplyTo: id } : {}) }));
    return true;
  }
  if (type === 'error') {
    // A peer's negative delivery signal is meaningful only on the direct
    // session that carried the output. The relay records it for audit and
    // drops it; forwarding would let any relay registration reject another
    // Runtime's committed output. No reply: an error for an error would loop.
    pushDebugEvent(config.store, {
      event: 'error',
      from,
      to,
      msgType: type,
      status: 'rejected',
      reason: 'RELAY_ERROR_FRAME_NOT_ROUTABLE',
      details: { traceId, inReplyTo: typeof context.msg.inReplyTo === 'string' ? context.msg.inReplyTo : null },
    }, { persistIncident: false });
    return true;
  }
  const code = PEER_ONLY_MESSAGE_TYPES.has(type) ? 'RELAY_PEER_FRAME_NOT_ROUTABLE' : null;
  if (code) {
    rejectFrame(context, { reason: code, to, wire: { ...(id ? { inReplyTo: id } : {}), ...(to ? { to } : {}) } });
    return true;
  }
  return false;
};

const rejectDelivery = (context: RelayRouteContext, error: string): void => {
  const { config, ws, id, to } = context;
  if (error !== 'RELAY_ENTITY_INPUTS_INVALID') recordMissedRelayTarget(context);
  const sent = config.send(
    ws,
    serializeWsMessage({ type: 'error', error, ...(id ? { inReplyTo: id } : {}), ...(to ? { to } : {}) }),
  );
  // Other senders can fill the waiter table, so a missing place never costs this one its session.
  if (classifyWebSocketSendResult(sent) === 'dropped') ws.close?.(1013, 'relay-busy');
};

const forwardEntityInputs = (context: RelayRouteContext): boolean => {
  if (context.type !== 'entity_inputs') return false;
  const { config, msg, toKey, from, to } = context;
  const target = config.store.clients.get(toKey);
  const error =
    typeof to !== 'string' || !isRuntimeId(to) || !msg.encrypted || !(msg.payload instanceof Uint8Array)
      ? 'RELAY_ENTITY_INPUTS_INVALID'
      : !target || target.ws.readyState !== 1 || relaySocketSession(target.ws).runtimeId !== toKey
        ? 'RELAY_RECIPIENT_UNAVAILABLE'
        : null;
  if (error) {
    rejectDelivery(context, error);
    return true;
  }
  if (!target) throw new Error('RELAY_AUTHENTICATED_TARGET_MISSING');
  // Preserve the exact authenticated ciphertext. A queued Bun write (-1) is
  // accepted once; it must not trigger retransmission through another route.
  const outcome = classifyWebSocketSendResult(config.send(target.ws, context.rawBytes));
  pushDebugEvent(config.store, {
    event: 'delivery',
    from,
    to,
    msgType: 'entity_inputs',
    status: outcome === 'dropped' ? 'send-failed' : 'delivered',
    delivery: outcome === 'dropped'
      ? deliveryFailure({ category: 'TransientRace', code: 'DELIVERY_SEND_FAILED', message: 'send-failed' })
      : deliveryAccepted('DELIVERY_ACCEPTED'),
  });
  if (outcome === 'dropped') {
    rejectDelivery(context, 'RELAY_RECIPIENT_SEND_FAILED');
    const { store, send } = config;
    target.ws.data?.relaySlot?.whenWritable(
      () => notifyMissedRelayWaiters(store, toKey, send),
      context.rawBytes.byteLength,
    );
  } else {
    // A socket takes bytes for a browser that is already dead. The next session of this Runtime proves nothing about
    // them, so its start is a ready edge for every sender of the last one.
    recordMissedRelayTarget(context);
  }
  return true;
};

const prepareRelaySession = (context: RelayRouteContext): boolean => {
  const { config, ws, msg, type, to, from, id, fromKey, rememberedRuntimeId, fromEncryptionPubKey } = context;
  const { store } = config;
  const authBinding = relaySocketSession(ws).auth;
  if (rememberedRuntimeId && fromKey && rememberedRuntimeId !== fromKey) {
    rejectFrame(context, {
      reason: 'RELAY_FROM_RUNTIME_MISMATCH',
      error: 'Relay socket runtime mismatch',
      to,
      details: { rememberedRuntimeId },
      persistIncident: false,
    });
    closeInvalidRelaySession(store, ws);
    return false;
  }
  if (type !== 'hello') {
    // The hello key is immutable for this socket. Re-caching a later advertised
    // key would redirect the next encrypted envelope to an injected key.
    const verifiedError =
      !rememberedRuntimeId || !fromKey || !authBinding
        ? 'Relay session authentication missing'
        : fromEncryptionPubKey?.toLowerCase() !== authBinding.encryptionPubKey.toLowerCase()
          ? 'Relay session encryption key mismatch'
          : verifyRuntimeWsFrameAuth(
              rememberedRuntimeId,
              msg,
              msg.auth,
              authBinding.audience,
              authBinding.challenge,
              authBinding.lastAuthTimestamp,
            );
    if (verifiedError || !authBinding || !msg.auth) {
      const authError = verifiedError || 'Relay session authentication missing';
      rejectFrame(context, {
        reason: 'RELAY_SESSION_AUTH_INVALID',
        error: authError,
        to,
        details: { authError },
        persistIncident: false,
      });
      closeInvalidRelaySession(store, ws);
      return false;
    }
    authBinding.lastAuthTimestamp = msg.auth.timestamp;
  }
  if (rememberedRuntimeId && fromKey && rememberedRuntimeId === fromKey) {
    const existing = store.clients.get(rememberedRuntimeId);
    // Do not allow an evicted, duplicate, or reset socket to re-register itself
    // on a subsequent frame; only the currently active socket stays bound.
    if (!existing || existing.ws !== ws) {
      rejectFrame(context, {
        reason: 'RELAY_SESSION_NOT_REGISTERED',
        error: 'Relay session evicted or reset',
        runtimeId: rememberedRuntimeId,
        details: { traceId: typeof id === 'string' ? id : null },
      });
      closeInvalidRelaySession(store, ws, 'relay-session-evicted');
      return false;
    }
    existing.lastSeen = Date.now();
  }
  if (from && !fromEncryptionPubKey && type !== 'ping' && type !== 'pong') {
    rejectFrame(context, {
      reason: 'MISSING_FROM_ENCRYPTION_PUBKEY',
      error: 'Missing fromEncryptionPubKey',
      to,
      persistIncident: false,
    });
    return false;
  }
  return true;
};

// ---------------------------------------------------------------------------
// Main entry point
// ---------------------------------------------------------------------------

export const relayRoute = async (
  config: RelayRouterConfig,
  ws: RelaySocketLike,
  msg: RuntimeWsMessage,
  rawBytes: Uint8Array,
): Promise<void> => {
  if (relaySocketSession(ws).duplicateClosing) return;

  const context = createRelayRouteContext(config, ws, msg, rawBytes);
  countRelaySocket('in', context.type, context.rawBytes.byteLength);
  if (!prepareRelaySession(context)) return;

  if (handleHello(context)) return;

  if (await handleGossipAnnounce(context)) return;

  if (forwardEntityInputs(context)) return;

  if (handleSimpleRelayMessage(context)) return;

  // Unknown message type
  rejectFrame(context, {
    reason: `Unknown message type: ${context.type}`,
    to: context.to,
    status: 'unsupported',
    persistIncident: false,
  });
};
