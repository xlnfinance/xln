import { resolveRequestClientIp } from '../../api/server/network/relay-direct';
import { consumeToken, createTokenBucket, type TokenBucket } from '../../api/runtime-adapter/security/rate-limit';
import { nowMicros, recordPerfUs } from '../../../support/diagnostics/perf-ring';
import { createDirectAdmission } from './direct-admission';
import { retryFailure } from '../../../protocol/errors/failure-taxonomy';
import type { RuntimeEntityInputsEnvelope } from '../../../runtime/types';
import { accountInputProposal } from '../../../account/consensus/flush';
import {
  deliveryAccepted,
  deliveryDeferred,
  deliveryFailure,
  type DeliveryResult,
} from '../../../protocol/payments/delivery-result';
import { compareCanonicalText } from '../../../books/swap/swap-keys';
import {
  decryptPayload,
  decryptSessionPayload,
  deriveEncryptionKeyPair,
  encryptPayload,
  encryptSessionPayload,
  generateEphemeralKeyPair,
  hexToPubKey,
  pubKeyToHex,
  x25519SharedSecret,
} from '../../../protocol/crypto/p2p-crypto';
import { deriveSignerAddressSync } from '../../../account/crypto';
import {
  deserializeWsMessage,
  directRuntimeWsAudience,
  deriveRuntimeWsSessionKeys,
  MAX_OUTSTANDING_WS_OUTPUT_IDS,
  MAX_WS_PREAUTH_MESSAGE_BYTES,
  type RuntimeWsSessionKeys,
  makeMessageId,
  readRecoveryLookupKey,
  resolveRuntimeWsMaxMessageBytes,
  serializeWsMessage,
  type RuntimeWsMessage,
} from './ws-protocol';
import { probeSession, settleSessionProbe, type ProbedSession } from '../session-probe';
import { countOp, OP_COUNTERS_ENABLED, recordOpEvent } from '../../../support/performance/op-counters';
import { getPerfMs } from '../../../support/time';
import { isRuntimeId, normalizeRuntimeId } from './auth/runtime-id';
import { buildRuntimeWsSessionAuth, verifyHelloAuth, verifyRuntimeWsFrameAuth } from './auth/hello-auth';
import { createHelloChallengeRegistry } from './auth/hello-challenge';
import {
  decodeRuntimeEntityInputsEnvelope,
  summarizeEntityInputsEnvelope,
  type EntityInputsEnvelopeSummary,
} from './auth/entity-input-envelope';
import {
  classifyWebSocketSendResult,
  type WebSocketSendResult,
} from '../websocket-send-result';
import { createStructuredLogger } from '../../../support/logger';
import { traceAccountDeliveryHop } from '../../../support/performance/account-delivery-trace';

const directWsLog = createStructuredLogger('network.direct_ws');

/** A reason can quote what the peer sent, and each refusal is logged and kept until the next commit. */
const MAX_REFUSAL_REASON_LENGTH = 500;

type DirectRuntimeWsOptions = {
  runtimeId: string;
  runtimeSeed: Uint8Array | string;
  path?: string;
  helloSkewMs?: number;
  /** Hubs and market makers, after proof of Runtime identity and before advertising readiness. */
  hub?: { underPressure: () => boolean; hasAccount: (runtimeId: string) => boolean };
  onEntityInputs: (
    from: string,
    envelope: RuntimeEntityInputsEnvelope,
    timestamp?: number,
    sessionAuthenticated?: boolean,
    wireBytes?: number,
  ) => Promise<void> | void;
  /**
   * Public, separately Hanko-authenticated directory data admitted over the
   * already Runtime-authenticated direct session. The callback must still
   * verify every profile; socket identity is liveness, not Entity authority.
   */
  onGossipAnnounce?: (from: string, payload: unknown) => Promise<void> | void;
  /** Existing signed local profile producer; never a remote/unsigned directory substitute. */
  getLocalProfiles?: () => Promise<readonly unknown[]>;
  /** Signs an envelope for a session without keys; keyed sessions send unsigned. */
  signEnvelope?: (to: string, envelope: RuntimeEntityInputsEnvelope) => RuntimeEntityInputsEnvelope;
  /**
   * Negative delivery signal only. There are deliberately no positive
   * transport receipts and no retries. An `outbound` failure is always
   * correlated with an entity_inputs id this route actually sent to that
   * peer; the owner applies the reject policy (fail-fast halt in tests/dev,
   * log + close session in production) exactly once.
   */
  onDeliveryFailure?: (failure: Readonly<{
    direction: 'inbound' | 'outbound';
    peerRuntimeId: string;
    messageId: string;
    error: string;
    envelope?: EntityInputsEnvelopeSummary;
  }>) => void;
  onSessionClose?: (failure: Readonly<{
    peerRuntimeId: string;
    code: number;
    reason: string;
    bufferedAmount: number | null;
  }>) => void;
  onRecoveryBundleRequest?: (from: string, lookupKey: string) => Promise<unknown> | unknown;
};

export const isCleanDirectRuntimeSessionClose = (close: Readonly<{
  code: number;
  bufferedAmount: number | null;
}>): boolean => close.code === 1000 && close.bufferedAmount === 0;

/**
 * A peer going offline is not a protocol contradiction. Account proposals are
 * one-shot committed outputs and are never recreated after reconnect. Only
 * bytes still buffered in this process are concrete evidence that a committed
 * envelope was accepted by the transport but did not leave the socket.
 */
export const hasUndeliveredDirectRuntimeSessionBytes = (close: Readonly<{
  bufferedAmount: number | null;
}>): boolean => close.bufferedAmount === null || close.bufferedAmount > 0;

export type DirectWebSocket = {
  readyState?: number;
  data?: { type?: string; clientIp?: string };
  send(data: string | Uint8Array): WebSocketSendResult;
  getBufferedAmount?(): number;
  close(code?: number, reason?: string): unknown;
  ping?(): unknown;
  terminate?(): unknown;
};

type DirectUpgradeServer = {
  upgrade(request: Request, options: { data: { type: 'direct-runtime'; clientIp?: string } }): boolean;
  requestIP?(request: Request): { address?: string } | null;
};

type DirectUpgradeDecision =
  | { handled: false }
  | { handled: true; response?: Response };

type DirectWsSession = ProbedSession & {
  runtimeId: string | null;
  ws: DirectWebSocket;
  handshakeDone: boolean;
  peerReady: boolean;
  pendingReadiness: boolean;
  peerEncryptionPubKey: string | null;
  authAudience: string | null;
  authNonce: string | null;
  lastAuthTimestamp: number;
  outboundAuthTimestamp: number;
  /** Direction keys derived from the hello-bound ephemeral exchange; null = per-frame ECDSA session. */
  sessionKeys: RuntimeWsSessionKeys | null;
  /** Last encSeq allocated for outbound keyed encryption; consumed before encrypt so (key, encSeq) is never reused. */
  outboundEncSeq: number;
  /** Last encSeq accepted from the peer; the next frame must carry exactly +1. */
  inboundEncSeq: number;
  /** entity_inputs ids sent on this session that a peer `error` may still reject. */
  outstandingOutputIds: Set<string>;
  lastSeen: number;
  /** `send() === -1` means queued by Bun, not dropped. Retain the streak only
   *  for observability; never close, retry, or send the same financial
   *  envelope through a second route after Bun accepted it. */
  consecutiveBackpressuredSends: number;
  backpressureStartedAt: number;
  helloTimer?: ReturnType<typeof setTimeout>;
  pendingClientIp?: string;
  frameBudget: TokenBucket;
  gossipBudget: TokenBucket;
  inboundQueue: Promise<void>;
  pendingInboundCount: number;
  pendingInboundBytes: number;
  terminated: boolean;
  busyClosing?: boolean;
  keysPendingClear?: boolean;
};

