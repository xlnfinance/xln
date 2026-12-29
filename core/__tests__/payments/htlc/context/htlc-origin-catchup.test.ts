import { advanceEntityCommandNonce, buildSignedEntityCommand, prepareLocallyAuthoredEntityTxs } from '../../../../entity/command';
import { setFailFastErrors } from '../../../../support/logger';
import {
  createEmptyEnv,
  closeRuntimeDb,
  closeInfraDb,
  loadEnvFromDB,
  readPersistedFrameJournal,
  processRuntime,
} from '../../../../runtime';
import { deriveSignerAddressSync, deriveSignerKeySync, registerSignerKey, signAccountFrame } from '../../../../account/crypto';
import { hexlify } from 'ethers';
import { applyEntityInput } from '../../../../entity/consensus';
import { signedEntityCommandTx } from '../../../../entity/command/command-codec';
import { deriveEntityEncryptionPublicKey } from '../../../../entity/auth/crypto';
import { buildEntityTransactionProposalAction, hashEntityProposalAction } from '../../../../entity/auth/authorization';
import { computeProfileHash, signProfileRuntimeRoute } from '../../../../entity/profile/profile-signing';
import { buildQuorumHanko } from '../../../../hanko/signing';
import { getProfileAuthorityRefusal } from '../../../../entity/consensus/frame/infra-context-validation';
import { createEntityFrameWirePrefixMeter } from '../../../../entity/consensus/frame';
import { fitMeasuredEntityPrefix } from '../../../../entity/consensus/proposal/wire-prefix';
import { fitEntityProposalToWireBudget } from '../../../../entity/consensus/proposal/wire-budget';
import { createEntityProposalFixture } from '../../../helpers/entity-proposal-fixture';
import { generateLazyEntityId } from '../../../../entity/factory';
import { resolveScenarioBoardSigner } from '../../../../scenarios/harness/boot';
import { htlcLazy } from '../../../../scenarios/payments/htlc-lazy';
import {
  commitRuntimeInput,
  converge,
  findReplica,
  getOffdelta,
  enableStrictScenario,
} from '../../../../scenarios/harness/helpers';
import { quoteHtlcPaymentRoute } from '../../../../pathfinding/htlc-quote';
import { expect, test } from 'bun:test';
import { findHtlcFrameOwner, getEffectiveHtlcFrameTxs, materializeHtlcPreparedInfraContext } from '../../../../books/pay/materialize-context';
import {
  hashRawHtlcPaymentTx,
  assertOriginatedHtlcPayments,
  materializeOriginatedHtlcPayments,
} from '../../../../books/pay/payment-admission';
import type { Profile } from '../../../../entity/profile';
import type { AccountTx } from '../../../../types/account';
import type { EntityTx } from '../../../../types/entity-tx';
import { addr, entity, makeAccount, makeJurisdiction, makeState } from '../../../helpers/cross-j';

