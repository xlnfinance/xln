import { browserRelayTransport } from './p2p-endpoints';
import { CodedError } from '../../../protocol/errors/coded-error';
import { haltRuntimeFailure, retryFailure } from '../../../protocol/errors/failure-taxonomy';
import type { RuntimeEntityInputsEnvelope } from '../../../runtime/types';
import {
  deriveRuntimeWsSessionKeys,
  deserializeWsMessage,
  hashHelloMessage,
  makeMessageId,
  MAX_OUTSTANDING_WS_OUTPUT_IDS,
  readRecoveryLookupKey,
  serializeWsMessage,
  type RuntimeWsMessage,
  type RuntimeWsSessionKeys,
} from './ws-protocol';
import { signDigest } from '../../../account/crypto';
import { countOp, recordOpEvent } from '../../../support/performance/op-counters';
import {
  decryptPayload,
  decryptSessionPayload,
  encryptPayload,
  encryptSessionPayload,
  generateEphemeralKeyPair,
  hexToPubKey,
  pubKeyToHex,
  x25519SharedSecret,
  type P2PKeyPair,
} from '../../../protocol/crypto/p2p-crypto';
import { asFailFastPayload, failfastAssert } from './failfast';
import { isRuntimeId, normalizeRuntimeId } from './auth/runtime-id';
import { createStructuredLogger } from '../../../support/logger';
import { decodeRuntimeEntityInputsEnvelope } from './auth/entity-input-envelope';
import { buildRuntimeWsSessionAuth, verifyRuntimeWsFrameAuth } from './auth/hello-auth';
import { safeStringify } from '../../../protocol/serialization';
import { traceAccountDeliveryHop } from '../../../support/performance/account-delivery-trace';

const wsLog = createStructuredLogger('runtime.wsClient');

// Separate interfaces for browser and Node.js WebSocket implementations
interface BrowserWebSocket {
  binaryType: string;
  readyState: number;
  send(data: string | ArrayBuffer | ArrayBufferView | Blob): void;
  close(): void;
  onopen: ((this: WebSocket, ev: Event) => void) | null;
  onmessage: ((this: WebSocket, ev: MessageEvent) => void) | null;
  onclose: ((this: WebSocket, ev: CloseEvent) => void) | null;
  onerror: ((this: WebSocket, ev: Event) => void) | null;
}

interface NodeWebSocket {
  binaryType?: string;
  readyState?: number;
  bufferedAmount?: number;
  send(data: string | Buffer | Uint8Array, cb?: (error?: Error) => void): void;
  close(): void;
  on(event: 'open', cb: () => void): void;
  on(event: 'message', cb: (data: Buffer) => void): void;
  on(event: 'close', cb: (code: number, reason: Buffer) => void): void;
  on(event: 'error', cb: (err: Error) => void): void;
}

type WebSocketLike = BrowserWebSocket | NodeWebSocket;

function isNodeWebSocket(ws: WebSocketLike): ws is NodeWebSocket {
  return 'on' in ws && typeof (ws as NodeWebSocket).on === 'function';
}

const readSocketReadyState = (ws: WebSocketLike): number => {
  const readyState = 'readyState' in ws && typeof ws.readyState === 'number' ? ws.readyState : undefined;
  if (readyState === undefined) throw new Error('WS_CLOSE_STATE_UNAVAILABLE');
  return readyState;
};

const waitForSocketClose = async (ws: WebSocketLike | null, timeoutMs = 1_000): Promise<void> => {
  if (!ws) return;
  if (readSocketReadyState(ws) === 3) return;

  await new Promise<void>((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const clearTimer = () => {
      if (timer === null) return;
      clearTimeout(timer);
      timer = null;
    };
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimer();
      resolve();
    };
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      clearTimer();
      reject(error);
    };
    timer = setTimeout(
      () => fail(new Error(`WS_CLOSE_TIMEOUT:${timeoutMs}:readyState=${readSocketReadyState(ws)}`)),
      timeoutMs,
    );

    if (isNodeWebSocket(ws)) {
      ws.on('close', finish);
      try {
        const readyState = readSocketReadyState(ws);
        if (readyState === 3) finish();
        else if (readyState !== 2) ws.close();
      } catch (error) {
        fail(error instanceof Error ? error : new Error(String(error)));
      }
      return;
    }

    const browserWs = ws as BrowserWebSocket;
    const prevOnClose = browserWs.onclose;
    browserWs.onclose = event => {
      try {
        prevOnClose?.call(browserWs as WebSocket, event);
      } finally {
        finish();
      }
    };
    try {
      const readyState = readSocketReadyState(browserWs);
      if (readyState === 3) finish();
      else if (readyState !== 2) browserWs.close();
    } catch (error) {
      fail(error instanceof Error ? error : new Error(String(error)));
    }
  });
};

export type RuntimeWsClientOptions = {
  url: string;
  runtimeId: string;
  signerId?: string;
  seed?: Uint8Array | string;
  /** Exact server-selected hello audience; direct peers use their runtime identity. */
  helloAudience: string;
  encryptionKeyPair?: { publicKey: Uint8Array; privateKey: Uint8Array }; // For E2E encryption
  getTargetEncryptionKey?: (runtimeId: string) => Uint8Array | null; // Lookup target's pubkey
  onPeerEncryptionKey?: (runtimeId: string, pubKeyHex: string) => void;
  onEntityInputs?: (
    from: string,
    envelope: RuntimeEntityInputsEnvelope,
    timestamp?: number,
    sessionAuthenticated?: boolean,
  ) => Promise<void> | void;
  /** Signs an envelope for sealed-box (relay) delivery; keyed sessions send unsigned. */
  signEnvelope?: (to: string, envelope: RuntimeEntityInputsEnvelope) => RuntimeEntityInputsEnvelope;
  onGossipRequest?: (from: string, payload: unknown) => Promise<void> | void;
  onGossipResponse?: (from: string, payload: unknown, inReplyTo?: string) => Promise<void> | void;
  onGossipAnnounce?: (from: string, payload: unknown) => Promise<void> | void;
  onRecoveryBundleRequest?: (from: string, lookupKey: string) => Promise<unknown> | unknown;
  onOpen?: () => void;
  onDeliveryReadyChange?: (ready: boolean) => void;
  onPeerDeliveryReady?: (peerRuntimeId: string, ready: boolean) => void;
  onError?: (error: Error) => void;
  /**
   * The authenticated direct peer violated the session protocol (rejected an
   * output we never sent, or broke the encSeq order). The client has already
   * closed that socket; the owner retires this client so the next dispatch
   * dials a fresh session. Never a Runtime fault: this is not `onError`.
   */
  onPeerSessionRejected?: (error: Error) => void;
};

const isBrowser = typeof window !== 'undefined' && typeof WebSocket !== 'undefined';
let nodeWebSocketConstructor: Promise<typeof import('ws')['default']> | null = null;

const loadNodeWebSocketConstructor = (): Promise<typeof import('ws')['default']> => {
  nodeWebSocketConstructor ??= import('ws').then(module => module.default);
  return nodeWebSocketConstructor;
};