export type DirectRuntimeSessionState = Readonly<{
  runtimeId: string;
  open: boolean;
  ready: boolean;
  lastSeen: number;
  consecutiveBackpressuredSends: number;
  backpressureAgeMs: number;
  bufferedAmount: number | null;
}>;

type DirectRuntimeWsContext = {
  options: DirectRuntimeWsOptions;
  routePath: string;
  serverRuntimeId: string;
  keyPair: ReturnType<typeof deriveEncryptionKeyPair>;
  sessions: Map<DirectWebSocket, DirectWsSession>;
  sessionsByRuntime: Map<string, DirectWsSession>;
  pendingHellosByIp: Map<string, number>;
  helloChallenges: ReturnType<typeof createHelloChallengeRegistry>;
  admitFrame: ReturnType<typeof createDirectAdmission> | null;
  localReady: boolean;
  readinessListeners: Set<(runtimeId: string, ready: boolean) => void>;
};

const MAX_HELLOS = 8_192;
const MAX_PENDING_HELLOS_PER_IP = 32;
const MAX_PEERS = 16_384;
const DEFAULT_HELLO_SKEW_MS = 5 * 60 * 1000;
const MAX_PENDING_INBOUND_FRAMES = 1024;
const MAX_PENDING_INBOUND_BYTES = 32 * 1024 * 1024;

const rememberOutstandingOutput = (session: DirectWsSession, messageId: string): void => {
  session.outstandingOutputIds.add(messageId);
  while (session.outstandingOutputIds.size > MAX_OUTSTANDING_WS_OUTPUT_IDS) {
    const oldest = session.outstandingOutputIds.values().next();
    if (oldest.done) break;
    session.outstandingOutputIds.delete(oldest.value);
  }
};

const countEntityInputEnvelopeKinds = (
  prefix: string,
  envelope: RuntimeEntityInputsEnvelope,
  route: Readonly<{ fromRuntimeId: string; toRuntimeId: string }>,
): void => {
  let entityTxs = 0;
  let accountInputs = 0;
  let accountProposals = 0;
  let ackFrames = 0;
  let acks = 0;
  let htlcLocks = 0;
  let htlcResolves = 0;
  countOp(`${prefix}.envelopes`);
  for (const input of envelope.entityInputs) {
    countOp(`${prefix}.entityInputs`);
    for (const tx of input.entityTxs ?? []) {
      entityTxs += 1;
      countOp(`${prefix}.entityTx.${tx.type}`);
      if (tx.type !== 'accountInput') continue;
      accountInputs += 1;
      countOp(`${prefix}.accountInput.${tx.data.kind}`);
      if (tx.data.kind === 'ack_frame') {
        accountProposals += 1;
        if (tx.data.ack) ackFrames += 1;
      }
      else if (tx.data.kind === 'ack') acks += 1;
      for (const accountTx of accountInputProposal(tx.data)?.frame.accountTxs ?? []) {
        countOp(`${prefix}.accountTx.${accountTx.type}`);
        if (accountTx.type === 'htlc_lock') htlcLocks += 1;
        else if (accountTx.type === 'htlc_resolve') htlcResolves += 1;
      }
    }
  }
  recordOpEvent(`${prefix}.envelope`, {
    fromRuntimeId: route.fromRuntimeId,
    toRuntimeId: route.toRuntimeId,
    entityInputs: envelope.entityInputs.length,
    entityTxs,
    accountInputs,
    accountProposals,
    ackFrames,
    acks,
    htlcLocks,
    htlcResolves,
  });
};

const isSocketOpen = (ws: DirectWebSocket | null | undefined): boolean => {
  if (!ws) return false;
  const readyState = Number(ws.readyState);
  return !Number.isFinite(readyState) || readyState === 1;
};

const normalizeEncryptionPubKey = (pubKey: unknown): string | null => {
  if (typeof pubKey !== 'string') return null;
  const normalized = pubKey.startsWith('0x') ? pubKey.toLowerCase() : `0x${pubKey.toLowerCase()}`;
  return /^0x[0-9a-f]{64}$/.test(normalized) ? normalized : null;
};

const timeOp = <T>(name: string, fn: () => T): T => {
  if (!OP_COUNTERS_ENABLED) return fn();
  const startedAt = getPerfMs();
  const result = fn();
  countOp(name, 0, Math.round((getPerfMs() - startedAt) * 1_000));
  return result;
};

const encodeDirectFrame = (msg: RuntimeWsMessage): ReturnType<typeof serializeWsMessage> => {
  const payload = serializeWsMessage(msg);
  countOp(`socket.directServer.out.${msg.type}`, payload.length);
  recordOpEvent('socket.directServer.out.wire', {
    type: msg.type,
    fromRuntimeId: String(msg.from ?? ''),
    toRuntimeId: String(msg.to ?? ''),
    bytes: payload.length,
  });
  return payload;
};

const send = (ws: DirectWebSocket, msg: RuntimeWsMessage): void => {
  const payload = encodeDirectFrame(msg);
  if (classifyWebSocketSendResult(ws.send(payload)) === 'dropped') {
    throw retryFailure('DIRECT_CONTROL_FRAME_DROPPED', `DIRECT_CONTROL_FRAME_DROPPED:${msg.type}`);
  }
};

const signSessionFrame = (
  context: DirectRuntimeWsContext,
  session: DirectWsSession,
  msg: RuntimeWsMessage,
): RuntimeWsMessage => {
  if (!session.authAudience || !session.authNonce) throw new Error('DIRECT_SESSION_AUTH_BINDING_MISSING');
  const timestamp = ++session.outboundAuthTimestamp;
  const unsigned = {
    ...msg,
    from: msg.from || context.serverRuntimeId,
    fromEncryptionPubKey: msg.fromEncryptionPubKey || pubKeyToHex(context.keyPair.publicKey),
  };
  // hello_ack carries the server ephemeral key and must be runtime-signed;
  // every later frame of a keyed session is authenticated by the s2c MAC.
  const sessionMacKey = session.sessionKeys && msg.type !== 'hello_ack'
    ? session.sessionKeys.s2c
    : undefined;
  const macAt = sessionMacKey && OP_COUNTERS_ENABLED ? getPerfMs() : 0;
  const auth = buildRuntimeWsSessionAuth({
    message: unsigned,
    audience: session.authAudience,
    nonce: session.authNonce,
    timestamp,
    ...(sessionMacKey ? { sessionMacKey } : {}),
    seed: context.options.runtimeSeed,
    signerId: '1',
  });
  if (sessionMacKey) {
    countOp('socket.directServer.out.mac', 0, OP_COUNTERS_ENABLED ? Math.round((getPerfMs() - macAt) * 1_000) : 0);
  }
  return { ...unsigned, auth };
};

const sendSession = (
  context: DirectRuntimeWsContext,
  session: DirectWsSession,
  msg: RuntimeWsMessage,
): void => send(session.ws, signSessionFrame(context, session, msg));

type DirectSendAttempt =
  | { sent: true; backpressured: boolean }
  | { sent: false; error?: string };