test('a payment belongs to the vote that first reaches quorum within one frame', async () => {
  const source = entity('a1');
  const target = entity('a2');
  const [a, b, c] = [addr('11'), addr('22'), addr('33')];
  const state = makeState(source, a, makeJurisdiction('htlc-quorum', 31337, '33', '44'), target);
  state.config = { ...state.config, validators: [a, b, c], shares: { [a]: 1n, [b]: 1n, [c]: 1n }, threshold: 3n };
  const payment: EntityTx = {
    type: 'htlcPayment',
    data: {
      targetEntityId: target, tokenId: 1, amount: 10n, maxSenderDebit: 10n,
      route: [source, target], deliveryMode: 'instant',
    },
  };
  const proposalId = entity('ab');
  const action = buildEntityTransactionProposalAction([payment]);
  state.proposals.set(proposalId, {
    id: proposalId, proposer: a, boardHash: entity('cd'), boardEpoch: 0, action,
    actionHash: hashEntityProposalAction(action), votes: new Map([[a, 'yes']]), created: state.timestamp,
  });
  const voteB: EntityTx = { type: 'vote', data: { proposalId, voter: b, choice: 'yes' } };
  const voteC: EntityTx = { type: 'vote', data: { proposalId, voter: c, choice: 'yes' } };
  const proposal = state.proposals.get(proposalId)!;
  proposal.refused = 'closed';
  expect(getEffectiveHtlcFrameTxs(state, [voteB, voteC])).toEqual([]);
  delete proposal.refused;
  const duplicateA: EntityTx = { type: 'vote', data: { proposalId, voter: a, choice: 'yes' } };
  expect(getEffectiveHtlcFrameTxs(state, [duplicateA, voteB])).toEqual([]);
  for (const choice of ['no', 'abstain'] as const) {
    const declined: EntityTx = { type: 'vote', data: { proposalId, voter: b, choice } };
    expect(getEffectiveHtlcFrameTxs(state, [declined, voteB, voteC])).toEqual([]);
  }
  expect(getEffectiveHtlcFrameTxs(state, [voteB, voteB])).toEqual([]);
  expect(getEffectiveHtlcFrameTxs(state, [voteB, voteC])).toEqual([payment]);
  const owner = () => findHtlcFrameOwner(state, [voteB, voteC], tx => tx.type === 'htlcPayment');
  expect(owner()).toBe(voteC);

  // Missing profiles refuse this payment. Only the command crossing quorum should leave the queue.
  const prepare = () => materializeHtlcPreparedInfraContext({
    state, proposalTxs: [voteB, voteC], profiles: [],
    assertRouteAuthority: async () => { throw new Error('A missing profile cannot authorize a route'); },
    standingVotes: new Set(),
    entityEncryptionPublicKey: state.entityEncryptionPublicKey,
    entityEncryptionPrivateKey: hexlify(deriveSignerKeySync(source, 'entity-encryption')),
    isEntityOnline: () => undefined,
    resolveRoute: async tx => tx.data.route,
  });
  await expect(prepare()).rejects.toMatchObject({ disposition: 'reject', txType: 'htlcPayment', frameTx: voteC });
  state.config.threshold = 2n;
  expect(owner()).toBe(voteB);
  expect(getEffectiveHtlcFrameTxs(state, [voteB, voteC])).toEqual([payment]);
  await expect(prepare()).rejects.toMatchObject({ disposition: 'reject', txType: 'htlcPayment', frameTx: voteB });
  expect([...state.proposals.get(proposalId)!.votes]).toEqual([[a, 'yes']]);
});

// The range certificate is checked by Entity consensus before this boundary.
// Exercise actual onion preparation and validator economics, with a catch-up
// greater than the complete instant-payment enforcement window.
test('htlcPayment uses preceding certified catch-up height for preparation and validation', async () => {
  const source = entity('1a');
  const target = entity('22');
  const jurisdiction = makeJurisdiction('catchup', 31337, '33', '44');
  const state = makeState(source, entity('55'), jurisdiction, target);
  const peer = makeState(target, entity('66'), jurisdiction, source);
  state.lastFinalizedJHeight = 100;
  const profiles: Profile[] = [state, peer].map((owner, index) => ({
    entityId: owner.entityId,
    entityEncryptionPublicKey: owner.entityEncryptionPublicKey,
    name: '',
    avatar: '',
    bio: '',
    website: '',
    lastUpdated: state.timestamp,
    runtimeId: '',
    runtimeEncPubKey: '',
    publicAccounts: [],
    wsUrl: null,
    relays: [],
    metadata: {},
    accounts: [
      {
        counterpartyId: index === 0 ? target : source,
        domain: { chainId: jurisdiction.chainId!, depositoryAddress: jurisdiction.depositoryAddress! },
        tokenCapacities: { 1: { inCapacity: 1000n, outCapacity: 1000n } },
      },
    ],
  }));
  const payment: EntityTx = {
    type: 'htlcPayment',
    data: {
      targetEntityId: target,
      tokenId: 1,
      amount: 10n,
      maxSenderDebit: 10n,
      route: [source, target],
      deliveryMode: 'instant',
    },
  };
  const range: EntityTx = {
    type: 'j_event',
    data: {
      from: entity('55'),
      jurisdictionRef: 'catchup',
      baseHeight: 100,
      scannedThroughHeight: 200,
      tipBlockHash: entity('77'),
      eventHistoryRoot: entity('88'),
      rangeHash: entity('99'),
      blocks: [],
      signature: '',
      observedAt: 200,
    },
  };
  const directRoute = {
    refusableDrafts: new Map<EntityTx, string>(),
    assertRouteAuthority: async (route: readonly string[]) => { expect(route).toEqual([source, target]); },
  };
  const prepare = async (proposalTxs: EntityTx[]) => {
    const input = { state, proposalTxs, profiles, ...directRoute, resolveRoute: async () => [source, target] };
    const originated = await materializeOriginatedHtlcPayments(input);
    expect(() => assertOriginatedHtlcPayments({ ...input, originated })).not.toThrow();
    return { input, originated };
  };
  const before = await prepare([payment]);
  // The leader signs the normalized route, so a co-validator must accept the raw casing the leader accepted.
  await prepare([{ ...payment, data: { ...payment.data, route: [`0x${source.slice(2).toUpperCase()}`, target] } }]);
  const duplicatePayment: EntityTx = { ...payment, data: { ...payment.data } };
  await expect(
    materializeOriginatedHtlcPayments({
      state,
      proposalTxs: [payment, duplicatePayment],
      profiles,
      ...directRoute,
      resolveRoute: async () => [source, target],
    }),
  ).rejects.toMatchObject({
    disposition: 'reject',
    txType: 'htlcPayment',
    frameTx: duplicatePayment,
    rejection: `HTLC_PAYMENT_TX_DUPLICATE:${hashRawHtlcPaymentTx(payment)}`,
  });
  const missingIntermediary = entity('77');
  const unroutablePayment: EntityTx = {
    ...payment,
    data: { ...payment.data, route: [source, missingIntermediary, target] },
  };
  await expect(
    materializeOriginatedHtlcPayments({
      state,
      proposalTxs: [unroutablePayment],
      profiles,
      ...directRoute,
      resolveRoute: async () => [source, target],
    }),
  ).rejects.toMatchObject({
    disposition: 'reject',
    txType: 'htlcPayment',
    frameTx: unroutablePayment,
    rejection: `HTLC_PAYMENT_PROFILE_MATCH_COUNT:${missingIntermediary}:0`,
  });
  const caughtUp = await prepare([range, payment]);
  expect(caughtUp.originated[0]!.revealBeforeHeight).toBe(before.originated[0]!.revealBeforeHeight + 100);
  expect(caughtUp.originated[0]!.revealBeforeHeight).toBeGreaterThan(200);
  expect(() => assertOriginatedHtlcPayments({ ...caughtUp.input, originated: before.originated })).toThrow(
    'REVEALBEFOREHEIGHT_MISMATCH',
  );
  const later = await prepare([payment, range]);
  expect(later.originated[0]!.revealBeforeHeight).toBe(before.originated[0]!.revealBeforeHeight);
});