const createWs = async (
  url: string,
  shouldCreate: () => boolean,
  onCreated: (socket: WebSocketLike) => void,
): Promise<WebSocketLike | null> => {
  if (!shouldCreate()) return null;
  if (isBrowser) {
    const xlnDesktop = 'xlnDesktop' in window ? window.xlnDesktop : undefined;
    const ws = new WebSocket(browserRelayTransport(url, window.location, xlnDesktop));
    ws.binaryType = 'arraybuffer';
    onCreated(ws as BrowserWebSocket);
    return ws as BrowserWebSocket;
  }
  const NodeWebSocket = await loadNodeWebSocketConstructor();
  if (!shouldCreate()) return null;
  const instance = new NodeWebSocket(url);
  onCreated(instance as NodeWebSocket);
  return instance as NodeWebSocket;
};

const DEFAULT_RECOVERY_BUNDLE_REQUEST_TIMEOUT_MS = 5_000;

type PendingRecoveryBundleRequest = {
  timer: ReturnType<typeof setTimeout>;
  resolve: (payload: unknown) => void;
  reject: (error: Error) => void;
};

export class RuntimeWsClient {
  private ws: WebSocketLike | null = null;
  private closed = false;
  private connecting = false;
  private lifecycleGeneration = 0;
  private connectPromise: Promise<void> | null = null;
  private closePromise: Promise<void> | null = null;
  private terminalCloseTimeoutMs = 1_000;
  private options: RuntimeWsClientOptions;
  private suppressNextClose = false;
  private helloSent = false;
  private helloAcknowledged = false;
  private localReady = false;
  private peerReady = false;
  private everAuthenticated = false;
  private helloAudience: string | null = null;
  private helloNonce: string | null = null;
  private directPeerEncryptionPubKey: string | null = null;
  private lastInboundAuthTimestamp = 0;
  private outboundAuthTimestamp = 0;
  /** Ephemeral X25519 offered in the direct hello; consumed on hello_ack. */
  private sessionEphemeral: P2PKeyPair | null = null;
  private sessionKeys: RuntimeWsSessionKeys | null = null;
  /** Last encSeq the socket accepted from us; advanced only after a successful write. */
  private outboundEncSeq = 0;
  /** Last encSeq accepted from the direct peer; the next frame must carry exactly +1. */
  private inboundEncSeq = 0;
  /** entity_inputs ids this client sent (mapped to target runtimeId) that a correlated `error` may reject. */
  private readonly outstandingEntityInputs = new Map<string, string>();
  private messageTimestamp = 0;
  private readonly encryptionPubKeyHex: string | null;
  private readonly pendingRecoveryBundleRequests = new Map<string, PendingRecoveryBundleRequest>();
  gossipCursor: number | undefined = undefined;

  constructor(options: RuntimeWsClientOptions) {
    failfastAssert(!!options.url, 'WS_INIT_URL_MISSING', 'RuntimeWsClient url is required');
    failfastAssert(!!options.runtimeId, 'WS_INIT_RUNTIME_MISSING', 'RuntimeWsClient runtimeId is required');
    failfastAssert(!!options.helloAudience, 'WS_INIT_AUDIENCE_MISSING', 'RuntimeWsClient audience is required');
    failfastAssert(
      isRuntimeId(options.runtimeId),
      'WS_INIT_RUNTIME_INVALID',
      'RuntimeWsClient runtimeId must be canonical 0x-prefixed 20-byte address',
      { runtimeId: options.runtimeId },
    );
    this.options = { ...options, runtimeId: normalizeRuntimeId(options.runtimeId) };
    this.encryptionPubKeyHex = options.encryptionKeyPair
      ? pubKeyToHex(options.encryptionKeyPair.publicKey)
      : null;
  }

  getUrl(): string {
    return this.options.url;
  }

  connect(): Promise<void> {
    if (this.closed) return Promise.reject(new Error('WS_CONNECT_AFTER_TERMINAL_CLOSE'));
    if (this.connectPromise) return this.connectPromise;
    if (this.isOpen()) return Promise.resolve();
    if (this.connecting) return Promise.resolve();
    this.connecting = true;
    this.helloSent = false;
    this.helloAcknowledged = false;
    this.updatePeerReady(false);
    this.helloAudience = null;
    this.helloNonce = null;
    this.directPeerEncryptionPubKey = null;
    this.lastInboundAuthTimestamp = 0;
    this.outboundAuthTimestamp = 0;
    this.sessionEphemeral = null;
    this.sessionKeys = null;
    this.outboundEncSeq = 0;
    this.inboundEncSeq = 0;
    this.outstandingEntityInputs.clear();
    this.suppressNextClose = false;
    const generation = ++this.lifecycleGeneration;
    const attempt = this.connectForGeneration(generation);
    let tracked: Promise<void>;
    tracked = attempt
      .catch(error => {
        if (this.lifecycleGeneration === generation) this.connecting = false;
        throw error;
      })
      .finally(() => {
        if (this.connectPromise === tracked) this.connectPromise = null;
      });
    this.connectPromise = tracked;
    return tracked;
  }

  private async connectForGeneration(generation: number): Promise<void> {
    if (this.ws) {
      const staleWs = this.ws;
      wsLog.debug('stale_socket.drain_start', {
        generation,
        readyState: readSocketReadyState(staleWs),
        runtimeId: this.options.runtimeId,
        url: this.options.url,
      });
      this.suppressNextClose = true;
      await waitForSocketClose(staleWs, this.terminalCloseTimeoutMs);
      if (this.ws === staleWs) this.ws = null;
    }
    if (this.closed || generation !== this.lifecycleGeneration) return;

    const isCurrent = () => !this.closed && generation === this.lifecycleGeneration;
    const socket = await createWs(this.options.url, isCurrent, created => {
      if (isCurrent()) this.ws = created;
    });
    if (!socket) return;
    wsLog.debug('socket.created', {
      generation,
      readyState: readSocketReadyState(socket),
      runtimeId: this.options.runtimeId,
      url: this.options.url,
    });
    if (this.closed || generation !== this.lifecycleGeneration) {
      if (this.ws === socket) return;
      try {
        await waitForSocketClose(socket, this.terminalCloseTimeoutMs);
      } catch (error) {
        if (!this.ws) this.ws = socket;
        throw error;
      }
      return;
    }
    if (this.ws !== socket) throw new Error('WS_CONNECT_SOCKET_OWNERSHIP_LOST');
    if (isNodeWebSocket(socket)) this.bindNodeSocket(socket, generation);
    else this.bindBrowserSocket(socket, generation);
  }

  private handleSocketOpen(generation: number): void {
    if (this.closed || generation !== this.lifecycleGeneration) return;
    wsLog.debug('connected', { runtimeId: this.options.runtimeId, url: this.options.url });
  }

  private handleSocketClose(generation: number, codeInput: number, reasonInput: string, wasClean?: boolean): void {
    if (generation !== this.lifecycleGeneration) return;
    const authenticated = this.helloAcknowledged || this.everAuthenticated;
    this.connecting = false;
    this.updatePeerReady(false);
    this.rejectPendingRecoveryBundleRequests(new Error('RECOVERY_REQUEST_SOCKET_CLOSED'));
    if (this.suppressNextClose) {
      this.suppressNextClose = false;
      return;
    }
    if (this.closed) return;
    const code = Number(codeInput || 0);
    const reason = String(reasonInput || '');
    const cleanSuffix = wasClean === undefined ? '' : ` clean=${wasClean ? 1 : 0}`;
    const summary =
      `WS_UNEXPECTED_CLOSE:runtime=${this.options.runtimeId}:url=${this.options.url}:` +
      `generation=${generation}:code=${code}:reason=${reason || 'n/a'}${cleanSuffix}:` +
      `helloAcknowledged=${this.helloAcknowledged ? 1 : 0}:readyState=${this.ws ? readSocketReadyState(this.ws) : -1}:` +
      `buffered=${Number(this.ws && isNodeWebSocket(this.ws) ? this.ws.bufferedAmount ?? 0 : 0)}`;
    this.helloAcknowledged = false;
    this.sessionKeys = null;
    this.inboundEncSeq = 0;
    this.outstandingEntityInputs.clear();
    if (!authenticated) {
      wsLog.warn('initial_connect.closed', { summary });
      return;
    }
    console.error(`[WS] ${summary}`);
    // Once authenticated, reconnecting can replace a socket while committed
    // Account ACK bytes are still in flight. Freeze the Runtime for audit.
    this.options.onError?.(new CodedError('WS_UNEXPECTED_CLOSE', summary));
  }

