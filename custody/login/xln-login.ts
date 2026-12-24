import { createHash, randomBytes, randomInt } from 'node:crypto';
import { verifyMessage } from 'ethers';
import { SESSION_SECONDS, type CustodyStore, type SessionRecord } from '../store';
import { publicMessage } from '../bridge/bridge-api';
import { createSessionCreationLimiter } from '../session-admission';
import { readDestination, xlnLoginMessage, type XlnDestination, type XlnLoginRequest } from './xln-login-message';

const REQUEST_SECONDS = 180;
const MAX_CODE_ATTEMPTS = 5;
const MAX_PENDING_LOGINS = 2_048;
const randomId = (): string => randomBytes(32).toString('hex');
const digest = (value: string): string => createHash('sha256').update(value).digest('hex');
const isId = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
type Options = {
  origin: string;
  walletUrl: string;
  secure: boolean;
  /** Throws when the network of this destination cannot pay it, so no wallet is asked to allow a useless address. */
  checkDestination(destination: XlnDestination): Promise<unknown>;
};
type Login = {
  request: XlnLoginRequest;
  browser: string;
  /** The network address that started it. */
  clientId: string;
  status: 'pending' | 'approved' | 'denied';
  runtimeId?: string;
  entityId?: string;
  code?: string;
  attempts: number;
  /** The account that asked its wallet to allow a withdrawal address. */
  userId?: string;
};

function readCookie(req: Request, name: string): string | null {
  const parts = req.headers.get('cookie')?.split(';') ?? [];
  const entry = parts.map(chunk => chunk.trim()).find(chunk => chunk.startsWith(name + '='));
  const value = entry?.slice(name.length + 1);
  return isId(value) ? digest(value) : null;
}

const reply = (data: unknown, status = 200): Response =>
  Response.json(data, { status, headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });
const failure = (error: string, status: number): Response => reply({ error }, status);

