import { getControlBodyErrorStatus, readCappedControlBytes } from '../control/auth';
import { prepareEntityTransactionForSigning } from '../../../entity/consensus/input/consensus';
import { requireBoundaryInteger, requireBoundaryRecord, requireExactBoundaryKeys } from '../../../protocol/boundary-validation';
import { serializeTaggedJson } from '../../../protocol/serialization';
import { withRuntimeCommittedRead } from '../../../runtime/frame/lifecycle/writer-lock';
import type { RuntimeReplica } from '../../../runtime/types';
import { getHostedWalletBindings, prepareHostedCommand, requireHostedCommandReady, verifyHostedCommand } from './command';
import { commitHostedFrame } from './commit';
import { prepareHostedE2R, verifyHostedE2R } from './e2r';
import { handleHostedE2RRpc, prepareHostedE2RTransaction } from './e2r-wire';
import { prepareHostedAck } from './ack';
import { attestHostedJPrefix } from './j-prefix/attest';
import { verifyHostedJEvent } from './j-prefix/j-event';
import { prepareHostedJPrefix } from './j-prefix/prepare';
import { buildHostedFrameManifest } from './manifest';
import type { HostedFrameLane } from './receipt';
import { prepareHostedRoute, publishHostedRoute } from './route';
import { createHostedWalletSessions, HostedWalletRequestError, type HostedWalletOptions } from './session';

const root = '/api/hosted-wallet';
const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' };
const frameCommitLanes = new Map<string, HostedFrameLane>([
  ['command/commit', 'command'], ['ack/commit', 'ack'], ['j-prefix/j-event/commit', 'j-event'],
]);

export const readHostedWalletOptions = (env: Readonly<Record<string, string | undefined>>): HostedWalletOptions | undefined => {
  const origin = env['XLN_HOSTED_WALLET_ORIGIN'];
  const walletAddress = env['XLN_HOSTED_WALLET_EOA'];
  const runId = env['XLN_HOSTED_WALLET_RUN_ID'];
  if (!origin && !walletAddress && !runId) return undefined;
  if (!origin || !walletAddress || !runId) throw new Error('HOSTED_WALLET_CONFIGURATION_INCOMPLETE');
  return { origin, walletAddress, runId };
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

export const createHostedWalletApi = (options: HostedWalletOptions) => {
  const sessions = createHostedWalletSessions(options);
  const { walletAddress, runId } = sessions;
  const sessionView = (env: RuntimeReplica) => ({
    runtimeId: env.runtimeId, walletAddress, runId,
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
    if (path === 'route/prepare') return json(await prepareHostedRoute(env, walletAddress, session, body));
    if (path === 'route/publish') return json(await publishHostedRoute(env, walletAddress, session, body));
    if (path === 'ack/prepare') return json(await prepareHostedAck(env, walletAddress, session, body));
    if (path === 'j-prefix/prepare') return json(prepareHostedJPrefix(env, walletAddress, runId, session, body));
    if (path === 'j-prefix/j-event/verify') return json(await verifyHostedJEvent(env, walletAddress, session, body));
    if (path === 'e2r/transaction') return json(await prepareHostedE2RTransaction(env, walletAddress, session, body));
    requireHostedCommandReady(env);
    if (path === 'e2r/prepare') return json(await prepareHostedE2R(env, walletAddress, session, body));
    if (path === 'e2r/verify') return json(await verifyHostedE2R(env, walletAddress, session, body));
    if (path === 'command/prepare') {
      const prepared = prepareHostedCommand(env, walletAddress, body);
      if (session.preparedCommands.get(prepared.command.entityId)?.digest !== prepared.digest) {
        session.preparedCommands.set(prepared.command.entityId, { digest: prepared.digest });
      }
      return json(prepared);
    }
    const entityId = body['entityId'];
    const command = typeof entityId === 'string' ? session.preparedCommands.get(entityId) : undefined;
    if (!command || command.digest !== body['digest']) {
      throw new HostedWalletRequestError(409, 'HOSTED_COMMAND_NOT_PREPARED');
    }
    const verified = verifyHostedCommand(env, walletAddress, body);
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
    return json({ digest: verified.digest, command: verified.command, ...prepared });
  };

  return async (request: Request, pathname: string, env: RuntimeReplica | null): Promise<Response | null> => {
    if (!pathname.startsWith(`${root}/`)) return null;
    const path = pathname.slice(root.length + 1);
    const rpcChain = /^e2r\/rpc\/([1-9][0-9]{0,15})$/.exec(path);
    if (rpcChain) {
      if (!env?.runtimeId) return json({ error: 'HOSTED_WALLET_RUNTIME_NOT_READY' }, 503);
      return handleHostedE2RRpc(env, walletAddress, Number(rpcChain[1]), request);
    }
    const method = path === 'session' ? 'GET' : 'POST';
    const headersOrigin = request.headers.get('origin');
    const frameLane = frameCommitLanes.get(path);
    try {
      if (!frameLane && !['challenge', 'login', 'session', 'command/prepare', 'command/verify', 'route/prepare', 'route/publish',
        'ack/prepare', 'e2r/prepare', 'e2r/verify', 'e2r/transaction', 'j-prefix/prepare', 'j-prefix/attest',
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
      if (frameLane || path === 'j-prefix/attest') {
        const session = await withRuntimeCommittedRead(env, () => sessions.requireSession(
          request, runtimeId, chainId => getHostedWalletBindings(env, walletAddress).some(binding => binding.chainId === chainId),
        ));
        if (frameLane) return json(await commitHostedFrame(env, walletAddress, session, frameLane, body));
        return json(await attestHostedJPrefix(env, walletAddress, runId, session, body));
      }
      return await withRuntimeCommittedRead(env, () => dispatch(request, path, env, runtimeId, body));
    } catch (error) {
      if (!(error instanceof HostedWalletRequestError)) throw error;
      return json({ error: error.message }, error.status);
    }
  };
};