  private handleSocketError(generation: number, error: Error): void {
    if (this.closed || generation !== this.lifecycleGeneration) return;
    const authenticated = this.helloAcknowledged || this.everAuthenticated;
    this.connecting = false;
    this.updatePeerReady(false);
    const fatal = new Error(
      `WS_UNEXPECTED_ERROR:runtime=${this.options.runtimeId}:url=${this.options.url}:` +
      `generation=${generation}:helloAcknowledged=${this.helloAcknowledged ? 1 : 0}:` +
      `readyState=${this.ws ? readSocketReadyState(this.ws) : -1}:` +
      `buffered=${Number(this.ws && isNodeWebSocket(this.ws) ? this.ws.bufferedAmount ?? 0 : 0)}:` +
      `error=${error.message}`,
      { cause: error },
    );
    if (!authenticated) {
      wsLog.warn('initial_connect.error', { summary: fatal.message });
      return;
    }
    console.error(`[WS] ${fatal.message}`);
    this.options.onError?.(fatal);
  }

  private bindNodeSocket(socket: NodeWebSocket, generation: number): void {
    socket.on('open', () => this.handleSocketOpen(generation));
    socket.on('message', data => this.dispatchMessage(data, generation));
    socket.on('close', (code, reasonBuffer) => {
      wsLog.debug('socket.closed', {
        code,
        currentGeneration: this.lifecycleGeneration,
        generation,
        readyState: readSocketReadyState(socket),
        runtimeId: this.options.runtimeId,
        url: this.options.url,
      });
      const reason = Buffer.isBuffer(reasonBuffer) ? reasonBuffer.toString('utf8') : String(reasonBuffer || '');
      this.handleSocketClose(generation, code, reason);
    });
    socket.on('error', error => {
      wsLog.debug('socket.error', {
        currentGeneration: this.lifecycleGeneration,
        error: error.message,
        generation,
        readyState: readSocketReadyState(socket),
        runtimeId: this.options.runtimeId,
        url: this.options.url,
      });
      this.handleSocketError(generation, error);
    });
  }

  private bindBrowserSocket(socket: BrowserWebSocket, generation: number): void {
    socket.onopen = () => this.handleSocketOpen(generation);
    socket.onmessage = event => this.dispatchMessage(event.data, generation);
    socket.onclose = event => this.handleSocketClose(generation, event.code, event.reason, event.wasClean);
    socket.onerror = event => this.handleSocketError(generation, new Error(`WebSocket error: ${event.type}`));
  }

  private isDirectPeerSession(): boolean {
    return this.options.helloAudience.startsWith('xln-runtime:');
  }

  /**
   * Peer misbehaviour closes exactly this session. The close is deliberate,
   * so it is not reported as an unexpected transport close; the owner learns
   * about it once through `onPeerSessionRejected` and re-dials on demand.
   */
  private rejectPeerSession(code: string, details: Record<string, unknown>): void {
    wsLog.error('peer_session.rejected', { code, runtimeId: this.options.runtimeId, url: this.options.url, ...details });
    countOp(`socket.direct.peerSessionRejected.${code}`);
    this.helloAcknowledged = false;
    this.sessionKeys = null;
    this.inboundEncSeq = 0;
    this.outstandingEntityInputs.clear();
    this.updatePeerReady(false);
    this.rejectPendingRecoveryBundleRequests(new Error(code));
    const socket = this.ws;
    if (socket && readSocketReadyState(socket) < 2) {
      this.suppressNextClose = true;
      socket.close();
    }
    this.options.onPeerSessionRejected?.(new Error(`${code}:${safeStringify(details)}`));
  }

  private rememberOutstandingEntityInput(messageId: string, targetRuntimeId: string): void {
    this.outstandingEntityInputs.set(messageId, normalizeRuntimeId(targetRuntimeId));
    while (this.outstandingEntityInputs.size > MAX_OUTSTANDING_WS_OUTPUT_IDS) {
      const oldest = this.outstandingEntityInputs.keys().next();
      if (oldest.done) break;
      this.outstandingEntityInputs.delete(oldest.value);
    }
  }

  private rejectPendingRecoveryBundleRequests(error: Error): void {
    if (this.pendingRecoveryBundleRequests.size === 0) return;
    const pending = Array.from(this.pendingRecoveryBundleRequests.values());
    this.pendingRecoveryBundleRequests.clear();
    for (const request of pending) {
      clearTimeout(request.timer);
      request.reject(error);
    }
  }

  private settlePendingRecoveryBundleRequest(id: string | undefined, payload: unknown, error?: string): boolean {
    if (!id) return false;
    const pending = this.pendingRecoveryBundleRequests.get(id);
    if (!pending) return false;
    this.pendingRecoveryBundleRequests.delete(id);
    clearTimeout(pending.timer);
    if (error) {
      pending.reject(new Error(error));
    } else {
      pending.resolve(payload);
    }
    return true;
  }

  private nextMessageTimestamp(): number {
    this.messageTimestamp = Math.max(Date.now(), this.messageTimestamp + 1);
    return this.messageTimestamp;
  }

  private sendHello(challengeMessage?: RuntimeWsMessage): boolean {
    if (this.helloSent) return true;
    const encryptionKeyPair = this.options.encryptionKeyPair;
    if (!encryptionKeyPair) {
      throw new Error(`WS_HELLO_ENCRYPTION_KEY_MISSING: runtimeId=${this.options.runtimeId}`);
    }
    if (!this.options.signerId || !this.options.seed) {
      const error = new Error(`WS_HELLO_AUTH_KEY_MISSING: runtimeId=${this.options.runtimeId}`);
      this.options.onError?.(error);
      this.ws?.close();
      return false;
    }
    if (!challengeMessage?.challenge || !challengeMessage.audience) {
      this.options.onError?.(new Error('WS_HELLO_CHALLENGE_MISSING'));
      this.ws?.close();
      return false;
    }
    try {
      const expectedAudience = this.options.helloAudience;
      if (challengeMessage.audience !== expectedAudience) {
        throw new Error(
          `WS_HELLO_AUDIENCE_MISMATCH:expected=${expectedAudience}:received=${challengeMessage.audience}`,
        );
      }
      const timestamp = Date.now();
      const encryptionPubKey = this.encryptionPubKeyHex ?? pubKeyToHex(encryptionKeyPair.publicKey);
      const nonce = challengeMessage.challenge;
      // Direct runtime links negotiate per-session keys: the ephemeral public
      // key rides in the runtime-signed hello so the peer can bind it.
      const ephemeral = expectedAudience.startsWith('xln-runtime:') ? generateEphemeralKeyPair() : null;
      const sessionPubKey = ephemeral ? pubKeyToHex(ephemeral.publicKey) : undefined;
      const signature = signDigest(
        this.options.seed,
        this.options.signerId,
        hashHelloMessage(this.options.runtimeId, encryptionPubKey, timestamp, nonce, expectedAudience, sessionPubKey),
      );
      // Only commit helloSent/nonce after a successful send. Marking them on a
      // failed sendRaw lets later frames authenticate while the server still has
      // handshakeDone=false, which surfaces as "Handshake required".
      const sent = this.sendRaw({
        type: 'hello',
        from: this.options.runtimeId,
        fromEncryptionPubKey: encryptionPubKey,
        timestamp,
        audience: expectedAudience,
        auth: { nonce, signature, timestamp },
        ...(sessionPubKey ? { sessionPubKey } : {}),
      });
      if (!sent) {
        this.options.onError?.(new Error('WS_HELLO_SEND_FAILED'));
        this.ws?.close();
        return false;
      }
      this.helloAudience = expectedAudience;
      this.helloNonce = nonce;
      this.sessionEphemeral = ephemeral;
      this.helloSent = true;
      return true;
    } catch (error) {
      this.options.onError?.(error as Error);
      this.ws?.close();
      return false;
    }
  }