const trySend = (ws: DirectWebSocket, msg: RuntimeWsMessage): DirectSendAttempt => {
  if (!isSocketOpen(ws)) return { sent: false };
  let result: WebSocketSendResult;
  try {
    const serializeAt = OP_COUNTERS_ENABLED ? getPerfMs() : 0;
    const payload = encodeDirectFrame(msg);
    countOp('socket.directServer.out.serialize', payload.length, OP_COUNTERS_ENABLED ? Math.round((getPerfMs() - serializeAt) * 1_000) : 0);
    result = timeOp('socket.directServer.out.wsSend', () => ws.send(payload));
  } catch (error) {
    return { sent: false, error: error instanceof Error ? error.message : String(error) };
  }
  const disposition = classifyWebSocketSendResult(result);
  if (disposition === 'dropped') return { sent: false };
  return { sent: true, backpressured: disposition === 'backpressured' };
};

const ensureSession = (context: DirectRuntimeWsContext, ws: DirectWebSocket): DirectWsSession => {
  const existing = context.sessions.get(ws);
  if (existing) return existing;
  const created: DirectWsSession = {
    runtimeId: null,
    ws,
    handshakeDone: false,
    peerReady: false,
    pendingReadiness: false,
    peerEncryptionPubKey: null,
    authAudience: null,
    authNonce: null,
    lastAuthTimestamp: 0,
    outboundAuthTimestamp: 0,
    sessionKeys: null,
    outboundEncSeq: 0,
    inboundEncSeq: 0,
    outstandingOutputIds: new Set(),
    lastSeen: Date.now(),
    consecutiveBackpressuredSends: 0,
    backpressureStartedAt: 0,
    frameBudget: createTokenBucket(2_048, 2_048),
    gossipBudget: createTokenBucket(64, 16),
    inboundQueue: Promise.resolve(),
    pendingInboundCount: 0,
    pendingInboundBytes: 0,
    terminated: false,
  };
  context.sessions.set(ws, created);
  return created;
};

const clearSessionKeys = (session: DirectWsSession): void => {
  delete session.keysPendingClear;
  if (!session.sessionKeys) return;
  session.sessionKeys.c2s.fill(0);
  session.sessionKeys.s2c.fill(0);
  session.sessionKeys = null;
};

/**
 * Peer misbehaviour on an authenticated session (uncorrelated rejection,
 * encSeq out of order) closes exactly that session. The peer re-dials with a
 * fresh hello and fresh session keys; nothing here reaches the Runtime halt.
 */
const closePeerSession = (
  context: DirectRuntimeWsContext,
  session: DirectWsSession,
  code: number,
  reason: string,
): void => {
  session.terminated = true;
  clearSessionKeys(session);
  directWsLog.error('session.closed_for_peer_misbehaviour', {
    runtimeId: session.runtimeId,
    code,
    reason,
    bufferedAmount: session.ws.getBufferedAmount?.() ?? null,
  });
  countOp(`socket.directServer.close.${reason}`);
  try {
    session.ws.close(code, reason);
  } finally {
    forgetSession(context, session.ws);
  }
};

const releasePendingHelloIp = (context: DirectRuntimeWsContext, session: DirectWsSession): void => {
  const ip = session.pendingClientIp;
  if (!ip) return;
  delete session.pendingClientIp;
  const remaining = (context.pendingHellosByIp.get(ip) ?? 0) - 1;
  if (remaining > 0) context.pendingHellosByIp.set(ip, remaining);
  else context.pendingHellosByIp.delete(ip);
};

const forgetSession = (context: DirectRuntimeWsContext, ws: DirectWebSocket): void => {
  context.helloChallenges.forget(ws);
  const session = context.sessions.get(ws);
  if (!session) return;
  if (session.terminated || session.pendingInboundCount === 0) {
    clearSessionKeys(session);
  } else {
    session.keysPendingClear = true;
  }
  clearTimeout(session.helloTimer);
  releasePendingHelloIp(context, session);
  settleSessionProbe(session);
  context.sessions.delete(ws);
  if (session.runtimeId && context.sessionsByRuntime.get(session.runtimeId)?.ws === ws) {
    context.sessionsByRuntime.delete(session.runtimeId);
    updatePeerReady(context, session, false);
  }
};

const updatePeerReady = (context: DirectRuntimeWsContext, session: DirectWsSession, ready: boolean): void => {
  if (session.peerReady === ready) return;
  session.peerReady = ready;
  for (const listener of context.readinessListeners) listener(sessionRuntimeId(session), ready);
};

const publishReadiness = (context: DirectRuntimeWsContext, session: DirectWsSession): void => {
  const attempt = trySend(session.ws, signSessionFrame(context, session, {
    type: 'delivery_ready',
    id: makeMessageId(),
    to: sessionRuntimeId(session),
    payload: context.localReady,
  }));
  if (attempt.sent) {
    session.pendingReadiness = false;
    return;
  }
  directWsLog.warn('readiness.send_failed', {
    runtimeId: sessionRuntimeId(session),
    error: attempt.error ?? 'dropped',
  });
  forgetIfDisconnected(context, session.ws);
  if (isSocketOpen(session.ws) && context.sessions.get(session.ws) === session) {
    session.pendingReadiness = true;
  }
};

const rememberRuntimeSession = (
  context: DirectRuntimeWsContext,
  session: DirectWsSession,
  runtimeId: string,
): boolean => {
  const existing = context.sessionsByRuntime.get(runtimeId);
  if (existing && existing.ws !== session.ws) {
    if (isSocketOpen(existing.ws)) {
      directWsLog.error('session.duplicate_rejected', {
        runtimeId,
        existingBufferedAmount: existing.ws.getBufferedAmount?.() ?? null,
      });
      probeSession(existing, existing.ws);
      return false;
    }
    forgetSession(context, existing.ws);
  }
  session.runtimeId = runtimeId;
  clearTimeout(session.helloTimer);
  releasePendingHelloIp(context, session);
  session.handshakeDone = true;
  session.lastSeen = Date.now();
  context.sessionsByRuntime.set(runtimeId, session);
  return true;
};

const sendRecoveryBundleResponse = (
  context: DirectRuntimeWsContext,
  session: DirectWsSession,
  toRuntimeId: string,
  requestId: string | undefined,
  body: { payload: unknown } | { error: string },
): void => sendSession(context, session, {
  type: 'recovery_bundle_response',
  id: makeMessageId(),
  from: context.serverRuntimeId,
  fromEncryptionPubKey: pubKeyToHex(context.keyPair.publicKey),
  to: toRuntimeId,
  timestamp: Date.now(),
  ...(requestId ? { inReplyTo: requestId } : {}),
  ...body,
});

const getDeliverableSession = (
  context: DirectRuntimeWsContext,
  targetRuntimeId: string,
): { targetKey: string; session: DirectWsSession } | DeliveryResult => {
  const targetKey = normalizeRuntimeId(targetRuntimeId);
  if (!targetKey) {
    return deliveryFailure({
      category: 'Contradiction',
      code: 'ROUTE_DIRECT_TARGET_RUNTIME_INVALID',
      message: `Invalid target Runtime id: ${targetRuntimeId}`,
      terminal: true,
    });
  }
  const session = context.sessionsByRuntime.get(targetKey);
  if (!session || !session.handshakeDone || !isSocketOpen(session.ws)) {
    if (session && !isSocketOpen(session.ws)) forgetSession(context, session.ws);
    return deliveryDeferred({ outcome: 'deferred', code: 'ROUTE_DIRECT_SESSION_NOT_READY' });
  }
  if (!session.peerReady) return deliveryDeferred({ outcome: 'deferred', code: 'ROUTE_DIRECT_RECIPIENT_NOT_READY' });
  return { targetKey, session };
};

