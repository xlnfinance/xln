import { getHostedWalletBindings } from '../../../runtime/j-submit/evm/hosted-wallet-binding';
import { hostedDepositAmount } from '../../../runtime/j-submit/evm/hosted-wallet-batch';
import { createHostedApproval } from './approval';
import { getControlBodyErrorStatus, readCappedControlBytes } from '../control/auth';
import { prepareEntityTransactionForSigning } from '../../../entity/consensus/input/consensus';
import { requireBoundaryInteger, requireBoundaryRecord, requireExactBoundaryKeys } from '../../../protocol/boundary-validation';
import { serializeTaggedJson } from '../../../protocol/serialization';
import { withRuntimeCommittedRead } from '../../../runtime/frame/lifecycle/writer-lock';
import type { RuntimeReplica } from '../../../runtime/types';
import { prepareHostedCommand, requireHostedCommandReady, verifyHostedCommand } from './command';
import { commitHostedFrame } from './commit';
import { prepareHostedIngress, readHostedE2RIntent, verifyHostedIngress, type HostedIngress } from './e2r';
import { handleHostedE2RRpc, prepareHostedIngressTransaction } from './e2r-wire';
import { prepareHostedAck } from './ack';
import { createHostedCrossJ } from './cross-j';
import { hostedAnchorBootstrapPending, prepareHostedJAnchor, verifyHostedJAnchor } from './j-prefix/j-anchor';
import { attestHostedJPrefix } from './j-prefix/attest';
import { verifyHostedJEvent } from './j-prefix/j-event';
import { prepareHostedJPrefix } from './j-prefix/prepare';
import { buildHostedFrameManifest } from './manifest';
import { createHostedJourney, readHostedJourneyOperator } from './journey';
import { journeyTermsDigest } from './journey/authorization';
import { readHostedJourneyHubCommits } from './journey/market';
import { hostedR2CStatus, requireHostedCertifiedDeposit, requireHostedR2C } from './r2c/status';
import type { HostedFrameLane } from './receipt';
import { prepareHostedRoute, publishHostedRoute } from './route';
import { getRuntimeCommandReadiness } from '../../../runtime/replica/lifecycle';
import { createHostedWalletSessions, HostedWalletRequestError, type HostedWalletOptions, type HostedFrameDraft, type Session } from './session';

const root = '/api/hosted-wallet';
const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' };
const frameCommitLanes = new Map<string, HostedFrameLane>([
  ['command/commit', 'command'], ['ack/commit', 'ack'], ['j-prefix/j-event/commit', 'j-event'],
  ['j-anchor/commit', 'j-anchor'],
]);
const anchorStatusPaths = new Set(['journey/status', 'journey/targets', 'r2c/status']);
const crossJPaths = new Set([
  'cross-j/prepare', 'cross-j/verify', 'cross-j/commit', 'cross-j/status', 'cross-j/evidence',
  'cross-j/accounts/prepare', 'cross-j/accounts/commit',
]);
const payoutPaths = new Set(['journey/status', 'cover/prepare', 'cover/verify', 'withdrawal/prepare', 'withdrawal/verify', 'withdrawal/transaction']);
const ingressPaths = new Map<string, HostedIngress>([
  ['e2r/prepare', 'e2r'], ['e2r/verify', 'e2r'], ['e2r/transaction', 'e2r'],
  ['r2c/prepare', 'r2c'], ['r2c/verify', 'r2c'], ['r2c/transaction', 'r2c'],
]);

export const readHostedWalletOptions = (env: Readonly<Record<string, string | undefined>>): HostedWalletOptions | undefined => {
  const origin = env['XLN_HOSTED_WALLET_ORIGIN'];
  const walletAddress = env['XLN_HOSTED_WALLET_EOA'];
  const runId = env['XLN_HOSTED_WALLET_RUN_ID'];
  const journey = readHostedJourneyOperator(env);
  if (!origin && !walletAddress && !runId && !journey) return undefined;
  if (!origin || !walletAddress || !runId) throw new Error('HOSTED_WALLET_CONFIGURATION_INCOMPLETE');
  return { origin, walletAddress, runId, ...(journey ? { journey } : {}) };
};

const json = (body: unknown, status = 200, cookie?: string): Response =>
  new Response(serializeTaggedJson(body), {
    status, headers: cookie ? { ...JSON_HEADERS, 'set-cookie': cookie } : JSON_HEADERS,
  });