  private dispatchMessage(data: string | Buffer | ArrayBuffer, generation: number): void {
    void this.handleMessage(data, generation).catch((error: unknown) => {
      const failure = error instanceof Error ? error : new Error(String(error));
      // Socket event emitters do not await async listeners. Letting a rejected
      // application callback escape here becomes an unhandled rejection and
      // kills Bun. Report it loudly at the transport boundary instead. A
      // Bilateral Account ACK is the sole delivery-completion signal. Keep the
      // rejected transport event visible; never invent an implicit resend here.
      this.sendDebugEvent({
        level: 'error',
        code: 'WS_MESSAGE_HANDLER_REJECTED',
        failfast: asFailFastPayload(failure),
      });
      this.options.onError?.(failure);
    });
  }

  private decodeMessage(raw: string | Buffer | ArrayBuffer): RuntimeWsMessage | null {
    try {
      const msg = deserializeWsMessage(raw, { authenticated: this.helloAcknowledged || this.everAuthenticated });
      failfastAssert(!!msg && typeof msg === 'object', 'WS_MSG_NOT_OBJECT', 'WS message must be an object');
      failfastAssert(typeof msg.type === 'string', 'WS_MSG_TYPE_INVALID', 'WS message type must be a string', { msg });
      const transport = this.options.url.includes('/relay') ? 'relay' : 'direct';
      countOp(`socket.${transport}.in.${msg.type}`, typeof raw === 'string' ? raw.length : raw.byteLength);
      return msg;
    } catch (error) {
      this.sendDebugEvent({
        level: 'error',
        code: 'WS_MSG_DECODE_FAILFAST',
        failfast: asFailFastPayload(error),
      });
      this.options.onError?.(error as Error);
      return null;
    }
  }

  private handleHandshakeMessage(msg: RuntimeWsMessage): boolean {
    if (msg.type === 'hello_challenge') {
      this.sendHello(msg);
      return true;
    }
    if (msg.type === 'hello_ack') {
      const expectedRuntimeId = this.options.runtimeId.toLowerCase();
      const acknowledgedRuntimeId = String(msg.to || '').toLowerCase();
      if (!this.helloSent || acknowledgedRuntimeId !== expectedRuntimeId) {
        const error = new Error(
          `WS_HELLO_ACK_INVALID: expected=${expectedRuntimeId} received=${acknowledgedRuntimeId || 'missing'}`,
        );
        this.options.onError?.(error);
        this.ws?.close();
        return true;
      }
      // Ignore duplicate hello_ack before mutating session keys or replay timestamp.
      if (this.helloAcknowledged) return true;
      const directPeerRuntimeId = this.helloAudience?.startsWith('xln-runtime:')
        ? normalizeRuntimeId(this.helloAudience.slice('xln-runtime:'.length))
        : '';
      if (directPeerRuntimeId) {
        const peerKey = typeof msg.fromEncryptionPubKey === 'string' ? msg.fromEncryptionPubKey.toLowerCase() : '';
        const audience = this.helloAudience;
        const nonce = this.helloNonce;
        const auth = msg.auth;
        const authError = normalizeRuntimeId(msg.from || '') !== directPeerRuntimeId || !peerKey || !audience || !nonce || !auth
          ? 'Direct hello acknowledgement identity missing or mismatched'
          : verifyRuntimeWsFrameAuth(
              directPeerRuntimeId,
              msg,
              auth,
              audience,
              nonce,
              0,
            );
        if (authError || !auth || !audience || !nonce) {
          this.options.onError?.(new Error(`WS_DIRECT_SERVER_AUTH_INVALID:${authError ?? 'Direct hello acknowledgement auth missing'}`));
          this.ws?.close();
          return true;
        }
        this.directPeerEncryptionPubKey = peerKey;
        this.lastInboundAuthTimestamp = auth.timestamp;
        const serverSessionPubKey = typeof msg.sessionPubKey === 'string' ? msg.sessionPubKey.toLowerCase() : '';
        if (this.sessionEphemeral) {
          // The server's ephemeral key arrives inside its runtime-signed
          // hello_ack (verified above); a server that ignores the offer stays
          // on per-frame signatures.
          if (serverSessionPubKey) {
            try {
              this.sessionKeys = deriveRuntimeWsSessionKeys(
                x25519SharedSecret(this.sessionEphemeral.privateKey, hexToPubKey(serverSessionPubKey)),
                nonce,
                audience,
              );
            } catch (error) {
              this.sessionEphemeral = null;
              const detail = error instanceof Error ? error.message : String(error);
              this.options.onError?.(new Error(`WS_DIRECT_SERVER_SESSION_KEY_INVALID:${detail}`));
              this.ws?.close();
              return true;
            }
          }
          this.sessionEphemeral = null;
        }
      }
      this.helloAcknowledged = true;
      this.everAuthenticated = true;
      this.connecting = false;
      if (directPeerRuntimeId) this.publishReadiness();
      if (typeof msg.from === 'string' && typeof msg.fromEncryptionPubKey === 'string') {
        this.options.onPeerEncryptionKey?.(msg.from, msg.fromEncryptionPubKey);
      }
      this.options.onOpen?.();
      return true;
    }
    if (msg.type === 'error') {
      if (this.settlePendingRecoveryBundleRequest(msg.inReplyTo, undefined, msg.error || 'Unknown error')) {
        return true;
      }
      // A correlated error after hello is a negative delivery result, not a
      // handshake diagnostic. It must reach handleApplicationMessage with the
      // authenticated peer identity and request id intact; consuming it here
      // previously reduced every post-WAL rejection to an uncorrelated warning.
      if (this.helloAcknowledged && typeof msg.inReplyTo === 'string') return false;
      this.options.onError?.(new Error(msg.error || 'Unknown error'));
      return true;
    }
    return false;
  }