// Bun's ServerWebSocket.send() reports 0 ("dropped") both when the peer is
// truly gone and when an otherwise-healthy socket hits queue pressure. Keep
// the authenticated session while the socket is open so the failure remains
// explicit; the caller halts with its durable outbox intact. Never retry or
// substitute a second route here.
const forgetIfDisconnected = (context: DirectRuntimeWsContext, ws: DirectWebSocket): void => {
  if (!isSocketOpen(ws)) forgetSession(context, ws);
};

const resetBackpressure = (session: DirectWsSession): void => {
  session.consecutiveBackpressuredSends = 0;
  session.backpressureStartedAt = 0;
};

const noteSendOutcome = (
  session: DirectWsSession,
  attempt: DirectSendAttempt,
): void => {
  if (!attempt.sent || !attempt.backpressured) {
    if (attempt.sent) resetBackpressure(session);
    return;
  }
  const now = Date.now();
  session.consecutiveBackpressuredSends += 1;
  if (session.backpressureStartedAt === 0) session.backpressureStartedAt = now;
  directWsLog.info('entity_inputs.backpressured', {
    runtimeId: session.runtimeId,
    consecutive: session.consecutiveBackpressuredSends,
    ageMs: now - session.backpressureStartedAt,
    bufferedAmount: session.ws.getBufferedAmount?.() ?? null,
  });
  // Bun -1 means the bytes were queued. Closing this authenticated socket on
  // queue age destroys its accepted FIFO and can strand bilateral ACKs. The
  // drain callback resets telemetry; only an actual send failure is fatal.
};

const sendEntityInputsDelivery = (
  context: DirectRuntimeWsContext,
  targetRuntimeId: string,
  envelope: RuntimeEntityInputsEnvelope,
  ingressTimestamp?: number,
): DeliveryResult => {
  const target = getDeliverableSession(context, targetRuntimeId);
  if (!('session' in target)) return target;
  const peerKey = normalizeEncryptionPubKey(target.session.peerEncryptionPubKey);
  if (!peerKey) {
    return deliveryFailure({
      category: 'Contradiction',
      code: 'ROUTE_DIRECT_SESSION_KEY_MISSING',
      message: `Authenticated direct session has no peer encryption key: ${target.targetKey}`,
      terminal: true,
    });
  }
  const sendFailed = (category: 'Contradiction' | 'TransientRace', message: string): DeliveryResult =>
    deliveryFailure({ category, code: 'ROUTE_DIRECT_SEND_FAILED', message, terminal: true });
  // Verify socket is open BEFORE allocating encSeq or encrypting under sessionKeys.
  if (!isSocketOpen(target.session.ws)) {
    forgetIfDisconnected(context, target.session.ws);
    return deliveryDeferred({ outcome: 'deferred', code: 'ROUTE_DIRECT_SOCKET_NOT_OPEN' });
  }
  let msg: RuntimeWsMessage;
  const sessionKeys = target.session.sessionKeys;
  // Advance outboundEncSeq immediately before encrypting so the (key, seq)
  // pair can never be reused even if encrypt or send fails.
  const encSeq = sessionKeys ? target.session.outboundEncSeq + 1 : undefined;
  if (encSeq !== undefined) target.session.outboundEncSeq = encSeq;
  let encryptedPayload: Uint8Array;
  if (sessionKeys && encSeq !== undefined) {
    try {
      encryptedPayload = timeOp('socket.directServer.out.encrypt', () =>
        encryptSessionPayload(envelope, sessionKeys.s2c, encSeq),
      );
    } catch (error) {
      closePeerSession(context, target.session, 1011, 'session-encrypt-failed');
      return sendFailed('Contradiction', error instanceof Error ? error.message : String(error));
    }
  } else {
    const signedUnkeyedEnvelope = envelope.sourceSignature
      ? envelope
      : context.options.signEnvelope?.(target.targetKey, envelope);
    if (!signedUnkeyedEnvelope?.sourceSignature) {
      return sendFailed('Contradiction', 'DIRECT_UNKEYED_ENVELOPE_UNSIGNED');
    }
    try {
      encryptedPayload = encryptPayload(signedUnkeyedEnvelope, hexToPubKey(peerKey));
    } catch (error) {
      // Unkeyed session encryption relies on the peer-supplied X25519 key. A low-order or
      // malformed key belongs to that peer session: close and retain outbox rather
      // than halting the Hub.
      directWsLog.warn('entity_inputs.peer_encryption_key_invalid', {
        targetRuntimeId: target.targetKey,
        error: error instanceof Error ? error.message : String(error),
      });
      closePeerSession(context, target.session, 4003, 'invalid-encryption-pubkey');
      return deliveryDeferred({ outcome: 'deferred', code: 'ROUTE_DIRECT_PEER_KEY_INVALID' });
    }
  }
  let signedFrame: RuntimeWsMessage;
  try {
    countEntityInputEnvelopeKinds('socket.directServer.out', envelope, {
      fromRuntimeId: context.serverRuntimeId,
      toRuntimeId: target.targetKey,
    });
    msg = {
      type: 'entity_inputs',
      id: makeMessageId(),
      from: context.serverRuntimeId,
      fromEncryptionPubKey: pubKeyToHex(context.keyPair.publicKey),
      to: target.targetKey,
      timestamp: typeof ingressTimestamp === 'number' && Number.isFinite(ingressTimestamp)
        ? ingressTimestamp
        : Date.now(),
      payload: encryptedPayload,
      ...(encSeq !== undefined ? { encSeq } : {}),
      encrypted: true,
      ...(envelope.entityInputs.length === 1 && envelope.entityInputs[0]
        ? { entityId: envelope.entityInputs[0].entityId }
        : {}),
      txs: envelope.entityInputs.reduce((count, input) => count + (input.entityTxs?.length ?? 0), 0),
    };
    signedFrame = signSessionFrame(context, target.session, msg);
  } catch (error) {
    if (sessionKeys) closePeerSession(context, target.session, 1011, 'session-send-failed');
    return sendFailed('Contradiction', error instanceof Error ? error.message : String(error));
  }
  const attempt = trySend(target.session.ws, signedFrame);
  if (attempt.sent) {
    rememberOutstandingOutput(target.session, String(msg.id));
  } else if (sessionKeys) {
    // Never reuse (key, encSeq) or leave a sequence gap on an open keyed session.
    closePeerSession(context, target.session, 1011, 'session-send-failed');
  } else {
    forgetIfDisconnected(context, target.session.ws);
  }
  noteSendOutcome(target.session, attempt);
  directWsLog.debug('entity_inputs.send_attempt', {
    id: msg.id,
    to: targetRuntimeId,
    encSeq: msg.encSeq ?? null,
    entities: envelope.entityInputs.length,
    sent: attempt.sent,
    backpressured: attempt.sent ? attempt.backpressured : false,
  });
  if (attempt.sent) return deliveryAccepted('ROUTE_DIRECT_DELIVERED');
  // A dropped or throwing send is the peer's socket state (backpressure, a
  // closing socket), not a local contradiction: callers retain, never halt.
  return sendFailed('TransientRace', attempt.error ?? 'WebSocket send returned dropped');
};