const readWalletBody = async (request: Request): Promise<Record<string, unknown>> => {
  try {
    const bytes = await readCappedControlBytes(request, 4_096);
    return requireBoundaryRecord(JSON.parse(new TextDecoder().decode(bytes)), 'HOSTED_WALLET_BODY_INVALID');
  } catch (error) {
    throw new HostedWalletRequestError(getControlBodyErrorStatus(error, 400), 'HOSTED_WALLET_BODY_INVALID');
  }
};

const readChallengeChain = (body: Record<string, unknown>): number => {
  try {
    requireExactBoundaryKeys(body, ['chainId'], [], 'HOSTED_WALLET_CHALLENGE_FIELDS_INVALID');
    return requireBoundaryInteger(body['chainId'], 'HOSTED_WALLET_CHAIN_INVALID', 1);
  } catch {
    throw new HostedWalletRequestError(400, 'HOSTED_WALLET_CHALLENGE_FIELDS_INVALID');
  }
};

const readLoginProof = (body: Record<string, unknown>) => {
  const { nonce, signature } = body;
  if (Object.keys(body).length !== 2 || typeof nonce !== 'string' || !/^[a-f0-9]{64}$/.test(nonce)
    || typeof signature !== 'string' || !/^0x[0-9a-f]{130}$/i.test(signature)) {
    throw new HostedWalletRequestError(400, 'HOSTED_WALLET_LOGIN_FIELDS_INVALID');
  }
  return { nonce, signature };
};

const prepareCommandFrame = async (env: RuntimeReplica, wallet: string, session: Session, body: Record<string, unknown>) => {
  const entityId = body['entityId'];
  const command = typeof entityId === 'string' ? session.preparedCommands.get(entityId) : undefined;
  if (!command || command.digest !== body['digest']) {
    throw new HostedWalletRequestError(409, 'HOSTED_COMMAND_NOT_PREPARED');
  }
  const verified = verifyHostedCommand(env, wallet, body);
  const candidate = await prepareEntityTransactionForSigning(env, verified.replica, verified.command);
  if (candidate.kind !== 'prepared') throw new HostedWalletRequestError(409, candidate.reason);
  const prepared = buildHostedFrameManifest(verified.replica, verified.targetEntityId, candidate);
  if (prepared.status === 'awaitingFrameSignatures') {
    command.draft = {
      frame: prepared.frame,
      afterRuntimeHeight: env.state.height,
      targetEntityId: verified.targetEntityId,
    };
  }
  return { digest: verified.digest, command: verified.command, ...prepared };
};

const createHostedIngress = (walletAddress: string, runId: string, journey: ReturnType<typeof createHostedJourney> | undefined) => {
  const checkIngress = async (env: RuntimeReplica, operation: HostedIngress) => {
    if (!journey) {
      if (operation === 'r2c') throw new HostedWalletRequestError(403, 'HOSTED_R2C_AUTHORITY_REQUIRED');
      return;
    }
    const terms = await journey.requireStep(env, operation);
    if (operation === 'r2c') await requireHostedCertifiedDeposit(env, walletAddress, runId, terms.source);
    return terms;
  };

  const handle = async (env: RuntimeReplica, session: Session, body: Record<string, unknown>, path: string, operation: HostedIngress) => {
    if (path.endsWith('/transaction'))
      return prepareHostedIngressTransaction(env, walletAddress, session, body, operation, journey);
    requireHostedCommandReady(env);
    const signed = path.endsWith('/verify');
    const intent = readHostedE2RIntent(body, signed, operation);
    // The preview binds the command to the signed grant. Verify and commit
    // revalidate live economics before accepting any signed input.
    const preview = !signed && operation === 'r2c' ? journey?.r2cPreview() : undefined;
    const terms = preview?.terms ?? await checkIngress(env, operation);
    if (terms && (session.chainId !== terms.source.chainId || intent.entityId !== terms.source.entityId ||
      intent.tokenId !== terms.source.tokenId || intent.amount !== hostedDepositAmount ||
      (operation === 'r2c' && intent.counterpartyId !== terms.source.hubEntityId)))
      throw new HostedWalletRequestError(409, 'HOSTED_JOURNEY_INGRESS_CHANGED');
    const scope = terms && operation === 'r2c'
      ? { tokenId: terms.source.tokenId, termsDigest: preview?.digest ?? journeyTermsDigest(terms) } : undefined;
    if (signed) return verifyHostedIngress(env, walletAddress, session, body, operation, scope);
    if (preview) await requireHostedCertifiedDeposit(env, walletAddress, runId, preview.terms.source);
    const prepared = await prepareHostedIngress(env, walletAddress, session, body, operation, scope);
    if (!preview) return prepared;
    if (journey?.r2cPreview().terms !== preview.terms)
      throw new HostedWalletRequestError(409, 'HOSTED_JOURNEY_TERMS_CHANGED');
    return { ...prepared, authorization: preview };
  };

  const requireDraft = async (env: RuntimeReplica, draft: HostedFrameDraft) => {
    if (!draft.ingress) return;
    const terms = await checkIngress(env, draft.ingress);
    if (draft.ingress === 'r2c' && (!terms || journeyTermsDigest(terms) !== draft.ingressTermsDigest))
      throw new HostedWalletRequestError(409, 'HOSTED_JOURNEY_TERMS_CHANGED');
  };
  return { handle, requireDraft };
};