// The board leader picks the route and the Profiles in its frame. Both are
// genuine here: the hub simply never advertised the token. That proposal is the
// leader's fault, so it must not halt the co-validators that judge it.
test.each([2n, 3n])('WAL replays the votes reaching quorum %s and co-validators reject an unadvertised token', async threshold => {
  const board = createEntityProposalFixture('origin-unadvertised-token', threshold);
  const { frame, proposer } = await board.buildHonestProposal();
  const validator = board.createValidator('2');
  const jurisdiction = makeJurisdiction('unadvertised', 31337, '33', '44');
  const domain = { chainId: jurisdiction.chainId!, depositoryAddress: jurisdiction.depositoryAddress! };
  const keys = createEmptyEnv('origin-unadvertised-token:profiles');
  const key = (label: string) => deriveSignerKeySync('origin-unadvertised-token', label);
  const register = (label: string): string => {
    const signerId = deriveSignerAddressSync('origin-unadvertised-token', label).toLowerCase();
    registerSignerKey(keys, signerId, key(label));
    return signerId;
  };
  const boardSigners = ['1', '2', '3'].map(register);
  const [hubSigner, targetSigner] = [register('hub'), register('target')];
  const hub = generateLazyEntityId([hubSigner], 1n).toLowerCase();
  const target = generateLazyEntityId([targetSigner], 1n).toLowerCase();
  const certify = async (id: string, signers: string[], threshold: bigint, peers: Record<string, number>) => {
    const rows = Object.entries(peers).sort(([a], [b]) => a < b ? -1 : 1);
    const profile: Profile = {
      entityId: id,
      entityEncryptionPublicKey: id === board.entityId
        ? validator.replica.state.entityEncryptionPublicKey
        : deriveEntityEncryptionPublicKey(hexlify(key(id)), id),
      name: 'member', avatar: '', bio: '', website: '', lastUpdated: 1,
      runtimeId: signers[0]!, runtimeEncPubKey: `0x${'12'.repeat(32)}`,
      publicAccounts: rows.map(([peer]) => peer), wsUrl: null, relays: [],
      metadata: { isHub: true, routingFeePPM: 1, baseFee: 0n, jurisdiction: { name: jurisdiction.name, ...domain } },
      accounts: rows.map(([counterpartyId, tokenId]) => ({
        counterpartyId, domain, tokenCapacities: { [tokenId]: { inCapacity: 1000n, outCapacity: 1000n } },
      })),
    };
    const digest = computeProfileHash(profile);
    profile.metadata.profileHanko = await buildQuorumHanko(keys, id, digest,
      signers.slice(0, Number(threshold)).map(signerId => ({ signerId, signature: signAccountFrame(keys, signerId, digest) })),
      { mode: 'proposer-based', threshold, validators: signers, shares: Object.fromEntries(signers.map(s => [s, 1n])) });
    return signProfileRuntimeRoute(keys, profile, signers[0]!);
  };
  const profilesWith = async (hubTokenId: number) => (await Promise.all([
    certify(board.entityId, boardSigners, threshold, { [hub]: 1 }),
    certify(hub, [hubSigner], 1n, { [board.entityId]: 1, [target]: hubTokenId }),
    certify(target, [targetSigner], 1n, { [hub]: 1 }),
  ])).sort((left, right) => left.entityId < right.entityId ? -1 : 1);

  const payment: EntityTx = { type: 'htlcPayment', data: {
    targetEntityId: target, tokenId: 1, amount: 10n, maxSenderDebit: 1_000n,
    route: [board.entityId, hub, target], deliveryMode: 'instant',
  } };
  validator.replica.state.config.jurisdiction = jurisdiction;
  validator.replica.state.accounts = validator.replica.state.accounts
    .updated(hub, makeAccount(board.entityId, hub, domain));
  // One vote was committed before this frame. Each subsequent vote is its own signed command.
  const voterId = proposer.signerId;
  const action = buildEntityTransactionProposalAction([payment]);
  validator.replica.state.proposals = new Map([['payment', {
    id: 'payment', proposer: validator.signerId, boardHash: board.entityId, boardEpoch: 0,
    action, actionHash: hashEntityProposalAction(action), created: 0,
    votes: new Map([[validator.signerId, 'yes']]),
  }]]);
  const voters = threshold === 3n ? [proposer, board.createValidator('3')] : [proposer];
  frame.txs = voters.map(({ env, signerId }) =>
    signedEntityCommandTx(buildSignedEntityCommand(env, validator.replica.state, signerId, [
      { type: 'vote', data: { proposalId: 'payment', voter: signerId, choice: 'yes' } },
    ])));
  const effective = getEffectiveHtlcFrameTxs(validator.replica.state, frame.txs);
  expect(effective).toEqual([payment]);
  frame.entityContext = { ...frame.entityContext, gossipProfiles: await profilesWith(2) };
  expect(() => quoteHtlcPaymentRoute(frame.entityContext.gossipProfiles, payment.data.route, 1, payment.data.amount))
    .toThrow(`HTLC_PAYMENT_PROFILE_TOKEN_NOT_ADVERTISED:${hub}:${target}:1`);
  const advertisedProfiles = await profilesWith(1);
  const prepareOriginated = (proposalTxs: EntityTx[]) => materializeOriginatedHtlcPayments({
    state: { ...validator.replica.state, timestamp: frame.timestamp }, proposalTxs,
    profiles: advertisedProfiles, refusableDrafts: new Map(), resolveRoute: async tx => tx.data.route,
    assertRouteAuthority: async route => {
      for (const id of route) {
        const profile = advertisedProfiles.find(entry => entry.entityId === id)!;
        expect(await getProfileAuthorityRefusal(proposer.env, profile, validator.replica.state)).toBeUndefined();
      }
    },
  });
  frame.entityContext = {
    ...frame.entityContext, htlc: { ...frame.entityContext.htlc, originated: await prepareOriginated(effective) },
  };
  // Replay has only the context of the committed frame, which is smaller than the one live measured.
  // The payments that context prepared must bound the prefix, or replay takes the deferred tail too.
  const infrastructure = proposer.env.infrastructure!;
  infrastructure.replayEntityContexts = new Map([[`${board.entityId}:${voterId}:1`,
    { ...frame.entityContext, gossipProfiles: advertisedProfiles }]]);
  const deferred: EntityTx = { ...payment, data: { ...payment.data, amount: 11n } };
  const replayed = await fitEntityProposalToWireBudget({
    env: proposer.env, replica: { ...validator.replica, signerId: voterId },
    proposalTxs: [payment, deferred],
  });
  expect(replayed.txs).toEqual([payment]);
  const votes = await fitEntityProposalToWireBudget({
    env: proposer.env, replica: { ...validator.replica, signerId: voterId },
    proposalTxs: [...frame.txs, deferred],
  });
  expect(votes.replayed).toBe(true);
  expect(votes.txs).toEqual(frame.txs);
  expect(votes.entityContext.htlc).toEqual(replayed.entityContext.htlc);
  // A complete quorum prefix with no deferred payment also replays as one frame.
  if (threshold === 3n) {
    const complete = await fitEntityProposalToWireBudget({
      env: proposer.env, replica: { ...validator.replica, signerId: voterId }, proposalTxs: frame.txs,
    });
    expect(complete.replayed).toBe(true);
    expect(complete.txs).toEqual(frame.txs);

    // A quorum payment, an ordinary message, then the vote releasing three
    // more payments. Measure both real contexts at a smaller byte budget.
    const first = frame.txs[0];
    if (first?.type !== 'entityCommand') throw new Error('SIGNED_VOTE_REQUIRED');
    const chat = signedEntityCommandTx(buildSignedEntityCommand(
      proposer.env, advanceEntityCommandNonce(validator.replica.state, first.data), voterId,
      [{ type: 'chat', data: { from: voterId, message: 'between payments' } }],
    ));
    const state = { ...validator.replica.state, proposals: new Map(validator.replica.state.proposals) };
    const batch = buildEntityTransactionProposalAction(
      [11n, 12n, 13n].map(amount => ({ ...payment, data: { ...payment.data, amount } })),
    );
    state.proposals.set('tail', {
      id: 'tail', proposer: proposer.signerId, boardHash: board.entityId, boardEpoch: 0,
      action: batch, actionHash: hashEntityProposalAction(batch), created: 0,
      votes: new Map([[proposer.signerId, 'yes'], [boardSigners[2]!, 'yes']]),
    });
    const tail = signedEntityCommandTx(buildSignedEntityCommand(validator.env, state, validator.signerId, [
      { type: 'vote', data: { proposalId: 'tail', voter: validator.signerId, choice: 'yes' } },
    ]));
    const txs = [...frame.txs, chat, tail];
    const head = complete.entityContext;
    const originated = await prepareOriginated(getEffectiveHtlcFrameTxs(state, txs));
    expect(originated).toHaveLength(4);
    const full = { ...head, htlc: { ...head.htlc, originated } };
    const meter = createEntityFrameWirePrefixMeter(txs);
    const measure = (entityContext: typeof head) => meter.forRest({
      prevFrameHash: frame.parentFrameHash, height: frame.height, timestamp: frame.timestamp, events: [],
      entityId: board.entityId, stateRoot: frame.stateRoot, authorityRoot: frame.authorityRoot, entityContext,
    });
    const maxBytes = Math.max(measure(head)(4), Math.ceil(measure(full)(4) * 0.6));
    const params = { state, txs, maxBytes, txBytes: meter.txBytes, requiredPrefixCount: 0 };
    const live = fitMeasuredEntityPrefix({ ...params, measure: measure(full), entityContext: full, replayed: false });
    expect(live).toEqual({ count: 2, fits: false });
    const next = fitMeasuredEntityPrefix({
      ...params, txs: txs.slice(0, live.count), measure: measure(head), entityContext: head, replayed: false,
    });
    expect(next).toEqual({ count: 2, fits: true });
    expect(fitMeasuredEntityPrefix({
      ...params, measure: measure(head), entityContext: head, replayed: true,
    })).toEqual(next);
  }
  // The same prefix with an uncertified profile rejects the whole command that crossed quorum.
  const uncertified = structuredClone(advertisedProfiles);
  delete uncertified[0]!.metadata.profileHanko;
  infrastructure.replayEntityContexts.set(`${board.entityId}:${voterId}:1`, {
    ...frame.entityContext, gossipProfiles: uncertified,
  });
  await expect(fitEntityProposalToWireBudget({
    env: proposer.env, replica: { ...validator.replica, signerId: voterId },
    proposalTxs: [...frame.txs, deferred],
  })).rejects.toMatchObject({
    txType: 'entityCommand', frameTx: frame.txs.at(-1),
    rejection: `HTLC_PAYMENT_PROFILE_AUTHORITY_INVALID:${uncertified[0]!.entityId}:entity_certification_missing`,
  });
  delete infrastructure.replayEntityContexts;
  board.bindMutatedFrame(frame, proposer, false);
  const rejected = await applyEntityInput(validator.env, validator.replica, {
    entityId: board.entityId, signerId: validator.signerId, proposedFrame: frame,
  });
  expect(rejected.outcome).toEqual({ kind: 'rejected', code: 'PROPOSAL_FRAME_INPUT_REJECTED' });
  expect(rejected.workingReplica.state.height).toBe(0);
});