  private verifyInboundDirectFrame(msg: RuntimeWsMessage): boolean {
    const configuredAudience = this.options.helloAudience;
    const directPeerRuntimeId = configuredAudience.startsWith('xln-runtime:')
      ? normalizeRuntimeId(configuredAudience.slice('xln-runtime:'.length))
      : '';
    // Relay transport errors carry no peer auth. A direct peer error is signed
    // like every other post-handshake frame; accepting an unsigned direct
    // rejection would let a socket attacker halt a Runtime.
    if (!directPeerRuntimeId) return true;
    const audience = this.helloAudience;
    const nonce = this.helloNonce;
    if (!this.helloAcknowledged || !audience || !nonce || !this.directPeerEncryptionPubKey) {
      this.options.onError?.(new Error(`WS_DIRECT_SERVER_AUTH_INVALID:preauth_frame:${msg.type}`));
      this.ws?.close();
      return false;
    }
    const peerKey = typeof msg.fromEncryptionPubKey === 'string' ? msg.fromEncryptionPubKey.toLowerCase() : '';
    const auth = msg.auth;
    const verifiedError = normalizeRuntimeId(msg.from || '') !== directPeerRuntimeId
      || peerKey !== this.directPeerEncryptionPubKey
      ? 'Direct server identity or encryption key mismatch'
      : !auth
        ? 'Missing or invalid session frame auth'
        : verifyRuntimeWsFrameAuth(
            directPeerRuntimeId,
            msg,
            auth,
            audience,
            nonce,
            this.lastInboundAuthTimestamp,
            this.sessionKeys?.s2c,
          );
    if (!verifiedError && auth) {
      this.lastInboundAuthTimestamp = auth.timestamp;
      return true;
    }
    this.options.onError?.(new Error(`WS_DIRECT_SERVER_AUTH_INVALID:${verifiedError}`));
    this.ws?.close();
    return false;
  }

  private async handleEntityInputsMessage(msg: RuntimeWsMessage): Promise<boolean> {
    if (msg.type !== 'entity_inputs' || !msg.payload || !msg.from) return false;
    // One encrypted envelope carries every output from one source R-frame.
    if (!msg.encrypted) {
      console.error(`❌ WS-CLIENT: Rejected unencrypted entity_inputs from ${msg.from}`);
      this.sendDebugEvent({
        level: 'error',
        code: 'P2P_UNENCRYPTED',
        message: 'Rejected unencrypted entity_inputs',
        from: msg.from,
      });
      this.reportInboundEntityInputsRejection(
        msg,
        new Error(`P2P_UNENCRYPTED: Received unencrypted entity_inputs from ${msg.from}`),
      );
      return true;
    }
    if (!this.options.encryptionKeyPair) {
      console.error('❌ WS-CLIENT: No encryption keypair for decryption');
      this.sendDebugEvent({
        level: 'error',
        code: 'P2P_NO_DECRYPTION',
        message: 'Missing encryption keypair for decrypt',
        from: msg.from,
      });
      this.reportInboundEntityInputsRejection(
        msg,
        new Error('P2P_NO_DECRYPTION: Cannot decrypt without keypair'),
      );
      return true;
    }
    let envelope: RuntimeEntityInputsEnvelope;
    const sessionKeys = this.sessionKeys;
    if (sessionKeys) {
      // Mirrors the server route and the Rust transport: exactly last+1, never 0.
      // Advance before readiness checks so a readiness flap does not desync encSeq.
      if (msg.encSeq !== this.inboundEncSeq + 1) {
        this.rejectPeerSession('P2P_SESSION_ENC_SEQ_ORDER', {
          messageId: String(msg.id || ''),
          from: msg.from,
          encSeq: msg.encSeq ?? null,
          expected: this.inboundEncSeq + 1,
        });
        return true;
      }
      this.inboundEncSeq += 1;
    }
    if (this.options.helloAudience.startsWith('xln-runtime:') && !this.localReady) {
      this.reportInboundEntityInputsRejection(msg, new Error('DIRECT_RECIPIENT_NOT_READY'));
      return true;
    }
    try {
      envelope = decodeRuntimeEntityInputsEnvelope(
        sessionKeys && msg.encSeq !== undefined
          ? decryptSessionPayload(msg.payload as Uint8Array, sessionKeys.s2c, msg.encSeq)
          : decryptPayload(msg.payload as Uint8Array, this.options.encryptionKeyPair.privateKey),
      );
      traceAccountDeliveryHop('direct-decoded', envelope, {
        runtimeId: this.options.runtimeId,
        peerRuntimeId: msg.from,
        messageId: msg.id,
        encSeq: msg.encSeq ?? null,
      });
    } catch (error) {
      console.error('❌ WS-CLIENT-DECRYPT-FAILED:', error);
      this.sendDebugEvent({
        level: 'error',
        code: 'DECRYPT_FAIL',
        message: (error as Error).message,
        from: msg.from,
      });
      this.reportInboundEntityInputsRejection(
        msg,
        error instanceof Error ? error : new Error(String(error)),
      );
      return true;
    }

    try {
      await this.options.onEntityInputs?.(
        msg.from,
        envelope,
        typeof msg.timestamp === 'number' ? msg.timestamp : undefined,
        Boolean(sessionKeys && msg.encSeq !== undefined),
      );
      traceAccountDeliveryHop('direct-admitted', envelope, {
        runtimeId: this.options.runtimeId,
        peerRuntimeId: msg.from,
        messageId: msg.id,
      });
    } catch (error) {
      const handlerError = error instanceof Error ? error : new Error(String(error));
      console.error('❌ WS-CLIENT-ENTITY-INPUT-HANDLER-FAILED:', handlerError);
      this.sendDebugEvent({
        level: 'error',
        code: 'ENTITY_INPUT_HANDLER_FAILED',
        message: handlerError.message,
        from: msg.from,
      });
      this.reportInboundEntityInputsRejection(msg, handlerError, envelope);
    }
    return true;
  }

  private reportInboundEntityInputsRejection(
    msg: RuntimeWsMessage,
    cause: Error,
    envelope?: RuntimeEntityInputsEnvelope,
  ): void {
    const reason = `P2P_INBOUND_ENTITY_INPUT_REJECTED:${cause.message}`;
    const rejectionSent = this.sendRaw({
      type: 'error',
      id: makeMessageId(),
      from: this.options.runtimeId,
      ...(msg.from ? { to: msg.from } : {}),
      timestamp: this.nextMessageTimestamp(),
      ...(msg.id ? { inReplyTo: msg.id } : {}),
      // The wire error is only a negative signal. The receiving Runtime keeps
      // the complete plaintext envelope in its fatal dump below.
      error: reason.slice(0, 3_500),
    });
    const rejectedError = new CodedError(
      'P2P_INBOUND_ENTITY_INPUT_REJECTED',
      `${reason}:messageId=${String(msg.id || '')}:from=${String(msg.from || '')}:` +
      `negativeSignalSent=${rejectionSent}:envelope=${envelope ? safeStringify(envelope) : '<decode-failed>'}`,
    );
    rejectedError.cause = cause;
    this.options.onError?.(rejectedError);
  }

