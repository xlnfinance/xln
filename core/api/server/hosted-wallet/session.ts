import { randomBytes } from 'node:crypto';
import { getAddress, verifyMessage } from 'ethers';
import type { EntityFrame } from '../../../entity/types';
import type { Profile } from '../../../entity/profile';
import { getHostedWalletBindings } from '../../../runtime/j-submit/evm/hosted-wallet-binding';
import type { RoutedEntityInput, RuntimeReplica } from '../../../runtime/types';
import type { CrossJurisdictionSwapRoute } from '../../../types/cross-jurisdiction';
import type { HostedJourneyOperator } from './journey';

const CHALLENGE_TTL_MS = 5 * 60_000;
const SESSION_TTL_MS = 30 * 60_000;
const MAX_ACTIVE_RECORDS = 64;

export type HostedWalletOptions = Readonly<{
  origin: string;
  walletAddress: string;
  runId: string;
  journey?: HostedJourneyOperator;
}>;

export class HostedWalletRequestError extends Error {
  constructor(readonly status: number, readonly code: string) {
    super(code);
  }
}

type WalletGrant = Readonly<{ runtimeId: string; expiresAt: number; chainId: number }>;
type Challenge = WalletGrant & Readonly<{ message: string }>;
export type HostedFrameDraft = Readonly<{
  frame: EntityFrame;
  afterRuntimeHeight: number;
  targetEntityId?: string;
  ingress?: 'e2r' | 'r2c';
  ingressTermsDigest?: string;
  payout?: Readonly<{ step: 'cover' | 'withdrawal'; termsDigest: string }>;
}>;
type HostedFrameDrafts = Map<string, { digest: string; termsDigest?: string; draft?: HostedFrameDraft }>;
export type HostedCrossJPair<T> = readonly [target: T, source: T];
export type HostedCrossJFrameDraft = Readonly<{ entityId: string; digest: string; draft: HostedFrameDraft }>;
export type HostedCrossJIntentDraft = {
  route: CrossJurisdictionSwapRoute;
  termsDigest: string;
  frames?: HostedCrossJPair<HostedCrossJFrameDraft>;
};
export type Session = WalletGrant & Readonly<{
  paired: boolean;
  preparedCommands: HostedFrameDrafts;
  preparedAcks: HostedFrameDrafts;
  preparedJEvents: HostedFrameDrafts;
  preparedJAnchors: HostedFrameDrafts;
  preparedProfiles: Map<string, Profile>;
  crossJ: {
    intent?: HostedCrossJIntentDraft;
    account?: Readonly<{ frames: HostedCrossJPair<HostedCrossJFrameDraft>; queued: HostedCrossJPair<RoutedEntityInput> }>;
  };
}>;

export const readHostedSessionBinding = (env: RuntimeReplica, wallet: string, session: Session, entityId: string) => {
  const bindings = getHostedWalletBindings(env, wallet);
  const source = bindings.find(entry => entry.boardWeight === 1n);
  const target = bindings.find(entry => entry.boardWeight === 2n);
  const paired = session.paired && bindings.length === 2 && source && target && source.chainId !== target.chainId;
  return bindings.find(entry => entry.entityId === entityId && (entry.chainId === session.chainId || paired));
};

const issueToken = (): string => randomBytes(32).toString('hex');
const tokenPattern = /^[a-f0-9]{64}$/;

const prune = (records: Map<string, WalletGrant>, now: number): void => {
  for (const [token, record] of records) {
    if (record.expiresAt <= now) records.delete(token);
  }
};

const isLoopback = (hostname: string): boolean =>
  hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';

/** Issue exact ERC-4361 messages, then verify the saved message instead of
 * parsing a client-supplied origin, nonce or expiration. Sessions only scope
 * browser access. Each Entity command still needs its own signature.
 */