/** The lazy HTLC scenario on disk: `restart` closes the Runtime and starts it again from its WAL. */
const withHtlcWal = async (prefix: string, run: (fixture: {
  env: ReturnType<typeof createEmptyEnv>; signerId: string; source: string; hub: string; target: string;
  restart: () => Promise<ReturnType<typeof createEmptyEnv>>;
}) => Promise<void>): Promise<void> => {
  const previousJAdapter = process.env.JADAPTER_MODE;
  process.env.JADAPTER_MODE = 'browservm';
  const rejectPolicy = process.env.XLN_REJECT_FAIL_FAST;
  process.env.XLN_REJECT_FAIL_FAST = '0';
    let seed = '';
  for (let i = 0; i < 100; i++) {
    const candidate = `${prefix}-${process.pid}-${Date.now()}-${i}`;
    const ids = ['2', '3', '4'].map(label =>
      generateLazyEntityId([deriveSignerAddressSync(candidate, label)], 1n).toLowerCase(),
    );
    if (ids[0]! > ids[1]! && ids[1]! < ids[2]!) {
      seed = candidate;
      break;
    }
  }
  if (!seed) throw new Error('SCENARIO_LEXICAL_ROLE_SEED_UNAVAILABLE');
  const env = createEmptyEnv(seed);
  const runtimeId = deriveSignerAddressSync(seed, '1').toLowerCase();
  env.runtimeId = runtimeId;
  env.dbNamespace = runtimeId;
  env.scenarioMode = true;
  env.quietRuntimeLogs = true;
  env.state.timestamp = 1_000;
  env.runtimeConfig = {
    ...env.runtimeConfig,
    storage: { ...env.runtimeConfig?.storage, snapshotPeriodFrames: 10_000, materializePeriodFrames: 10_000 },
  };
  let restored: typeof env | null = null;
  const restoreStrict = enableStrictScenario(env, 'MIXED ORIGIN WAL');
  try {
    await htlcLazy(env);
    env.scenarioMode = true;
    const onlineObserver = env.infrastructure!.observeOnlineEntityIds;
    restoreStrict();
    env.infrastructure!.observeOnlineEntityIds = onlineObserver;
    setFailFastErrors(false);
    const signerId = resolveScenarioBoardSigner(env, '2');
    const source = generateLazyEntityId([signerId], 1n, env).toLowerCase();
    const hub = generateLazyEntityId([resolveScenarioBoardSigner(env, '3')], 1n, env).toLowerCase();
    const target = generateLazyEntityId([resolveScenarioBoardSigner(env, '4')], 1n, env).toLowerCase();
    await run({ env, signerId, source, hub, target, restart: async () => {
      await closeRuntimeDb(env);
      await closeInfraDb(env);
      restored = await loadEnvFromDB(runtimeId, seed);
      if (!restored) throw new Error('HTLC_WAL_RESTORE_MISSING');
      return restored;
    } });
  } finally {
    if (previousJAdapter === undefined) delete process.env.JADAPTER_MODE;
    else process.env.JADAPTER_MODE = previousJAdapter;
    if (rejectPolicy === undefined) delete process.env.XLN_REJECT_FAIL_FAST;
    else process.env.XLN_REJECT_FAIL_FAST = rejectPolicy;
    await closeRuntimeDb(env);
    await closeInfraDb(env);
    if (restored) {
      await closeRuntimeDb(restored);
      await closeInfraDb(restored);
    }
  }
};