  private async handleApplicationMessage(msg: RuntimeWsMessage): Promise<boolean> {
    if (msg.type === 'delivery_ready') {
      if (!this.options.helloAudience.startsWith('xln-runtime:') || !this.helloAcknowledged
        || normalizeRuntimeId(msg.to || '') !== this.options.runtimeId) {
        throw new Error('WS_DELIVERY_READY_SESSION_INVALID');
      }
      // Only the verified frame in this session may open delivery; reconnect
      // clears the peer bit even when the local application remains ready.
      this.updatePeerReady(msg.payload === true);
      return true;
    }
    if (msg.type === 'peer_ready') {
      if (!this.isDirectPeerSession() && this.helloAcknowledged && normalizeRuntimeId(msg.to || '') === this.options.runtimeId) {
        const peerRuntimeId = normalizeRuntimeId(msg.from || '');
        if (peerRuntimeId) this.options.onPeerDeliveryReady?.(peerRuntimeId, true);
      }
      return true;
    }
    if (msg.type === 'error' && typeof msg.inReplyTo === 'string') {
      const reason = typeof msg.error === 'string' ? msg.error : String(msg.error ?? 'unknown');
      const trackedTarget = this.outstandingEntityInputs.get(msg.inReplyTo);
      if (!this.isDirectPeerSession() && trackedTarget === undefined) {
        // Only this relay's own correlated rejection of an output we sent is
        // a financial transport error. Peer error frames are not forwarded.
        wsLog.warn('relay.error_frame', { url: this.options.url, inReplyTo: msg.inReplyTo, reason });
        return true;
      }
      // Only an output this client actually sent can be rejected by the peer.
      // Any other correlation id is a forged negative signal about nothing.
      if (trackedTarget === undefined || !this.outstandingEntityInputs.delete(msg.inReplyTo)) {
        this.rejectPeerSession('P2P_PEER_ERROR_UNCORRELATED', {
          messageId: String(msg.id || ''),
          from: msg.from,
          inReplyTo: msg.inReplyTo,
          reason,
        });
        return true;
      }
      if (
        !this.isDirectPeerSession() &&
        (reason === 'RELAY_RECIPIENT_UNAVAILABLE' || reason === 'RELAY_RECIPIENT_SEND_FAILED')
      ) {
        const peerRuntimeId = trackedTarget || normalizeRuntimeId(msg.to || '');
        wsLog.warn('relay.recipient_unavailable', {
          url: this.options.url,
          inReplyTo: msg.inReplyTo,
          targetRuntimeId: peerRuntimeId,
          reason,
        });
        if (peerRuntimeId) this.options.onPeerDeliveryReady?.(peerRuntimeId, false);
      }
      // Negative result only, never a positive receipt: Account consensus
      // still owns completion. The owner applies the reject policy once.
      this.sendDebugEvent({
        level: 'error',
        code: this.isDirectPeerSession() ? 'P2P_DIRECT_SEND_REJECTED' : 'P2P_RELAY_SEND_REJECTED',
        message: reason,
        inReplyTo: msg.inReplyTo,
      });
      this.options.onError?.(new CodedError(
        reason === 'RELAY_RECIPIENT_UNAVAILABLE' ? 'P2P_RECIPIENT_OFFLINE' : 'P2P_REMOTE_REJECTED',
        `P2P_REMOTE_REJECTED:id=${msg.inReplyTo}:to=${String(msg.from || msg.to || '')}:reason=${reason}`,
      ));
      return true;
    }
    if (msg.type === 'gossip_request' && msg.payload && msg.from) {
      await this.options.onGossipRequest?.(msg.from, msg.payload);
      return true;
    }
    if (msg.type === 'gossip_response' && msg.payload && msg.from) {
      await this.options.onGossipResponse?.(msg.from, msg.payload, msg.inReplyTo);
      return true;
    }
    if ((msg.type === 'gossip_announce' || msg.type === 'gossip_update') && msg.payload && msg.from) {
      await this.options.onGossipAnnounce?.(msg.from, msg.payload);
      return true;
    }
    return false;
  }

  private async handleRecoveryMessage(msg: RuntimeWsMessage): Promise<boolean> {
    if (msg.type === 'recovery_bundle_request' && msg.from) {
      const lookupKey = readRecoveryLookupKey(msg.payload);
      if (!lookupKey) {
        this.sendRecoveryBundleResponse(msg.from, msg.id, undefined, 'Recovery lookupKey is required');
        return true;
      }
      if (!this.options.onRecoveryBundleRequest) {
        this.sendRecoveryBundleResponse(msg.from, msg.id, undefined, 'Recovery bundle reads unavailable');
        return true;
      }
      try {
        const payload = await this.options.onRecoveryBundleRequest(msg.from, lookupKey);
        this.sendRecoveryBundleResponse(msg.from, msg.id, payload);
      } catch (error) {
        this.sendRecoveryBundleResponse(
          msg.from,
          msg.id,
          undefined,
          `Recovery bundle request failed: ${(error as Error).message}`,
        );
      }
      return true;
    }
    if (msg.type === 'recovery_bundle_response' && msg.from) {
      if (this.settlePendingRecoveryBundleRequest(msg.inReplyTo, msg.payload, msg.error)) {
        return true;
      }
      if (msg.error) this.options.onError?.(new Error(msg.error));
      return true;
    }
    return false;
  }

  private async handleMessage(
    raw: string | Buffer | ArrayBuffer,
    generation = this.lifecycleGeneration,
  ): Promise<void> {
    if (this.closed || generation !== this.lifecycleGeneration) return;
    const msg = this.decodeMessage(raw);
    if (!msg) return;
    if (!this.helloAcknowledged) {
      if (this.handleHandshakeMessage(msg)) return;
      this.options.onError?.(new Error(`WS_PREAUTH_FRAME_REJECTED:${msg.type}`));
      this.ws?.close();
      return;
    }
    // Duplicate hello_ack after handshake is idempotent and must not hit
    // post-handshake session-MAC or replay-timestamp checks; every other frame
    // (including post-handshake error frames) must authenticate first.
    if (msg.type === 'hello_ack') {
      this.handleHandshakeMessage(msg);
      return;
    }
    if (!this.verifyInboundDirectFrame(msg)) return;
    if (this.handleHandshakeMessage(msg)) return;
    if (typeof msg.from === 'string' && typeof msg.fromEncryptionPubKey === 'string') {
      try {
        this.options.onPeerEncryptionKey?.(msg.from, msg.fromEncryptionPubKey);
      } catch (error) {
        // Isolate a single peer's mismatched encryption hint to that envelope;
        // never escalate peer-controlled key drift into WS_RELAY_FATAL.
        this.options.onError?.(
          new CodedError(
            'P2P_INBOUND_ENTITY_INPUT_REJECTED',
            `P2P_INBOUND_ENTITY_INPUT_REJECTED:${error instanceof Error ? error.message : String(error)}`,
          ),
        );
        return;
      }
    }
    if (await this.handleEntityInputsMessage(msg)) return;
    if (await this.handleApplicationMessage(msg)) return;
    await this.handleRecoveryMessage(msg);
  }