export const createHostedWalletSessions = (options: HostedWalletOptions) => {
  const origin = new URL(options.origin);
  const secure = origin.protocol === 'https:';
  if (origin.origin !== options.origin || (!secure && (origin.protocol !== 'http:' || !isLoopback(origin.hostname)))) {
    throw new Error('HOSTED_WALLET_ORIGIN_INVALID');
  }
  const address = getAddress(options.walletAddress);
  if (!/^[a-zA-Z0-9._-]{1,128}$/.test(options.runId)) throw new Error('HOSTED_WALLET_RUN_ID_INVALID');
  const challenges = new Map<string, Challenge>();
  const sessions = new Map<string, Session>();
  const cookieName = secure ? '__Host-xln-wallet' : 'xln-wallet';

  const issue = (runtimeId: string, chainId: number) => {
    const now = Date.now();
    prune(challenges, now);
    if (challenges.size >= MAX_ACTIVE_RECORDS) throw new HostedWalletRequestError(429, 'HOSTED_WALLET_CHALLENGE_CAPACITY');
    const nonce = issueToken();
    const expiresAt = now + CHALLENGE_TTL_MS;
    const message = [
      `${origin.origin} wants you to sign in with your Ethereum account:`,
      address, '', 'Sign in to this XLN Runtime.', '',
      `URI: ${origin.origin}/api/hosted-wallet/session`,
      'Version: 1', `Chain ID: ${chainId}`, `Nonce: ${nonce}`,
      `Issued At: ${new Date(now).toISOString()}`,
      `Expiration Time: ${new Date(expiresAt).toISOString()}`,
      `Request ID: ${options.runId}`,
    ].join('\n');
    challenges.set(nonce, { runtimeId, expiresAt, message, chainId });
    return { nonce, message };
  };

  const verify = (runtimeId: string, nonce: string, signature: string, chainAvailable: (chainId: number) => boolean): string => {
    const now = Date.now();
    prune(challenges, now);
    const challenge = challenges.get(nonce);
    if (!challenge || challenge.runtimeId !== runtimeId || !chainAvailable(challenge.chainId)) {
      throw new HostedWalletRequestError(401, 'HOSTED_WALLET_CHALLENGE_INVALID');
    }
    let signer: string;
    try { signer = verifyMessage(challenge.message, signature); }
    catch { throw new HostedWalletRequestError(401, 'HOSTED_WALLET_LOGIN_SIGNATURE_INVALID'); }
    if (signer !== address) throw new HostedWalletRequestError(401, 'HOSTED_WALLET_LOGIN_SIGNATURE_INVALID');
    prune(sessions, now);
    if (sessions.size >= MAX_ACTIVE_RECORDS) throw new HostedWalletRequestError(429, 'HOSTED_WALLET_SESSION_CAPACITY');
    challenges.delete(nonce);
    const token = issueToken();
    sessions.set(token, {
      runtimeId, expiresAt: now + SESSION_TTL_MS, chainId: challenge.chainId,
      paired: Boolean(options.journey),
      preparedCommands: new Map(), preparedAcks: new Map(), preparedJEvents: new Map(),
      preparedJAnchors: new Map(), preparedProfiles: new Map(),
      crossJ: {},
    });
    return `${cookieName}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${SESSION_TTL_MS / 1_000}${secure ? '; Secure' : ''}`;
  };

  const requireSession = (request: Request, runtimeId: string, chainAvailable: (chainId: number) => boolean): Session => {
    prune(sessions, Date.now());
    const cookies = request.headers.get('cookie')?.split(';') ?? [];
    const tokens = cookies.map(cookie => cookie.trim()).filter(cookie => cookie.startsWith(`${cookieName}=`));
    const token = tokens.length === 1 ? tokens[0]?.slice(cookieName.length + 1) ?? '' : '';
    const session = tokenPattern.test(token) ? sessions.get(token) : undefined;
    if (!session || session.runtimeId !== runtimeId || !chainAvailable(session.chainId)) {
      throw new HostedWalletRequestError(401, 'HOSTED_WALLET_SESSION_REQUIRED');
    }
    return session;
  };

  return { origin: origin.origin, walletAddress: address.toLowerCase(), runId: options.runId, issue, verify, requireSession };
};