test.each(['hashlock', 'no-route', 'duplicate'] as const)('rejected %s signed HTLC command and future nonce leave runtime live for valid-next payment and exact WAL recovery', rejection =>
  withHtlcWal('origin-mixed-wal', async ({ env, signerId, source, hub, target, restart }) => {
    const before = getOffdelta(env, source, hub, 1);
    const good: Extract<EntityTx, { type: 'htlcPayment' }> = {
      type: 'htlcPayment',
      data: {
        targetEntityId: target,
        tokenId: 1,
        amount: 1000n,
        maxSenderDebit: 1100n,
        route: [source, hub, target],
        deliveryMode: 'instant',
        description: 'mixed-wal-good',
      },
    };
    const bad: typeof good = {
      ...good,
      data:
        rejection === 'hashlock'
          ? { ...good.data, description: 'mixed-wal-bad', hashlock: `0x${'ff'.repeat(32)}` }
          : rejection === 'duplicate'
            ? { ...good.data, description: 'mixed-wal-duplicate' }
            : {
                ...good.data,
                description: 'mixed-wal-no-route',
                route: [],
                amount: 10n ** 30n,
                maxSenderDebit: 10n ** 30n,
              },
    };
    const profiles = [source, hub, target].map(id => {
      const profile = env.gossip.getProfile(id);
      if (!profile) throw new Error(`PROFILE_MISSING:${id}`);
      return profile;
    });
    const quote = quoteHtlcPaymentRoute(profiles, good.data.route, 1, good.data.amount);
    const targetBefore = getOffdelta(env, hub, target, 1);
    const startHeight = env.state.height;
    const state = findReplica(env, source)[1].state;
    const badInputs = rejection === 'duplicate' ? [bad, { ...bad, data: { ...bad.data } }] : [bad];
    const badCommand = prepareLocallyAuthoredEntityTxs(env, state, signerId, badInputs)[0]!;
    if (badCommand.type !== 'entityCommand') throw new Error('SIGNED_BAD_COMMAND_REQUIRED');
    const goodCommand = prepareLocallyAuthoredEntityTxs(
      env,
      advanceEntityCommandNonce(state, badCommand.data),
      signerId,
      [good],
    )[0]!;
    await commitRuntimeInput(env, {
      runtimeTxs: [],
      entityInputs: [{ entityId: source, signerId, entityTxs: [badCommand, goodCommand] }],
    });
    await converge(env, 80);
    expect(getOffdelta(env, source, hub, 1)).toBe(before);
    expect(findReplica(env, source)[1].mempool).toHaveLength(0);
    const replacement = prepareLocallyAuthoredEntityTxs(env, findReplica(env, source)[1].state, signerId, [good])[0]!;
    if (replacement.type !== 'entityCommand') throw new Error('SIGNED_REPLACEMENT_REQUIRED');
    expect(replacement.data.nonce).toBe(badCommand.data.nonce);
    await commitRuntimeInput(env, {
      runtimeTxs: [],
      entityInputs: [{ entityId: source, signerId, entityTxs: [replacement] }],
    });
    await converge(env, 80);
    const after = getOffdelta(env, source, hub, 1);
    expect(after > before ? after - before : before - after).toBe(quote.senderLockAmount);
    const targetAfter = getOffdelta(env, hub, target, 1);
    expect(targetAfter > targetBefore ? targetAfter - targetBefore : targetBefore - targetAfter).toBe(good.data.amount);
    expect(findReplica(env, source)[1].state.paybook.entries.size).toBe(0);
    const frames = [];
    for (let height = startHeight + 1; height <= env.state.height; height++) {
      const frame = await readPersistedFrameJournal(env, height);
      if (!frame) throw new Error(`MISSING_REAL_WAL:${height}`);
      frames.push(frame);
    }
    const rejectedFrame = frames[0]!;
    expect(rejectedFrame.runtimeInput.entityInputs.flatMap(input => input.entityTxs ?? []))
      .toEqual([badCommand, goodCommand]);
    // The frame has no context of these attempts. It names the rejected command of each one instead: both
    // commands, then the good one alone, then the bad one again, because the first attempt ended without a frame.
    expect(rejectedFrame.entityContexts.size).toBe(0);
    expect(rejectedFrame.runtimeInput.failedEntityProposals?.map(failed => [failed.txCount, failed.rejectedIndex]))
      .toEqual([[2, 0], [1, 0], [1, 0]]);
    expect(frames.length).toBeGreaterThan(1);
    expect(frames.some(frame => frame.height > rejectedFrame.height &&
      frame.runtimeInput.entityInputs.some(input => input.entityTxs?.some(tx =>
        tx.type === 'entityCommand' && tx.data.signature === replacement.data.signature)))).toBe(true);
    const finalFrame = frames.at(-1)!;
    expect(finalFrame.materializedState).toBe(false);
    const restored = await restart();
    expect(restored.state.height).toBe(finalFrame.height);
    expect(getOffdelta(restored, source, hub, 1)).toBe(after);
    expect(findReplica(restored, source)[1].state.paybook.entries.size).toBe(0);
  }), 60_000);