  sendEntityInputsRaw(
    to: string,
    envelope: RuntimeEntityInputsEnvelope,
    ingressTimestamp?: number,
  ): boolean {
    if (this.options.helloAudience.startsWith('xln-runtime:') && !this.canDeliver()) return false;
    // Encryption is mandatory for the complete per-R-frame envelope.
    if (!this.options.getTargetEncryptionKey || !this.options.encryptionKeyPair) {
      throw haltRuntimeFailure('P2P_NO_ENCRYPTION');
    }

    const targetPubKey = this.options.getTargetEncryptionKey(to);
    if (!targetPubKey) {
      throw retryFailure('P2P_NO_PUBKEY', `P2P_NO_PUBKEY:${to}`);
    }

    // Encrypt - throws on error (fail-fast, never send plaintext). A keyed
    // direct session seals under the c2s key with a counter nonce.
    const sessionKeys = this.sessionKeys;
    // The counter advances only after the socket accepted the frame: a failed
    // write must not leave a gap the strict receiver would reject.
    const encSeq = sessionKeys ? this.outboundEncSeq + 1 : undefined;
    let payload: Uint8Array;
    if (sessionKeys && encSeq !== undefined) {
      payload = encryptSessionPayload(envelope, sessionKeys.c2s, encSeq);
    } else {
      const signed = envelope.sourceSignature
        ? envelope
        : this.options.signEnvelope?.(to, envelope);
      if (!signed?.sourceSignature) throw haltRuntimeFailure('P2P_RELAY_ENVELOPE_UNSIGNED');
      payload = encryptPayload(signed, targetPubKey);
    }

    const id = makeMessageId();
    const sent = this.sendRaw({
      type: 'entity_inputs',
      id,
      from: this.options.runtimeId,
      fromEncryptionPubKey: this.encryptionPubKeyHex ?? pubKeyToHex(this.options.encryptionKeyPair.publicKey),
      to,
      ...(encSeq !== undefined ? { encSeq } : {}),
      timestamp:
        typeof ingressTimestamp === 'number' && Number.isFinite(ingressTimestamp)
          ? ingressTimestamp
          : this.nextMessageTimestamp(),
      payload,
      encrypted: true,
      ...(envelope.entityInputs.length === 1 && envelope.entityInputs[0]
        ? { entityId: envelope.entityInputs[0].entityId }
        : {}),
      txs: envelope.entityInputs.reduce((count, input) => count + (input.entityTxs?.length ?? 0), 0),
    }, envelope);
    if (sent) {
      if (encSeq !== undefined) this.outboundEncSeq = encSeq;
      this.rememberOutstandingEntityInput(id, to);
    }
    return sent;
  }

  sendGossipRequest(to: string, payload: unknown, id = makeMessageId()): boolean {
    return this.sendRaw({
      type: 'gossip_request',
      id,
      from: this.options.runtimeId,
      to,
      timestamp: this.nextMessageTimestamp(),
      payload,
    });
  }

  sendGossipResponse(to: string, payload: unknown): boolean {
    return this.sendRaw({
      type: 'gossip_response',
      id: makeMessageId(),
      from: this.options.runtimeId,
      to,
      timestamp: this.nextMessageTimestamp(),
      payload,
    });
  }

  sendGossipAnnounce(to: string, payload: unknown): boolean {
    return this.sendRaw({
      type: 'gossip_announce',
      id: makeMessageId(),
      from: this.options.runtimeId,
      to,
      timestamp: this.nextMessageTimestamp(),
      payload,
    });
  }

  private sendRecoveryBundleRequestWithId(to: string, lookupKey: string, id: string): boolean {
    const key = String(lookupKey || '').trim();
    if (!key) {
      this.options.onError?.(new Error('RECOVERY_LOOKUP_KEY_MISSING'));
      return false;
    }
    return this.sendRaw({
      type: 'recovery_bundle_request',
      id,
      from: this.options.runtimeId,
      to,
      timestamp: this.nextMessageTimestamp(),
      payload: { lookupKey: key },
    });
  }