export const createHostedWalletApi = (options: HostedWalletOptions) => {
  const sessions = createHostedWalletSessions(options);
  const { walletAddress, runId } = sessions;
  const operator = options.journey;
  const journey = operator ? createHostedJourney(operator, walletAddress, runId) : undefined;
  const approval = createHostedApproval(walletAddress, runId, journey);
  const ingress = createHostedIngress(walletAddress, runId, journey);
  const crossJ = journey && operator ? createHostedCrossJ(walletAddress, runId, env => journey.requireStep(env, 'cross-j'),
    (env, terms) => requireHostedR2C(env, walletAddress, runId, terms.source),
    (_env, legs) => readHostedJourneyHubCommits(operator, legs)) : undefined;
  const sessionView = (env: RuntimeReplica) => ({
    runtimeId: env.runtimeId, walletAddress, runId, ...(journey ? { crossJ: true } : {}),
    entities: getHostedWalletBindings(env, walletAddress).map(({ replica: _replica, jurisdictionName: _name, ...binding }) => binding),
  });

  const dispatch = async (request: Request, path: string, env: RuntimeReplica, runtimeId: string, body: Record<string, unknown>) => {
    const available = (chainId: number) => getHostedWalletBindings(env, walletAddress).some(binding => binding.chainId === chainId);
    if (path === 'challenge') {
      const chainId = readChallengeChain(body);
      if (!available(chainId)) throw new HostedWalletRequestError(403, 'HOSTED_WALLET_CHAIN_NOT_BOUND');
      return json(sessions.issue(runtimeId, chainId));
    }
    if (path === 'login') {
      const { nonce, signature } = readLoginProof(body);
      return json(sessionView(env), 200, sessions.verify(runtimeId, nonce, signature, available));
    }
    const session = sessions.requireSession(request, runtimeId, available);
    if (path === 'session') return json(sessionView(env));
    if (path === 'j-anchor/prepare') return json(prepareHostedJAnchor(env, walletAddress, session, body));
    if (hostedAnchorBootstrapPending(env, walletAddress) && !anchorStatusPaths.has(path)) {
      throw new HostedWalletRequestError(409, 'HOSTED_J_ANCHOR_REQUIRED');
    }
    if (journey && path === 'journey/status') {
      // Fresh operators publish their first maker order only after funding.
      // No quote exists during catch-up. Existing Accounts must still reconcile.
      if (getRuntimeCommandReadiness(env).reason === 'j-catchup' && !Object.keys(body).length) {
        const bindings = getHostedWalletBindings(env, walletAddress);
        if (bindings.length === 2 && bindings.every(b => b.replica.state.accounts.size === 0))
          return json({ runId, runtimeId, status: 'preparing-market' }, 202);
      }
      return json(await journey.status(env, session, body));
    }
    if (journey && path === 'withdrawal/transaction')
      return json(await prepareHostedIngressTransaction(env, walletAddress, session, body, 'withdrawal', journey));
    if (journey && payoutPaths.has(path))
      return json(await journey.payoutCommand(env, session, body, path.startsWith('cover/') ? 'cover' : 'withdrawal', path.endsWith('/verify')));
    if (journey && path === 'journey/targets') return json(await journey.targets(env, body));
    if (journey && path === 'journey/terms') return json(await journey.terms(env, session, body));
    if (journey && path === 'journey/authorize') return json(await journey.authorize(env, session, body));
    if (journey && path === 'r2c/status') return json(await hostedR2CStatus(env, walletAddress, runId, session, body));
    if (path === 'e2r/approval') return json(await approval.prepare(env, session, body));
    if (path === 'route/prepare') return json(await prepareHostedRoute(env, walletAddress, session, body));
    if (path === 'route/publish') return json(await publishHostedRoute(env, walletAddress, session, body));
    if (path === 'ack/prepare') return json(await prepareHostedAck(env, walletAddress, session, body));
    if (path === 'j-prefix/prepare') return json(prepareHostedJPrefix(env, walletAddress, runId, session, body));
    if (path === 'j-prefix/j-event/verify') return json(await verifyHostedJEvent(env, walletAddress, session, body));
    const operation = ingressPaths.get(path);
    if (operation) return json(await ingress.handle(env, session, body, path, operation));
    requireHostedCommandReady(env);
    if (path === 'command/prepare') {
      const prepared = prepareHostedCommand(env, walletAddress, body);
      if (session.preparedCommands.get(prepared.command.entityId)?.digest !== prepared.digest) {
        session.preparedCommands.set(prepared.command.entityId, { digest: prepared.digest });
      }
      return json(prepared);
    }
    return json(await prepareCommandFrame(env, walletAddress, session, body));
  };

  const handle = async (request: Request, pathname: string, env: RuntimeReplica | null): Promise<Response | null> => {
    if (!pathname.startsWith(`${root}/`)) return null;
    const path = pathname.slice(root.length + 1);
    const rpcChain = /^e2r\/rpc\/([1-9][0-9]{0,15})$/.exec(path);
    if (rpcChain) {
      if (!env?.runtimeId) return json({ error: 'HOSTED_WALLET_RUNTIME_NOT_READY' }, 503);
      return handleHostedE2RRpc(env, walletAddress, Number(rpcChain[1]), request, approval.accept, journey);
    }
    const method = path === 'session' ? 'GET' : 'POST';
    const headersOrigin = request.headers.get('origin');
    const frameLane = frameCommitLanes.get(path);
    const crossJPath = crossJ && crossJPaths.has(path);
    const journeyPath = journey && (payoutPaths.has(path) || ['journey/targets', 'journey/terms', 'journey/authorize', 'r2c/status'].includes(path));
    try {
      const verifyAnchor = path === 'j-anchor/verify';
      if (!frameLane && !crossJPath && !journeyPath && !ingressPaths.has(path) && !verifyAnchor &&
        !['challenge', 'login', 'session', 'command/prepare', 'command/verify', 'route/prepare', 'route/publish',
        'ack/prepare', 'e2r/approval', 'j-anchor/prepare', 'j-prefix/prepare', 'j-prefix/attest',
        'j-prefix/j-event/verify'].includes(path)) {
        return json({ error: 'HOSTED_WALLET_PATH_UNKNOWN' }, 404);
      }
      if (request.method !== method) return json({ error: 'HOSTED_WALLET_METHOD_INVALID' }, 405);
      if ((method === 'POST' || headersOrigin !== null) && headersOrigin !== sessions.origin) {
        return json({ error: 'HOSTED_WALLET_ORIGIN_MISMATCH' }, 403);
      }
      const runtimeId = env?.runtimeId;
      if (!env || !runtimeId) return json({ error: 'HOSTED_WALLET_RUNTIME_NOT_READY' }, 503);
      const body = method === 'POST' ? await readWalletBody(request) : {};
      if (frameLane || path === 'j-prefix/attest' || crossJPath || verifyAnchor) {
        const session = await withRuntimeCommittedRead(env, () => {
          const current = sessions.requireSession(
            request, runtimeId, chainId => getHostedWalletBindings(env, walletAddress).some(binding => binding.chainId === chainId),
          );
          if (!frameLane && !verifyAnchor && hostedAnchorBootstrapPending(env, walletAddress)) {
            throw new HostedWalletRequestError(409, 'HOSTED_J_ANCHOR_REQUIRED');
          }
          return current;
        });
        if (verifyAnchor) return json(await verifyHostedJAnchor(env, walletAddress, session, body));
        if (frameLane) return json(await commitHostedFrame(env, walletAddress, session, frameLane, body, async draft => {
          await ingress.requireDraft(env, draft);
          if (draft.payout && journey) {
            const terms = await journey.requireStep(env, draft.payout.step);
            if (Date.now() >= terms.expiresAt)
              throw new HostedWalletRequestError(409, 'HOSTED_JOURNEY_AUTHORITY_EXPIRED');
            if (journeyTermsDigest(terms) !== draft.payout.termsDigest)
              throw new HostedWalletRequestError(409, 'HOSTED_PAYOUT_AUTHORITY_CHANGED');
          }
        }));
        if (crossJPath) return json(await crossJ.handle(path, env, session, body));
        return json(await attestHostedJPrefix(env, walletAddress, runId, session, body));
      }
      return await withRuntimeCommittedRead(env, () => dispatch(request, path, env, runtimeId, body));
    } catch (error) {
      if (!(error instanceof HostedWalletRequestError)) throw error;
      return json({ error: error.code }, error.status);
    }
  };
  return Object.assign(handle, { resumeApprovals: approval.resume });
};