async function readBody(req: Request): Promise<Record<string, unknown> | null> {
  const reader = req.body?.getReader();
  if (!reader) return null;
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let text = '';
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > 2048) {
        await reader.cancel();
        return null;
      }
      text += decoder.decode(value, { stream: true });
    }
    const data: unknown = JSON.parse(text + decoder.decode());
    return typeof data === 'object' && data !== null && !Array.isArray(data) ? (data as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** A pending login lasts only as long as this custody process. Balances belong to the persisted Runtime owner. */
export class XlnLogin {
  private readonly logins = new Map<string, Login>();
  /** No shared allowance: a few addresses would use it up and keep everybody else out. `makeRoom` bounds the list. */
  private readonly admit = createSessionCreationLimiter({
    windowMs: 60_000,
    perClientLimit: 12,
    globalLimit: Number.POSITIVE_INFINITY,
    maxTrackedClients: 4096,
  });
  private readonly wallet: URL;
  readonly origin: string;
  private readonly sessionName: string;
  private readonly pendingName: string;

  constructor(
    private readonly store: CustodyStore,
    private readonly options: Options,
  ) {
    const bridge = new URL(options.origin);
    this.wallet = new URL(options.walletUrl);
    for (const url of [bridge, this.wallet]) {
      const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
      if (url.username || url.password || (url.protocol !== 'https:' && !(local && url.protocol === 'http:'))) {
        throw new Error('XLN_LOGIN_ORIGIN_INVALID');
      }
    }
    if (bridge.protocol === 'https:' && !options.secure) throw new Error('XLN_LOGIN_SECURE_COOKIE_REQUIRED');
    this.origin = bridge.origin;
    const prefix = options.secure ? '__Host-' : '';
    // Browsers share cookies between ports on the same host. Local demo and
    // custody use different databases and must not overwrite each other.
    const suffix = bridge.port ? '_' + bridge.port : '';
    this.sessionName = prefix + 'xln_bridge' + suffix;
    this.pendingName = this.sessionName + '_pending';
  }

  private cookie(res: Response, name: string, value: string, seconds: number): void {
    const flags = 'Path=/; HttpOnly; SameSite=Strict' + (this.options.secure ? '; Secure' : '');
    res.headers.append('Set-Cookie', `${name}=${value}; ${flags}; Max-Age=${seconds}`);
  }

  session(req: Request): SessionRecord | null {
    const token = readCookie(req, this.sessionName);
    return token ? this.store.getSessionByToken(token) : null;
  }

  /** This browser was signed in until the same wallet signed in somewhere else. */
  replaced(req: Request): boolean {
    const token = readCookie(req, this.sessionName);
    return token !== null && this.store.sessionReplaced(token);
  }

  private cancelPending(req: Request): void {
    const previous = readCookie(req, this.pendingName);
    const at = Date.now();
    for (const [id, login] of this.logins) {
      if (login.browser === previous || login.request.expiresAt <= at) this.logins.delete(id);
    }
  }

  /** Drops the oldest login of the address that holds the most, so a flood pushes out its own logins first. */
  private makeRoom(): void {
    if (this.logins.size < MAX_PENDING_LOGINS) return;
    const held = new Map<string, number>();
    for (const { clientId } of this.logins.values()) held.set(clientId, (held.get(clientId) ?? 0) + 1);
    const most = Math.max(...held.values());
    for (const [id, { clientId }] of this.logins) {
      if (held.get(clientId) !== most) continue;
      this.logins.delete(id);
      return;
    }
  }

  /** Without a destination this starts a login; with one it asks the wallet of the open session to allow it. */
  private async start(req: Request, clientId: string, wanted: unknown): Promise<Response> {
    if (!this.admit(clientId)) return failure('XLN_LOGIN_RATE_LIMITED', 429);
    const userId = wanted === undefined ? undefined : this.session(req)?.userId;
    let destination: XlnDestination | undefined;
    if (wanted !== undefined) {
      if (!userId) return failure('LOGIN_REQUIRED', 401);
      try {
        destination = readDestination({ ...(wanted as object), owner: this.store.runtimeId(userId) });
        await this.options.checkDestination(destination);
      } catch (error) {
        return failure(publicMessage(error), 400);
      }
      if (this.store.destinationApproved(userId, destination)) return reply({ approved: true });
    }
    this.cancelPending(req);
    this.makeRoom();
    const id = randomId();
    const browser = randomId();
    const expiresAt = Date.now() + REQUEST_SECONDS * 1000;
    const request = {
      id,
      expiresAt,
      origin: this.origin,
      walletOrigin: this.wallet.origin,
      ...(destination ? { destination } : {}),
    };
    this.logins.set(id, {
      request,
      browser: digest(browser),
      clientId,
      status: 'pending',
      attempts: 0,
      ...(userId ? { userId } : {}),
    });
    const walletUrl = new URL(this.wallet);
    walletUrl.hash = 'xln-login?' + new URLSearchParams({ bridge: this.origin, id });
    const response = reply({ id, expiresAt, walletUrl: walletUrl.href });
    this.cookie(response, this.pendingName, browser, REQUEST_SECONDS);
    return response;
  }

  private status(req: Request, login: Login): Response {
    if (login.browser !== readCookie(req, this.pendingName)) return failure('XLN_LOGIN_BROWSER_REQUIRED', 403);
    const response = reply({ status: login.status });
    if (login.status !== 'denied') return response;
    this.logins.delete(login.request.id);
    this.cookie(response, this.pendingName, '', 0);
    return response;
  }

  /**
   * Approval alone never opens a session. An attacker can start a login and send its link to a victim, so the
   * initiating browser must also present the code that only the approving wallet received.
   */
  private finish(req: Request, login: Login, code: unknown): Response {
    if (login.browser !== readCookie(req, this.pendingName)) return failure('XLN_LOGIN_BROWSER_REQUIRED', 403);
    if (login.status !== 'approved' || !login.runtimeId || !login.code)
      return failure('XLN_LOGIN_APPROVAL_REQUIRED', 409);
    if (code !== login.code) {
      login.attempts += 1;
      if (login.attempts >= MAX_CODE_ATTEMPTS) this.logins.delete(login.request.id);
      return failure('XLN_LOGIN_CODE_INVALID', 403);
    }
    const token = randomId();
    try {
      this.store.openWalletSession(login.runtimeId, digest(token), login.entityId);
    } catch (error) {
      if (error instanceof Error && error.message === 'CUSTODY_SESSION_CAPACITY_REACHED') {
        return failure(error.message, 503);
      }
      throw error;
    }
    this.logins.delete(login.request.id);
    const response = reply({ ok: true });
    this.cookie(response, this.sessionName, token, SESSION_SECONDS);
    this.cookie(response, this.pendingName, '', 0);
    return response;
  }

  private walletDecision(login: Login, body: Record<string, unknown>): Response {
    const { decision, runtimeId, signature } = body;
    if (
      (decision !== 'approved' && decision !== 'denied') ||
      typeof runtimeId !== 'string' ||
      !/^0x[0-9a-f]{40}$/.test(runtimeId) ||
      typeof signature !== 'string' ||
      !/^0x[0-9a-f]{130}$/i.test(signature)
    ) {
      return failure('XLN_LOGIN_PROOF_INVALID', 400);
    }
    const entityId = body['entityId'];
    if (
      entityId !== undefined &&
      (typeof entityId !== 'string' || !/^0x[0-9a-f]{64}$/.test(entityId) || decision !== 'approved')
    )
      return failure('XLN_LOGIN_PROOF_INVALID', 400);
    const message = xlnLoginMessage(login.request, runtimeId, decision, entityId);
    let signer: string;
    try {
      signer = verifyMessage(message, signature).toLowerCase();
    } catch {
      return failure('XLN_LOGIN_PROOF_INVALID', 400);
    }
    if (signer !== runtimeId) return failure('XLN_LOGIN_PROOF_INVALID', 403);
    const { destination } = login.request;
    if (destination) {
      if (!login.userId || runtimeId !== destination.owner || entityId) return failure('XLN_LOGIN_PROOF_INVALID', 403);
      if (decision === 'approved')
        this.store.approveDestination(login.userId, destination, JSON.stringify({ message, signature }));
      login.status = decision;
      return reply({ status: decision });
    }
    login.runtimeId = runtimeId;
    if (entityId) login.entityId = entityId;
    login.status = decision;
    if (decision === 'denied') return reply({ status: decision });
    login.code = randomInt(1_000_000).toString().padStart(6, '0');
    return reply({ status: decision, code: login.code });
  }

  private async post(req: Request, path: string, clientId: string): Promise<Response> {
    if (req.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase() !== 'application/json') {
      return failure('XLN_LOGIN_JSON_REQUIRED', 415);
    }
    const body = await readBody(req);
    if (!body) return failure('XLN_LOGIN_REQUEST_INVALID', 400);
    if (path === '/api/login/start') return this.start(req, clientId, body['destination']);
    if (path === '/api/logout') {
      this.cancelPending(req);
      const token = readCookie(req, this.sessionName);
      if (token) this.store.deleteSession(token);
      const response = reply({ ok: true });
      this.cookie(response, this.sessionName, '', 0);
      this.cookie(response, this.pendingName, '', 0);
      return response;
    }
    const id = body['id'];
    if (!isId(id)) return failure('XLN_LOGIN_REQUEST_INVALID', 400);
    const login = this.logins.get(id);
    if (!login || login.request.expiresAt <= Date.now()) {
      this.logins.delete(id);
      return path === '/api/login/status' ? reply({ status: 'expired' }) : failure('XLN_LOGIN_EXPIRED', 410);
    }
    if (path === '/api/login/status') return this.status(req, login);
    if (path === '/api/login/finish') return this.finish(req, login, body['code']);
    if (login.status !== 'pending') return failure('XLN_LOGIN_FINISHED', 409);
    if (path === '/api/login/request') return reply(login.request);
    return this.walletDecision(login, body);
  }

  async handle(req: Request, clientId: string): Promise<Response | null> {
    const path = new URL(req.url).pathname;
    const wallet = path === '/api/login/request' || path === '/api/login/decision';
    if (!wallet && !['/api/login/start', '/api/login/status', '/api/login/finish', '/api/logout'].includes(path))
      return null;
    const origin = wallet ? this.wallet.origin : this.origin;
    if (req.headers.get('origin') !== origin) return failure('XLN_LOGIN_ORIGIN_FORBIDDEN', 403);
    const site = req.headers.get('sec-fetch-site');
    if (!wallet && site && site !== 'same-origin') return failure('XLN_LOGIN_ORIGIN_FORBIDDEN', 403);
    const preflight = wallet && req.method === 'OPTIONS';
    if (!preflight && req.method !== 'POST') return failure('XLN_LOGIN_POST_REQUIRED', 405);
    const response = preflight ? new Response(null, { status: 204 }) : await this.post(req, path, clientId);
    if (wallet) {
      response.headers.set('Access-Control-Allow-Origin', origin);
      response.headers.set('Vary', 'Origin');
      if (preflight) {
        response.headers.set('Access-Control-Allow-Methods', 'POST');
        response.headers.set('Access-Control-Allow-Headers', 'Content-Type');
      }
    }
    return response;
  }
}