  requestRecoveryBundles<T = unknown>(
    to: string,
    lookupKey: string,
    timeoutMs = DEFAULT_RECOVERY_BUNDLE_REQUEST_TIMEOUT_MS,
  ): Promise<T> {
    const key = String(lookupKey || '').trim();
    if (!key) return Promise.reject(new Error('RECOVERY_LOOKUP_KEY_MISSING'));
    const targetRuntimeId = normalizeRuntimeId(to);
    if (!targetRuntimeId) return Promise.reject(new Error('RECOVERY_TARGET_RUNTIME_INVALID'));
    const waitMs =
      Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.floor(timeoutMs) : DEFAULT_RECOVERY_BUNDLE_REQUEST_TIMEOUT_MS;
    const id = makeMessageId();

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRecoveryBundleRequests.delete(id);
        reject(new Error(`RECOVERY_REQUEST_TIMEOUT: target=${targetRuntimeId} lookupKey=${key.slice(0, 12)}`));
      }, waitMs);
      this.pendingRecoveryBundleRequests.set(id, {
        timer,
        resolve: (payload: unknown) => resolve(payload as T),
        reject,
      });
      const sent = this.sendRecoveryBundleRequestWithId(targetRuntimeId, key, id);
      if (!sent) {
        this.pendingRecoveryBundleRequests.delete(id);
        clearTimeout(timer);
        reject(new Error(`RECOVERY_REQUEST_SEND_FAILED: target=${targetRuntimeId}`));
      }
    });
  }

  private sendRecoveryBundleResponse(
    to: string,
    inReplyTo: string | undefined,
    payload?: unknown,
    error?: string,
  ): boolean {
    return this.sendRaw({
      type: 'recovery_bundle_response',
      id: makeMessageId(),
      from: this.options.runtimeId,
      to,
      timestamp: this.nextMessageTimestamp(),
      ...(inReplyTo ? { inReplyTo } : {}),
      ...(error ? { error } : { payload }),
    });
  }

  sendDebugEvent(payload: unknown): boolean {
    return this.sendRaw({
      type: 'debug_event',
      id: makeMessageId(),
      from: this.options.runtimeId,
      timestamp: this.nextMessageTimestamp(),
      payload,
    });
  }

  private sendRaw(msg: RuntimeWsMessage, accountEnvelope?: RuntimeEntityInputsEnvelope): boolean {
    if (this.closed) return false;
    // Gate on hello acknowledgement, not connecting. handleSocketError/Close clear
    // connecting while the socket can still be OPEN, which previously let
    // debug_event/entity_inputs race out as the first server frame.
    if (!this.helloAcknowledged && msg.type !== 'hello') return false;
    if (!this.ws) return false;
    if ('readyState' in this.ws && this.ws.readyState !== 1) return false;
    const outboundMsg =
      this.options.encryptionKeyPair && msg.from && !msg.fromEncryptionPubKey
        ? {
            ...msg,
            fromEncryptionPubKey: this.encryptionPubKeyHex ?? pubKeyToHex(this.options.encryptionKeyPair.publicKey),
          }
        : msg;
    try {
      failfastAssert(
        typeof outboundMsg.type === 'string',
        'WS_SEND_TYPE_INVALID',
        'Outgoing WS message type must be string',
        { msg: outboundMsg },
      );
      failfastAssert(
        typeof outboundMsg.from === 'string' && outboundMsg.from.length > 0,
        'WS_SEND_FROM_INVALID',
        'Outgoing WS message missing from',
        { msgType: outboundMsg.type },
      );
      failfastAssert(
        typeof outboundMsg.fromEncryptionPubKey === 'string' && outboundMsg.fromEncryptionPubKey.length > 0,
        'WS_SEND_ENCRYPTION_PUBKEY_MISSING',
        'Outgoing WS message missing fromEncryptionPubKey',
        { msgType: outboundMsg.type },
      );
      if (outboundMsg.type !== 'hello') {
        failfastAssert(
          typeof outboundMsg.id === 'string' && outboundMsg.id.length > 0,
          'WS_SEND_ID_INVALID',
          'Outgoing WS message missing id',
          { msgType: outboundMsg.type },
        );
      }
      if (outboundMsg.type !== 'hello') {
        const { seed, signerId } = this.options;
        const audience = this.helloAudience;
        const nonce = this.helloNonce;
        failfastAssert(
          !!seed && !!signerId && !!audience && !!nonce,
          'WS_SEND_SESSION_AUTH_MISSING',
          'Authenticated WS frame requires a completed bound hello',
        );
        if (!seed || !signerId || !audience || !nonce) {
          throw new Error('WS_SEND_SESSION_AUTH_MISSING');
        }
        outboundMsg.auth = buildRuntimeWsSessionAuth({
          message: outboundMsg,
          audience,
          nonce,
          timestamp: ++this.outboundAuthTimestamp,
          ...(this.sessionKeys ? { sessionMacKey: this.sessionKeys.c2s } : {}),
          seed,
          signerId,
        });
      }
    } catch (error) {
      this.options.onError?.(error as Error);
      throw error;
    }
    const payload = serializeWsMessage(outboundMsg);
    const transport = this.options.url.includes('/relay') ? 'relay' : 'direct';
    countOp(`socket.${transport}.out.${outboundMsg.type}`, payload.length);
    recordOpEvent(`socket.${transport}.out.wire`, {
      type: outboundMsg.type,
      fromRuntimeId: this.options.runtimeId,
      toRuntimeId: String(outboundMsg.to ?? ''),
      bytes: payload.length,
    });
    if (accountEnvelope) {
      traceAccountDeliveryHop('ws-send-start', accountEnvelope, {
        runtimeId: this.options.runtimeId,
        targetRuntimeId: outboundMsg.to,
        messageId: outboundMsg.id,
        generation: this.lifecycleGeneration,
        bytes: payload.length,
        readyState: this.ws ? readSocketReadyState(this.ws) : -1,
        bufferedAmount: Number(this.ws && isNodeWebSocket(this.ws) ? this.ws.bufferedAmount ?? 0 : 0),
      });
    }
    try {
      if (isNodeWebSocket(this.ws)) {
        const socket = this.ws;
        const sendGeneration = this.lifecycleGeneration;
        const messageId = String(outboundMsg.id || '');
        const messageType = String(outboundMsg.type || '');
        const targetRuntimeId = String(outboundMsg.to || '');
        socket.send(payload, error => {
          if (!error) {
            if (accountEnvelope) {
              traceAccountDeliveryHop('ws-send-flushed', accountEnvelope, {
                runtimeId: this.options.runtimeId,
                targetRuntimeId,
                messageId,
                generation: sendGeneration,
                bytes: payload.length,
                bufferedAmount: Number(socket.bufferedAmount ?? 0),
              });
            }
            return;
          }
          if (this.closed || sendGeneration !== this.lifecycleGeneration) return;
          try {
            if (readSocketReadyState(socket) < 2) socket.close();
          } catch {
            // Best-effort socket teardown on async send failure.
          }
          this.options.onError?.(new Error(
            `WS_ASYNC_SEND_FAILED:type=${messageType}:id=${messageId}:to=${targetRuntimeId}:` +
            `bytes=${payload.length}:buffered=${Number(socket.bufferedAmount ?? 0)}:` +
            `error=${error.message}:envelope=${accountEnvelope ? safeStringify(accountEnvelope) : '<non-financial>'}`,
            { cause: error },
          ));
        });
      } else {
        this.ws.send(payload);
        if (accountEnvelope) {
          traceAccountDeliveryHop('ws-send-flushed', accountEnvelope, {
            runtimeId: this.options.runtimeId,
            targetRuntimeId: outboundMsg.to,
            messageId: outboundMsg.id,
            generation: this.lifecycleGeneration,
            bytes: payload.length,
            browserSendReturned: true,
          });
        }
      }
      return true;
    } catch (error) {
      this.options.onError?.(error as Error);
      return false;
    }
  }

  private updatePeerReady(ready: boolean): void {
    if (this.peerReady === ready) return;
    this.peerReady = ready;
    this.options.onDeliveryReadyChange?.(ready);
  }

  private publishReadiness(): void {
    if (!this.sendRaw({
      type: 'delivery_ready',
      id: makeMessageId(),
      from: this.options.runtimeId,
      to: this.options.helloAudience.slice('xln-runtime:'.length),
      payload: this.localReady,
    })) throw new Error('WS_READINESS_SEND_FAILED');
  }

  setReady(ready: boolean): void {
    if (typeof ready !== 'boolean') throw new Error('WS_READINESS_INVALID');
    if (this.localReady === ready) return;
    this.localReady = ready;
    if (this.isOpen() && this.options.helloAudience.startsWith('xln-runtime:')) this.publishReadiness();
  }

  canDeliver(): boolean {
    return this.isOpen() && this.options.helloAudience.startsWith('xln-runtime:') && this.peerReady;
  }

  isOpen(): boolean {
    const transportOpen = !!this.ws && 'readyState' in this.ws && this.ws.readyState === 1;
    return transportOpen && this.helloAcknowledged;
  }

  isConnecting(): boolean {
    return this.connecting;
  }

  isTransportClosed(): boolean {
    if (!this.closed || this.connecting || this.connectPromise) return false;
    try {
      return !this.ws || readSocketReadyState(this.ws) === 3;
    } catch {
      return false;
    }
  }

  /** Retry only an initial TCP/WebSocket admission that never authenticated.
   * Once hello_ack was observed, reconnect is forbidden because Account bytes
   * may have been in flight when the socket closed. */
  retryInitialConnect(): boolean {
    if (this.closed || this.everAuthenticated || this.isOpen() || this.connecting) return false;
    if (this.ws && readSocketReadyState(this.ws) !== 3) return false;
    this.connect().catch(error => this.options.onError?.(
      error instanceof Error ? error : new Error(String(error)),
    ));
    return true;
  }

  close() {
    const socket = this.prepareSocketStop('RECOVERY_REQUEST_SOCKET_CLOSED', true);
    // A synchronous stop may be followed by closeAndWait during DB/process
    // teardown. Retain the exact socket until that drain observes CLOSED;
    // dropping it here would turn an in-flight close into a false success.
    if (socket && readSocketReadyState(socket) < 2) socket.close();
  }

  closeAndWait(timeoutMs = 1_000): Promise<void> {
    if (this.closePromise) return this.closePromise;
    const attempt = this.drainTerminalClose(timeoutMs);
    let tracked: Promise<void>;
    tracked = attempt.catch(error => {
      if (this.closePromise === tracked) this.closePromise = null;
      throw error;
    });
    this.closePromise = tracked;
    return tracked;
  }

  private prepareSocketStop(reason: string, terminal: boolean): WebSocketLike | null {
    if (terminal) this.closed = true;
    this.updatePeerReady(false);
    this.lifecycleGeneration += 1;
    this.connecting = false;
    this.rejectPendingRecoveryBundleRequests(new Error(reason));
    this.suppressNextClose = true;
    return this.ws;
  }

  private async drainTerminalClose(timeoutMs: number): Promise<void> {
    this.terminalCloseTimeoutMs = timeoutMs;
    const socket = this.prepareSocketStop('RECOVERY_REQUEST_SOCKET_CLOSED', true);
    const connecting = this.connectPromise;
    const results = await Promise.allSettled([waitForSocketClose(socket, timeoutMs), connecting ?? Promise.resolve()]);
    if (results[0]?.status === 'fulfilled' && this.ws === socket) this.ws = null;
    const errors = results
      .filter((result): result is PromiseRejectedResult => result.status === 'rejected')
      .map(result => (result.reason instanceof Error ? result.reason : new Error(String(result.reason))));
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) throw new AggregateError(errors, 'WS_CLOSE_FAILED');
    if (this.ws) throw new Error('WS_CLOSE_LATE_SOCKET_RETAINED');
  }
}