const handleHandshake = async (
  context: DirectRuntimeWsContext,
  ws: DirectWebSocket,
  session: DirectWsSession,
  msg: RuntimeWsMessage,
): Promise<boolean> => {
  if (session.handshakeDone) return false;
  const refuse = (error: string): true => {
    trySend(ws, { type: 'error', error });
    ws.close();
    return true;
  };
  if (msg.type !== 'hello' || typeof msg.from !== 'string') {
    return refuse(`Handshake required: send hello with runtimeId (got type=${String(msg.type || 'missing')})`);
  }
  const normalizedFrom = normalizeRuntimeId(msg.from);
  if (!normalizedFrom || normalizedFrom === context.serverRuntimeId) {
    return refuse(normalizedFrom
      ? 'Direct runtime websocket only accepts inter-runtime peers'
      : 'Invalid runtimeId in hello');
  }
  const peerKey = normalizeEncryptionPubKey(msg.fromEncryptionPubKey);
  let validPeerKey = Boolean(peerKey);
  if (peerKey) {
    try {
      x25519SharedSecret(context.keyPair.privateKey, hexToPubKey(peerKey));
    } catch {
      validPeerKey = false;
    }
  }
  if (!peerKey || !validPeerKey) {
    trySend(ws, { type: 'error', error: 'Invalid fromEncryptionPubKey' });
    closePeerSession(context, session, 4003, 'invalid-encryption-pubkey');
    return true;
  }
  const binding = context.helloChallenges.consume(ws, {
    challenge: msg.auth?.nonce,
    audience: msg.audience,
  });
  const peerSessionPubKey = msg.sessionPubKey === undefined ? undefined : normalizeEncryptionPubKey(msg.sessionPubKey);
  if (peerSessionPubKey === null) return refuse('Invalid sessionPubKey');
  const authError = binding
    ? verifyHelloAuth(
        normalizedFrom,
        peerKey,
        msg.auth,
        context.options.helloSkewMs ?? DEFAULT_HELLO_SKEW_MS,
        binding.audience,
        peerSessionPubKey,
      )
    : 'Hello challenge missing, expired, or already consumed';
  if (!binding || authError) return refuse(authError || 'Hello challenge missing, expired, or already consumed');
  const peers = context.sessionsByRuntime.size;
  const hub = context.options.hub;
  if (hub && (peers >= MAX_PEERS ||
    ((peers >= MAX_PEERS * 0.8 || hub.underPressure()) && !hub.hasAccount(normalizedFrom)))) {
    forgetSession(context, ws);
    ws.close(1013, 'hub-busy');
    return true;
  }
  session.authAudience = binding.audience;
  session.authNonce = binding.challenge;
  session.lastAuthTimestamp = 0;
  session.outboundAuthTimestamp = 0;
  session.outboundEncSeq = 0;
  session.inboundEncSeq = 0;
  session.outstandingOutputIds.clear();
  session.peerEncryptionPubKey = peerKey;
  clearSessionKeys(session);
  let ackSessionPubKey: string | undefined;
  if (peerSessionPubKey) {
    // Peer offered an ephemeral key bound by its hello signature: answer with
    // our own (bound by the signed hello_ack) and switch the session to
    // HKDF-derived direction keys (HMAC frames, counter-nonce AEAD payloads).
    const ephemeral = generateEphemeralKeyPair();
    let shared: Uint8Array | null = null;
    try {
      shared = x25519SharedSecret(ephemeral.privateKey, hexToPubKey(peerSessionPubKey));
      session.sessionKeys = deriveRuntimeWsSessionKeys(shared, binding.challenge, binding.audience);
      ackSessionPubKey = pubKeyToHex(ephemeral.publicKey);
    } catch {
      send(ws, { type: 'error', error: 'Invalid sessionPubKey' });
      closePeerSession(context, session, 4003, 'invalid-session-pubkey');
      return true;
    } finally {
      ephemeral.privateKey.fill(0);
      shared?.fill(0);
    }
  }
  if (!rememberRuntimeSession(context, session, normalizedFrom)) {
    sendSession(context, session, {
      type: 'error',
      error: `DIRECT_DUPLICATE_RUNTIME_SESSION:${normalizedFrom}`,
    });
    forgetSession(context, ws);
    ws.close(4009, 'duplicate-runtime');
    return true;
  }
  sendSession(context, session, {
    type: 'hello_ack',
    from: context.serverRuntimeId,
    fromEncryptionPubKey: pubKeyToHex(context.keyPair.publicKey),
    to: normalizedFrom,
    ...(ackSessionPubKey ? { sessionPubKey: ackSessionPubKey } : {}),
  });
  publishReadiness(context, session);
  // Both directions of a fresh direct session need the same signed directory
  // snapshot. A restarted peer has no RAM profile cache even when its restored
  // Account is funded and no new financial envelope happens to be sent to it.
  const nonce = session.authNonce;
  const profiles = await context.options.getLocalProfiles?.();
  if (profiles?.length && session.authNonce === nonce && isSocketOpen(ws) &&
      context.sessionsByRuntime.get(normalizedFrom) === session) {
    sendSession(context, session, {
      type: 'gossip_announce', id: makeMessageId(), from: context.serverRuntimeId,
      to: normalizedFrom, timestamp: Date.now(), payload: { profiles, jurisdictions: [] },
    });
  }
  return true;
};

const sessionRuntimeId = (session: DirectWsSession): string =>
  normalizeRuntimeId(session.runtimeId || '');

const rejectDirectMessage = (
  context: DirectRuntimeWsContext,
  session: DirectWsSession,
  msg: RuntimeWsMessage,
  error: string,
): void => {
  const to = sessionRuntimeId(session);
  sendSession(context, session, {
    type: 'error',
    id: makeMessageId(),
    error,
    ...(msg.id ? { inReplyTo: msg.id } : {}),
    ...(to ? { to } : {}),
  });
};

const validateMessageRoute = (
  context: DirectRuntimeWsContext,
  session: DirectWsSession,
  msg: RuntimeWsMessage,
  prefix: string,
): string | null => {
  const fromRuntimeId = sessionRuntimeId(session);
  if (!fromRuntimeId) {
    rejectDirectMessage(context, session, msg, 'Missing source runtimeId');
    return null;
  }
  if (msg.from && normalizeRuntimeId(msg.from) !== fromRuntimeId) {
    rejectDirectMessage(context, session, msg, `${prefix} source runtimeId mismatch`);
    return null;
  }
  if (normalizeRuntimeId(msg.to || '') !== context.serverRuntimeId) {
    rejectDirectMessage(context, session, msg, `${prefix} target runtimeId mismatch`);
    return null;
  }
  return fromRuntimeId;
};

const handleRecoveryRequest = async (
  context: DirectRuntimeWsContext,
  session: DirectWsSession,
  msg: RuntimeWsMessage,
): Promise<boolean> => {
  if (msg.type !== 'recovery_bundle_request') return false;
  const fromRuntimeId = sessionRuntimeId(session);
  if (!fromRuntimeId) {
    sendSession(context, session, { type: 'error', error: 'Missing source runtimeId' });
    return true;
  }
  const respond = (body: { payload: unknown } | { error: string }): void =>
    sendRecoveryBundleResponse(context, session, fromRuntimeId, msg.id, body);
  if (msg.from && normalizeRuntimeId(msg.from) !== fromRuntimeId) {
    respond({ error: 'Direct source runtimeId mismatch' });
    return true;
  }
  if (normalizeRuntimeId(msg.to || '') !== context.serverRuntimeId) {
    respond({ error: 'Direct target runtimeId mismatch' });
    return true;
  }
  const lookupKey = readRecoveryLookupKey(msg.payload);
  if (!lookupKey) {
    respond({ error: 'Recovery lookupKey is required' });
    return true;
  }
  if (!context.options.onRecoveryBundleRequest) {
    respond({ error: 'Direct recovery bundle reads unavailable' });
    return true;
  }
  try {
    respond({ payload: await context.options.onRecoveryBundleRequest(fromRuntimeId, lookupKey) });
  } catch (error) {
    respond({ error: `Recovery bundle request failed: ${(error as Error).message}` });
  }
  return true;
};