// A peer needs no signature for this: the context of an inbound lock is prepared before its Account frame is verified.
test.each(['forged', 'conflicting', 'forged beside a forged payment'] as const)('a Hub restarts after a %s HTLC frame was rejected', kind =>
  withHtlcWal(`inbound-wal-${kind.replaceAll(' ', '-')}`, async ({ env, source, hub, restart }) => {
    const signerId = resolveScenarioBoardSigner(env, '3');
    const { state } = findReplica(env, hub)[1];
    const account = state.accounts.get(source)!;
    const hashlock = `0x${'81'.repeat(32)}`;
    const inbound = (...accountTxs: AccountTx[]): EntityTx => ({ type: 'accountInput', data: {
      kind: 'ack_frame', fromEntityId: source, toEntityId: hub,
      domain: structuredClone(account.state.domain), disputeConfig: structuredClone(account.state.disputeConfig),
      proposal: { frameHanko: `0x${'93'.repeat(32)}`, frame: {
        height: account.currentFrame.height + 1, timestamp: env.state.timestamp, jHeight: 0,
        accountTxs,
        prevFrameHash: account.currentFrame.stateHash, accountStateRoot: `0x${'91'.repeat(32)}`, stateHash: `0x${'92'.repeat(32)}`,
      } },
    } });
    const lock = (amount: bigint): AccountTx => ({ type: 'htlc_lock', data: {
      lockId: hashlock, hashlock, tokenId: 1, amount, timelock: BigInt(env.state.timestamp + 100_000), revealBeforeHeight: 100,
      envelope: { version: 'xln:htlc-opaque:aes-gcm', ciphertext: 'A'.repeat(64) },
    } });
    const payment: AccountTx = { type: 'direct_payment', data: {
      tokenId: 1, amount: 1n, route: [source, hub], fromEntityId: source, toEntityId: hub, deliveryMode: 'direct',
    } };
    const honest = prepareLocallyAuthoredEntityTxs(env, state, signerId, [
      { type: 'chatMessage', data: { message: 'honest work', timestamp: env.state.timestamp } },
    ]);
    const peer = `0x${'77'.repeat(20)}`;
    // Without honest work the lone payment fails in an attempt that reads State alone, between two attempts with the lock.
    const lone = kind === 'forged beside a forged payment';
    const entityTxs = lone ? [inbound(lock(10n)), inbound(payment)]
      : kind === 'forged' ? [inbound(lock(10n))] : [inbound(lock(10n)), inbound(lock(11n))];
    await commitRuntimeInput(env, { runtimeTxs: [], entityInputs: [
      { entityId: hub, signerId, from: peer, entityTxs }, ...(lone ? [] : [{ entityId: hub, signerId, entityTxs: honest }]),
    ] });
    expect(findReplica(env, hub)[1].state.height).toBe(state.height + (lone ? 0 : 1));
    expect(findReplica(env, hub)[1].mempool).toEqual([]);
    const { height } = env.state;
    expect((await restart()).state.height).toBe(height);
  }), 60_000);

