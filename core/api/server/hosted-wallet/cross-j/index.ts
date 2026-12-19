import type { EntityReplica } from '../../../../entity/types';
import { keccakBytesHash } from '../../../../protocol/crypto/keccak-text';
import { encodeCanonicalConsensusBytes } from '../../../../protocol/serialization/binary-codec';
import { enqueueRuntimeInput } from '../../../../runtime';
import { withRuntimeCommittedRead } from '../../../../runtime/frame/lifecycle/writer-lock';
import { getHostedWalletBindings } from '../../../../runtime/j-submit/evm/hosted-wallet-binding';
import { requireRuntimeMempool } from '../../../../runtime/mempool/input-queue';
import type { RoutedEntityInput, RuntimeReplica } from '../../../../runtime/types';
import { runOrderId } from '../../../../scenarios/usdc-poc/journey/context';
import { requireHostedCommandReady } from '../command';
import { certifyHostedFrame, readFrameSubmission, waitForHostedFrameCommit } from '../commit';
import { hostedFrameReceipt, readHostedFrameReceipt, type HostedFrameLane, type HostedFrameSubmission } from '../receipt';
import {
  HostedWalletRequestError, type HostedCrossJFrameDraft, type HostedCrossJIntentDraft, type HostedCrossJPair, type Session,
} from '../session';
import { crossJAccountReadiness, prepareCrossJAccountPair, requireCrossJAccountPair } from './accounts';
import {
  assertCrossJTerms, crossJSigningRequest, prepareCrossJCommand, prepareCrossJIntent,
  readCrossJBody, verifyCrossJCommand, type CrossJTerms,
} from './intent';
import { readCrossJEvidence, readCrossJStatus, type ReadCrossJHubCommits } from './status';

const mapPair = <T, U>([target, source]: HostedCrossJPair<T>, map: (entry: T, index: 0 | 1) => U): [U, U] =>
  [map(target, 0), map(source, 1)];

const walletPair = (env: RuntimeReplica, wallet: string, session: Session, sourceId: unknown) => {
  const bindings = getHostedWalletBindings(env, wallet);
  const source = bindings.find(binding => binding.entityId === sourceId && binding.boardWeight === 1n);
  const target = bindings.find(binding => binding.boardWeight === 2n);
  if (bindings.length !== 2 || !source || !target || source.chainId === target.chainId || source.chainId !== session.chainId) {
    throw new HostedWalletRequestError(403, 'HOSTED_CROSS_J_WALLET_PAIR_INVALID');
  }
  const ordered: HostedCrossJPair<EntityReplica> = [target.replica, source.replica];
  return { source: source.replica, target: target.replica, ordered };
};

const requirePair = (body: Record<string, unknown>, key: string): HostedCrossJPair<unknown> => {
  const entries = body[key];
  if (!Array.isArray(entries) || entries.length !== 2) throw new HostedWalletRequestError(400, 'HOSTED_CROSS_J_PAIR_INVALID');
  return [entries[0], entries[1]];
};

const frameDrafts = (
  env: RuntimeReplica,
  frames: HostedCrossJPair<Awaited<ReturnType<typeof verifyCrossJCommand>> & { peer?: string | undefined }>,
) => {
  if (frames.some(frame => frame.status !== 'awaitingFrameSignatures')) return;
  return mapPair(frames, ({ entityId, digest, frame, peer }) => ({
    entityId, digest, draft: {
      frame, afterRuntimeHeight: env.state.height, ...(peer ? { targetEntityId: peer } : {}),
    },
  }));
};

const frameDraftsMatch = (drafts: HostedCrossJPair<HostedCrossJFrameDraft>, submissions: HostedCrossJPair<HostedFrameSubmission>) =>
  mapPair(drafts, (entry, index) => {
    const submission = submissions[index];
    return submission.entityId === entry.entityId && submission.digest === entry.digest &&
      submission.frameHash === entry.draft.frame.hash;
  }).every(Boolean);

const termsDigest = (terms: CrossJTerms) => keccakBytesHash(encodeCanonicalConsensusBytes(terms));