const handleGossipAnnounce = async (
  context: DirectRuntimeWsContext,
  session: DirectWsSession,
  msg: RuntimeWsMessage,
): Promise<boolean> => {
  if (msg.type !== 'gossip_announce') return false;
  if (!consumeToken(session.gossipBudget)) {
    rejectDirectMessage(context, session, msg, 'Direct gossip announce rate limit exceeded');
    return true;
  }
  const fromRuntimeId = validateMessageRoute(context, session, msg, 'Direct gossip announce');
  if (!fromRuntimeId) return true;
  if (!context.options.onGossipAnnounce) {
    rejectDirectMessage(context, session, msg, 'Direct gossip announce unavailable');
    return true;
  }
  try {
    await context.options.onGossipAnnounce(fromRuntimeId, msg.payload);
  } catch (error) {
    rejectDirectMessage(
      context,
      session,
      msg,
      `Direct gossip announce failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return true;
};


const handleEntityInputs = async (
  context: DirectRuntimeWsContext,
  session: DirectWsSession,
  msg: RuntimeWsMessage,
): Promise<void> => {
  if (msg.type !== 'entity_inputs') {
    rejectDirectMessage(context, session, msg, 'Unsupported direct ws message type');
    return;
  }
  if (!msg.encrypted || !(msg.payload instanceof Uint8Array)) {
    rejectDirectMessage(context, session, msg, 'Direct entity_inputs must be encrypted');
    return;
  }
  const fromRuntimeId = validateMessageRoute(context, session, msg, 'Direct');
  if (!fromRuntimeId) return;
  const sessionKeys = session.sessionKeys;
  if (sessionKeys) {
    // Same rule as the Rust transport (`enc-seq-order`): every keyed frame
    // consumes exactly the next counter nonce, starting at 1. A gap, a replay
    // or a zero is peer misbehaviour and ends this session; the counter tracks
    // the wire order even when the payload below is rejected, so a readiness
    // race cannot desynchronise an honest peer.
    if (msg.encSeq !== session.inboundEncSeq + 1) {
      directWsLog.error('entity_inputs.enc_seq_order', {
        id: msg.id,
        from: fromRuntimeId,
        encSeq: msg.encSeq ?? null,
        expected: session.inboundEncSeq + 1,
      });
      closePeerSession(context, session, 4006, 'enc-seq-order');
      return;
    }
    session.inboundEncSeq += 1;
  }
  if (!context.localReady) {
    rejectDirectMessage(context, session, msg, 'DIRECT_RECIPIENT_NOT_READY');
    return;
  }
  let envelope: RuntimeEntityInputsEnvelope | undefined;
  try {
    const decodePerfStartUs = nowMicros();
    const decryptAt = OP_COUNTERS_ENABLED ? getPerfMs() : 0;
    const plaintext = sessionKeys && msg.encSeq !== undefined
      ? decryptSessionPayload(msg.payload, sessionKeys.c2s, msg.encSeq)
      : decryptPayload(msg.payload, context.keyPair.privateKey);
    const decodeAt = OP_COUNTERS_ENABLED ? getPerfMs() : 0;
    envelope = decodeRuntimeEntityInputsEnvelope(plaintext);
    recordPerfUs('decode', nowMicros() - decodePerfStartUs);
    if (OP_COUNTERS_ENABLED) {
      countOp('socket.directServer.in.decrypt', msg.payload.byteLength, Math.round((decodeAt - decryptAt) * 1_000));
      countOp('socket.directServer.in.decodeEnvelope', 0, Math.round((getPerfMs() - decodeAt) * 1_000));
    }
    countEntityInputEnvelopeKinds('socket.directServer.in', envelope, {
      fromRuntimeId,
      toRuntimeId: context.serverRuntimeId,
    });
    directWsLog.debug('entity_inputs.received', {
      id: msg.id,
      from: fromRuntimeId,
      encSeq: msg.encSeq ?? null,
      entities: envelope.entityInputs.length,
    });
    traceAccountDeliveryHop('direct-decoded', envelope, {
      runtimeId: context.serverRuntimeId,
      peerRuntimeId: fromRuntimeId,
      messageId: msg.id,
      encSeq: msg.encSeq ?? null,
    });
    const admitAt = OP_COUNTERS_ENABLED ? getPerfMs() : 0;
    await context.options.onEntityInputs(
      fromRuntimeId,
      envelope,
      typeof msg.timestamp === 'number' ? msg.timestamp : undefined,
      Boolean(sessionKeys && msg.encSeq !== undefined),
      msg.payload.byteLength,
    );
    countOp('socket.directServer.in.onEntityInputs', 0, OP_COUNTERS_ENABLED ? Math.round((getPerfMs() - admitAt) * 1_000) : 0);
    traceAccountDeliveryHop('direct-admitted', envelope, {
      runtimeId: context.serverRuntimeId,
      peerRuntimeId: fromRuntimeId,
      messageId: msg.id,
    });
  } catch (error) {
    const message = (error instanceof Error ? error.message : String(error)).slice(0, MAX_REFUSAL_REASON_LENGTH);
    directWsLog.warn('entity_inputs.receive_failed', {
      id: msg.id,
      from: fromRuntimeId,
      encSeq: msg.encSeq ?? null,
      error: message,
    });
    context.options.onDeliveryFailure?.({
      direction: 'inbound',
      peerRuntimeId: fromRuntimeId,
      messageId: String(msg.id || ''),
      error: message,
      ...(envelope ? { envelope: summarizeEntityInputsEnvelope(envelope) } : {}),
    });
    rejectDirectMessage(
      context,
      session,
      msg,
      `Direct delivery failed: ${message}`,
    );
  }
};

const handlePeerDeliveryFailure = (
  context: DirectRuntimeWsContext,
  session: DirectWsSession,
  msg: RuntimeWsMessage,
): boolean => {
  if (msg.type !== 'error' || typeof msg.inReplyTo !== 'string') return false;
  const fromRuntimeId = validateMessageRoute(context, session, msg, 'Direct error');
  if (!fromRuntimeId) return true;
  // Only an output this session actually carried can be rejected by the peer.
  // Any other correlation id is a forged negative signal: it says nothing
  // about a committed output, so it never reaches the delivery-failure owner.
  if (!session.outstandingOutputIds.delete(msg.inReplyTo)) {
    directWsLog.error('peer_error.uncorrelated', {
      id: msg.id,
      from: fromRuntimeId,
      inReplyTo: msg.inReplyTo,
      error: String(msg.error || ''),
    });
    closePeerSession(context, session, 4004, 'uncorrelated-peer-error');
    return true;
  }
  context.options.onDeliveryFailure?.({
    direction: 'outbound',
    peerRuntimeId: fromRuntimeId,
    messageId: msg.inReplyTo,
    error: String(msg.error || 'Unknown peer delivery failure'),
  });
  return true;
};

const handleDirectMessage = async (
  context: DirectRuntimeWsContext,
  ws: DirectWebSocket,
  session: DirectWsSession,
  raw: string | Buffer | ArrayBuffer,
): Promise<void> => {
  if (session.terminated) return;
  if (!session.handshakeDone && context.sessions.get(ws) !== session) return;
  // A replacement hello may close the old socket while already-authenticated
  // frames are queued in Bun. They remain valid Runtime-authorized input and
  // must be drained through normal replay fences. Returning here used to erase
  // committed Account ACKs without either admission or a negative signal.
  let msg: RuntimeWsMessage;
  const receivedAt = OP_COUNTERS_ENABLED ? getPerfMs() : 0;
  try {
    msg = deserializeWsMessage(raw, { authenticated: session.handshakeDone });
    const wireBytes = typeof raw === 'string' ? raw.length : raw.byteLength;
    countOp(`socket.directServer.in.${msg.type}`, wireBytes);
    countOp('socket.directServer.in.deserialize', wireBytes, OP_COUNTERS_ENABLED ? Math.round((getPerfMs() - receivedAt) * 1_000) : 0);
    recordOpEvent('socket.directServer.in.wire', {
      type: msg.type,
      fromRuntimeId: String(msg.from ?? ''),
      toRuntimeId: String(msg.to ?? ''),
      bytes: wireBytes,
    });
  } catch (error) {
    directWsLog.warn('wire_message.deserialize_failed', {
      bytes: typeof raw === 'string' ? raw.length : raw.byteLength,
      error: error instanceof Error ? error.message : String(error),
    });
    send(ws, { type: 'error', error: `Invalid wire message: ${(error as Error).message}` });
    // Like the relay: an open session could repeat this at the full frame rate, one log line each.
    closePeerSession(context, session, 4002, 'invalid-wire-message');
    return;
  }
  if (await handleHandshake(context, ws, session, msg)) return;
  const verifyAt = OP_COUNTERS_ENABLED ? getPerfMs() : 0;
  const peerKey = normalizeEncryptionPubKey(msg.fromEncryptionPubKey);
  const verifiedError = peerKey !== session.peerEncryptionPubKey
    ? 'Direct session encryption key mismatch'
    : verifyRuntimeWsFrameAuth(
        sessionRuntimeId(session),
        msg,
        msg.auth,
        session.authAudience || '',
        session.authNonce || '',
        session.lastAuthTimestamp,
        session.sessionKeys?.c2s,
      );
  countOp('socket.directServer.in.verifyAuth', 0, OP_COUNTERS_ENABLED ? Math.round((getPerfMs() - verifyAt) * 1_000) : 0);
  if (verifiedError || !msg.auth) {
    rejectDirectMessage(context, session, msg, verifiedError || 'Direct session authentication missing');
    closePeerSession(context, session, 4003, 'session-auth-invalid');
    return;
  }
  session.lastAuthTimestamp = msg.auth.timestamp;
  if (msg.type === 'delivery_ready') {
    if (!validateMessageRoute(context, session, msg, 'Direct readiness')) return;
    // Readiness belongs to this hello challenge and its authenticated sequence.
    // A prior socket's announcement cannot authorize delivery on this session.
    updatePeerReady(context, session, msg.payload === true);
    return;
  }
  if (msg.type === 'ping') {
    session.lastSeen = Date.now();
    sendSession(context, session, { type: 'pong', inReplyTo: msg.id || makeMessageId() });
    return;
  }
  if (msg.type === 'hello' || msg.type === 'debug_event') return;
  session.lastSeen = Date.now();
  if (handlePeerDeliveryFailure(context, session, msg)) return;
  if (await handleGossipAnnounce(context, session, msg)) return;
  if (await handleRecoveryRequest(context, session, msg)) return;
  const inputsAt = OP_COUNTERS_ENABLED ? getPerfMs() : 0;
  await handleEntityInputs(context, session, msg);
  countOp('socket.directServer.in.handleEntityInputs', 0, OP_COUNTERS_ENABLED ? Math.round((getPerfMs() - inputsAt) * 1_000) : 0);
};

const enqueueDirectMessage = (
  context: DirectRuntimeWsContext,
  ws: DirectWebSocket,
  raw: string | Buffer | ArrayBuffer,
): Promise<void> => {
  const session = context.sessions.get(ws);
  if (!session || session.terminated || session.busyClosing) return Promise.resolve();
  if (
    !session.handshakeDone
    && (typeof raw === 'string'
      ? raw.length > MAX_WS_PREAUTH_MESSAGE_BYTES || Buffer.byteLength(raw) > MAX_WS_PREAUTH_MESSAGE_BYTES
      : raw.byteLength > MAX_WS_PREAUTH_MESSAGE_BYTES)
  ) {
    directWsLog.warn('wire_message.preauth_oversize', {
      runtimeId: session.runtimeId ?? null,
      maxPreauthBytes: MAX_WS_PREAUTH_MESSAGE_BYTES,
    });
    closePeerSession(context, session, 4008, 'preauth-message-too-large');
    return Promise.resolve();
  }
  const frameBytes = typeof raw === 'string' ? Buffer.byteLength(raw) : raw.byteLength;
  const full = session.pendingInboundCount >= MAX_PENDING_INBOUND_FRAMES ||
    (session.pendingInboundCount > 0 && session.pendingInboundBytes + frameBytes > MAX_PENDING_INBOUND_BYTES);
  if (full && !context.admitFrame) {
    directWsLog.error('wire_message.inbound_queue_overflow', {
      runtimeId: session.runtimeId ?? null,
      pending: session.pendingInboundCount,
      maxPending: MAX_PENDING_INBOUND_FRAMES,
      pendingBytes: session.pendingInboundBytes,
      frameBytes,
      maxPendingBytes: MAX_PENDING_INBOUND_BYTES,
    });
    closePeerSession(context, session, 4008, 'inbound-queue-overflow');
    return Promise.resolve();
  }
  // Charge before decoding. A busy close must still drain earlier authenticated
  // frames, so it deliberately does not set session.terminated.
  const slot = context.admitFrame && !full && consumeToken(session.frameBudget)
    ? context.admitFrame(session.runtimeId, frameBytes)
    : null;
  if (context.admitFrame && !slot) {
    session.busyClosing = true;
    countOp('socket.directServer.close.hub-busy');
    if (!session.handshakeDone) forgetSession(context, ws);
    ws.close(1013, 'hub-busy');
    return Promise.resolve();
  }
  session.pendingInboundCount += 1;
  session.pendingInboundBytes += frameBytes;
  const next = session.inboundQueue
    .then(() => handleDirectMessage(context, ws, session, raw))
    .catch(error => {
      const message = error instanceof Error ? error.message : String(error);
      directWsLog.error('wire_message.unhandled_failure', {
        runtimeId: session.runtimeId ?? null,
        bytes: frameBytes,
        error: message,
      });
      context.options.onDeliveryFailure?.({
        direction: 'inbound',
        peerRuntimeId: sessionRuntimeId(session),
        messageId: '',
        error: `DIRECT_UNHANDLED_MESSAGE_FAILURE:${message}`,
      });
      closePeerSession(context, session, 1011, 'direct-message-failure');
    })
    .finally(() => {
      slot?.release(frameBytes);
      session.pendingInboundCount = Math.max(0, session.pendingInboundCount - 1);
      session.pendingInboundBytes = Math.max(0, session.pendingInboundBytes - frameBytes);
      if (session.pendingInboundCount === 0 && (session.keysPendingClear || session.terminated)) {
        clearSessionKeys(session);
      }
    });
  session.inboundQueue = next;
  return next;
};

const upgradeDirectRuntimeSocket = (
  context: DirectRuntimeWsContext,
  options: DirectRuntimeWsOptions,
  request: Request,
  serverRef: DirectUpgradeServer,
): DirectUpgradeDecision => {
  const url = new URL(request.url);
  if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket' || url.pathname !== context.routePath) {
    return { handled: false };
  }
  const clientIp = resolveRequestClientIp(request, serverRef.requestIP?.(request)?.address);
  const pendingCount = clientIp ? (context.pendingHellosByIp.get(clientIp) ?? 0) : 0;
  if (options.hub && (
    context.sessions.size - context.sessionsByRuntime.size >= MAX_HELLOS ||
    context.sessionsByRuntime.size >= MAX_PEERS ||
    (clientIp && pendingCount >= MAX_PENDING_HELLOS_PER_IP)
  )) {
    return { handled: true, response: new Response('Hub busy', { status: 503, headers: { 'Retry-After': '1' } }) };
  }
  // Reserve synchronously before upgrade() to close the fetch->open TOCTOU window.
  if (clientIp) {
    context.pendingHellosByIp.set(clientIp, pendingCount + 1);
  }
  let upgraded = false;
  try {
    upgraded = serverRef.upgrade(request, {
      data: clientIp ? { type: 'direct-runtime', clientIp } : { type: 'direct-runtime' },
    });
  } finally {
    if (!upgraded && clientIp) {
      const next = (context.pendingHellosByIp.get(clientIp) ?? 1) - 1;
      if (next <= 0) context.pendingHellosByIp.delete(clientIp);
      else context.pendingHellosByIp.set(clientIp, next);
    }
  }
  return upgraded
    ? { handled: true }
    : { handled: true, response: new Response('WebSocket upgrade failed', { status: 400 }) };
};

export const createDirectRuntimeWsRoute = (options: DirectRuntimeWsOptions) => {
  const serverRuntimeId = normalizeRuntimeId(options.runtimeId);
  if (!serverRuntimeId || !isRuntimeId(serverRuntimeId)) {
    throw new Error(`DIRECT_RUNTIME_WS_INVALID_RUNTIME_ID: ${String(options.runtimeId || '')}`);
  }
  if (deriveSignerAddressSync(options.runtimeSeed, '1').toLowerCase() !== serverRuntimeId) {
    throw new Error('DIRECT_RUNTIME_WS_SIGNING_KEY_MISMATCH');
  }
  const maxPayloadLength = resolveRuntimeWsMaxMessageBytes();
  const context: DirectRuntimeWsContext = {
    options,
    routePath: options.path || '/ws',
    serverRuntimeId,
    keyPair: deriveEncryptionKeyPair(options.runtimeSeed),
    sessions: new Map(),
    sessionsByRuntime: new Map(),
    pendingHellosByIp: new Map(),
    helloChallenges: createHelloChallengeRegistry(),
    admitFrame: options.hub ? createDirectAdmission(maxPayloadLength, options.hub.hasAccount) : null,
    localReady: false,
    readinessListeners: new Set(),
  };
  return {
    path: context.routePath,
    setReady: (ready: boolean): void => {
      if (typeof ready !== 'boolean') throw new Error('DIRECT_READINESS_INVALID');
      const changed = context.localReady !== ready;
      context.localReady = ready;
      for (const session of [...context.sessionsByRuntime.values()]) {
        if (changed || session.pendingReadiness) publishReadiness(context, session);
      }
    },
    canDeliver: (runtimeId: string): boolean => {
      const session = context.sessionsByRuntime.get(normalizeRuntimeId(runtimeId));
      return Boolean(session?.handshakeDone && session.peerReady && isSocketOpen(session.ws));
    },
    onDeliveryReadyChange: (listener: (runtimeId: string, ready: boolean) => void): (() => void) => {
      context.readinessListeners.add(listener);
      return () => { context.readinessListeners.delete(listener); };
    },
    hasOpenSession: (runtimeId: string): boolean => {
      const targetRuntimeId = normalizeRuntimeId(runtimeId);
      if (!targetRuntimeId) return false;
      const session = context.sessionsByRuntime.get(targetRuntimeId);
      return Boolean(session?.handshakeDone && isSocketOpen(session.ws));
    },
    /** Reject-policy hook: close one peer session without touching the Runtime. */
    closeSession: (runtimeId: string, code: number, reason: string): boolean => {
      const session = context.sessionsByRuntime.get(normalizeRuntimeId(runtimeId));
      if (!session) return false;
      closePeerSession(context, session, code, reason);
      return true;
    },
    getSessionState: (): DirectRuntimeSessionState[] =>
      Array.from(context.sessionsByRuntime.values())
        .map(session => ({
          runtimeId: session.runtimeId || '',
          open: isSocketOpen(session.ws),
          ready: session.peerReady && isSocketOpen(session.ws),
          lastSeen: session.lastSeen,
          consecutiveBackpressuredSends: session.consecutiveBackpressuredSends,
          backpressureAgeMs: session.backpressureStartedAt === 0
            ? 0
            : Math.max(0, Date.now() - session.backpressureStartedAt),
          bufferedAmount: session.ws.getBufferedAmount?.() ?? null,
        }))
        .filter(session => session.runtimeId.length > 0)
        .sort((left, right) => compareCanonicalText(left.runtimeId, right.runtimeId)),
    sendEntityInputsDelivery: (
      targetRuntimeId: string,
      envelope: RuntimeEntityInputsEnvelope,
      ingressTimestamp?: number,
    ): DeliveryResult => sendEntityInputsDelivery(context, targetRuntimeId, envelope, ingressTimestamp),
    maybeUpgrade: (request: Request, serverRef: DirectUpgradeServer): DirectUpgradeDecision =>
      upgradeDirectRuntimeSocket(context, options, request, serverRef),
    websocket: {
      maxPayloadLength,
      open(ws: DirectWebSocket): void {
        const session = ensureSession(context, ws);
        const clientIp = ws.data?.clientIp;
        if (clientIp) {
          session.pendingClientIp = clientIp;
        }
        session.helloTimer = setTimeout(() => {
          forgetSession(context, ws);
          ws.close(1013, 'hello-timeout');
        }, 10_000);
        context.helloChallenges.issue(ws, directRuntimeWsAudience(context.serverRuntimeId));
      },
      message: (ws: DirectWebSocket, raw: string | Buffer | ArrayBuffer): Promise<void> =>
        enqueueDirectMessage(context, ws, raw),
      /** Every server of this route passes its pongs here, or a live first session would end after a refusal. */
      pong(ws: DirectWebSocket): void {
        const session = context.sessions.get(ws);
        if (session) settleSessionProbe(session);
      },
      drain(ws: DirectWebSocket): void {
        const session = context.sessions.get(ws);
        if (!session) return;
        resetBackpressure(session);
        if (session.pendingReadiness && session.handshakeDone && isSocketOpen(ws)) {
          publishReadiness(context, session);
        }
      },
      close(ws: DirectWebSocket, code = 0, reasonRaw: string | Buffer = ''): void {
        const session = context.sessions.get(ws);
        const runtimeId = session ? sessionRuntimeId(session) : '';
        if (runtimeId) {
          const reason = Buffer.isBuffer(reasonRaw) ? reasonRaw.toString('utf8') : String(reasonRaw || '');
          const close = {
            runtimeId,
            code,
            reason,
            bufferedAmount: ws.getBufferedAmount?.() ?? null,
          };
          const clean = isCleanDirectRuntimeSessionClose(close);
          const undelivered = hasUndeliveredDirectRuntimeSessionBytes(close);
          countOp(`socket.directServer.close.${clean ? 'clean' : 'abnormal'}`);
          directWsLog[clean ? 'info' : undelivered ? 'error' : 'warn']('session.closed', close);
          context.options.onSessionClose?.({
            peerRuntimeId: runtimeId,
            code,
            reason,
            bufferedAmount: close.bufferedAmount,
          });
        }
        forgetSession(context, ws);
      },
    },
  };
};