// All nine leave the queue in one flush without an Entity frame, and a restart must find it as empty.
test('a Hub restarts after nine forged HTLC frames from a stranger', () =>
  withHtlcWal('nine-forged', async ({ env, source, hub, restart }) => {
    const signerId = resolveScenarioBoardSigner(env, '3');
    const account = findReplica(env, hub)[1].state.accounts.get(source)!;
    const hashlock = `0x${'81'.repeat(32)}`;
    const entityTxs = Array.from({ length: 9 }, (_, index): EntityTx => ({ type: 'accountInput', data: {
      kind: 'ack_frame', fromEntityId: source, toEntityId: hub,
      domain: structuredClone(account.state.domain), disputeConfig: structuredClone(account.state.disputeConfig),
      proposal: { frameHanko: `0x${'93'.repeat(32)}`, frame: {
        height: account.currentFrame.height + 1, timestamp: env.state.timestamp, jHeight: 0,
        accountTxs: [{ type: 'htlc_lock', data: {
          lockId: hashlock, hashlock, tokenId: 1, amount: BigInt(10 + index), timelock: BigInt(env.state.timestamp + 100_000),
          revealBeforeHeight: 100, envelope: { version: 'xln:htlc-opaque:aes-gcm', ciphertext: 'A'.repeat(64) },
        } }],
        prevFrameHash: account.currentFrame.stateHash, accountStateRoot: `0x${'91'.repeat(32)}`, stateHash: `0x${'92'.repeat(32)}`,
      } },
    } }));
    await commitRuntimeInput(env, { runtimeTxs: [], entityInputs: [{ entityId: hub, signerId, from: `0x${'77'.repeat(20)}`, entityTxs }] });
    expect(findReplica(env, hub)[1].mempool).toEqual([]);
    await commitRuntimeInput(env, { runtimeTxs: [], entityInputs: [{ entityId: hub, signerId, entityTxs:
      prepareLocallyAuthoredEntityTxs(env, findReplica(env, hub)[1].state, signerId, [
        { type: 'chatMessage', data: { message: 'honest work', timestamp: env.state.timestamp } },
      ]) }] });
    const { height } = env.state;
    expect((await restart()).state.height).toBe(height);
  }), 60_000);