const assertPreparedIntent = async (env: RuntimeReplica, terms: CrossJTerms, intent: HostedCrossJIntentDraft) => {
  if (intent.termsDigest !== termsDigest(terms)) throw new HostedWalletRequestError(409, 'HOSTED_CROSS_J_TERMS_CHANGED');
  await assertCrossJTerms(env, terms, intent.route);
};

const readPairReceipt = async (
  env: RuntimeReplica, replicas: HostedCrossJPair<EntityReplica>, lane: HostedFrameLane,
  submissions: HostedCrossJPair<HostedFrameSubmission>,
) => {
  const receipts = await Promise.all(mapPair(submissions, (submission, index) =>
    readHostedFrameReceipt(env, replicas[index].signerId, lane, submission)));
  const [target, source] = receipts;
  if (!target || !source || target.runtimeHeight !== source.runtimeHeight) {
    throw new HostedWalletRequestError(409, 'HOSTED_CROSS_J_FRAMES_NOT_PREPARED');
  }
  return { status: 'committed', runtimeHeight: target.runtimeHeight, frames: receipts };
};

const committedRoute = (source: EntityReplica, runId: string) => {
  const orderId = runOrderId(source.entityId, runId);
  return source.state.crossJurisdictionSwaps?.get(orderId) ?? source.state.crossJurisdictionAuthorizations?.get(orderId);
};

const enqueuePair = (
  env: RuntimeReplica, replicas: HostedCrossJPair<EntityReplica>, drafts: HostedCrossJPair<HostedCrossJFrameDraft>,
  submissions: HostedCrossJPair<HostedFrameSubmission>, runId: string, queued?: HostedCrossJPair<RoutedEntityInput>,
) => {
  if (env.runtimeConfig.storage?.enabled === false) throw new HostedWalletRequestError(503, 'HOSTED_FRAME_WAL_REQUIRED');
  const mempool = requireRuntimeMempool(env);
  const entityInputs = mapPair(drafts, (entry, index) => {
    const certified = certifyHostedFrame(env, replicas[index], entry.draft, submissions[index].signatures);
    const original = queued?.[index];
    if (!original) return certified;
    // Keep the authenticated origin and exact pair marker. Runtime recognizes
    // the AccountInput inside the certified frame and admits both candidates.
    const { entityTxs: _raw, ...provenance } = original;
    return { ...provenance, ...certified };
  });
  const submitted = { runtimeTxs: [], entityInputs };
  const alreadyQueued = entityInputs.every(entry => mempool.entityInputs.some(input =>
    input.entityId === entry.entityId && input.proposedFrame?.hash === entry.proposedFrame.hash));
  if (!alreadyQueued) {
    if (queued) requireCrossJAccountPair(env, committedRoute(replicas[1], runId), queued);
    enqueueRuntimeInput(env, submitted);
  }
  return { submitted, afterHeight: drafts[0].draft.afterRuntimeHeight };
};

export const createHostedCrossJ = <Terms extends CrossJTerms>(
  wallet: string, runId: string,
  requireTerms: (env: RuntimeReplica) => Terms | Promise<Terms>,
  requireSource: (env: RuntimeReplica, terms: Terms) => unknown | Promise<unknown>,
  readHubCommits: ReadCrossJHubCommits,
) => {
  const readyTerms = async (env: RuntimeReplica, pair: ReturnType<typeof walletPair>) => {
    requireHostedCommandReady(env);
    const terms = await requireTerms(env);
    if (terms.runId !== runId || terms.source.entityId !== pair.source.entityId || terms.target.entityId !== pair.target.entityId) {
      throw new HostedWalletRequestError(409, 'HOSTED_CROSS_J_TERMS_CHANGED');
    }
    await requireSource(env, terms);
    return terms;
  };

  const commit = async (env: RuntimeReplica, session: Session, body: Record<string, unknown>, lane: HostedFrameLane) => {
    const submissions = mapPair(requirePair(body, 'frames'), entry => readFrameSubmission(readCrossJBody(entry,
      ['entityId', 'digest', 'frameHash', 'signatures'])));
    const candidate = await withRuntimeCommittedRead(env, async () => {
      const pair = walletPair(env, wallet, session, body['entityId']);
      if (mapPair(submissions, (entry, index) => entry.entityId !== pair.ordered[index].entityId).some(Boolean)) {
        throw new HostedWalletRequestError(400, 'HOSTED_CROSS_J_FRAME_ORDER');
      }
      const intent = lane === 'command' ? session.crossJ.intent : undefined;
      const account = lane === 'ack' ? session.crossJ.account : undefined;
      const frames = intent?.frames ?? account?.frames;
      if (!frames || !frameDraftsMatch(frames, submissions) ||
          mapPair(frames, (entry, index) => pair.ordered[index].state.height >= entry.draft.frame.height).some(Boolean)) {
        return { replicas: pair.ordered };
      }
      if (intent) await assertPreparedIntent(env, await readyTerms(env, pair), intent);
      return { write: enqueuePair(env, pair.ordered, frames, submissions, runId, account?.queued), frames };
    });
    if (!candidate.write) return readPairReceipt(env, candidate.replicas, lane, submissions);
    const runtimeHeight = await waitForHostedFrameCommit(env, candidate.write.submitted, candidate.write.afterHeight);
    return {
      status: 'committed', runtimeHeight,
      frames: candidate.frames.map(({ digest, draft }) => hostedFrameReceipt(digest, draft.frame, runtimeHeight)),
    };
  };

  const handle = (path: string, env: RuntimeReplica, session: Session, input: Record<string, unknown>) => {
    const stage = path === 'cross-j/verify' ? ['commands'] : path.endsWith('/commit') ? ['frames'] : [];
    const body = readCrossJBody(input, ['entityId', ...stage]);
    if (path === 'cross-j/commit') return commit(env, session, body, 'command');
    if (path === 'cross-j/accounts/commit') return commit(env, session, body, 'ack');
    return withRuntimeCommittedRead(env, async () => {
      const pair = walletPair(env, wallet, session, body['entityId']);
      const orderId = runOrderId(pair.source.entityId, runId);
      const route = committedRoute(pair.source, runId);
      if (path === 'cross-j/evidence') return readCrossJEvidence(env, runId, orderId, pair.source, pair.target, readHubCommits);
      if (path === 'cross-j/status') return {
        ...await readCrossJStatus(env, runId, orderId, pair.source, pair.target, readHubCommits),
        ...crossJAccountReadiness(env, route),
      };
      if (path === 'cross-j/accounts/prepare') {
        const { inputs: queued, opening } = requireCrossJAccountPair(env, route);
        const frames = await prepareCrossJAccountPair(env, pair.ordered, queued);
        requireCrossJAccountPair(env, route, queued);
        const drafts = frameDrafts(env, frames);
        if (drafts) session.crossJ.account = { frames: drafts, queued };
        return { route, opening, phase: queued[0].atomicCrossJurisdictionPair?.phase, frames };
      }
      if (route) throw new HostedWalletRequestError(409, 'HOSTED_CROSS_J_ALREADY_COMMITTED');
      const terms = await readyTerms(env, pair);
      if (path === 'cross-j/prepare') {
        const digest = termsDigest(terms);
        const existing = session.crossJ.intent;
        const intent = existing?.termsDigest === digest && (existing.route.expiresAt ?? 0) > Date.now()
          ? existing : { route: prepareCrossJIntent(env, terms), termsDigest: digest };
        await assertPreparedIntent(env, terms, intent);
        session.crossJ.intent = intent;
        const { route } = intent;
        return { route, commands: pair.ordered.map(replica => crossJSigningRequest(prepareCrossJCommand(env, replica, route))) };
      }
      const intent = session.crossJ.intent;
      if (!intent) throw new HostedWalletRequestError(409, 'HOSTED_CROSS_J_COMMANDS_NOT_PREPARED');
      await assertPreparedIntent(env, terms, intent);
      const proofs = requirePair(body, 'commands');
      const frames = await Promise.all(mapPair(pair.ordered, (replica, index) => verifyCrossJCommand(env, replica, intent.route, proofs[index])));
      const drafts = frameDrafts(env, frames);
      if (drafts) intent.frames = drafts;
      return { route: intent.route, frames };
    });
  };
  return { handle };
};
