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
import { computeProfileHash, signProfileRuntimeRoute } from '../../../../entity/profile/profile-signing';
import { buildQuorumHanko } from '../../../../hanko/signing';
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
import {
  expandEffectiveHtlcFrameTxsWithOwners,
  getEffectiveHtlcFrameTxs,
} from '../../../../books/pay/materialize-context';
import {
  hashRawHtlcPaymentTx,
  assertOriginatedHtlcPayments,
  materializeOriginatedHtlcPayments,
} from '../../../../books/pay/payment-admission';
import type { Profile } from '../../../../entity/profile';
import type { AccountTx } from '../../../../types/account';
import type { EntityTx } from '../../../../types/entity-tx';
import { entity, makeAccount, makeJurisdiction, makeState } from '../../../helpers/cross-j';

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
  const prepare = async (proposalTxs: EntityTx[]) => {
    const input = { state, proposalTxs, profiles, height: 1, resolveRoute: async () => [source, target] };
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
      height: 1,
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
      height: 1,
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
test('co-validators reject a proposed payment over a hop that does not advertise the token', async () => {
  const board = createEntityProposalFixture('origin-unadvertised-token', 2n);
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
    certify(board.entityId, boardSigners, 2n, { [hub]: 1 }),
    certify(hub, [hubSigner], 1n, { [board.entityId]: 1, [target]: hubTokenId }),
    certify(target, [targetSigner], 1n, { [hub]: 1 }),
  ])).sort((left, right) => left.entityId < right.entityId ? -1 : 1);

  const payment: EntityTx = { type: 'htlcPayment', data: {
    targetEntityId: target, tokenId: 1, amount: 10n, maxSenderDebit: 1_000n,
    route: [board.entityId, hub, target], deliveryMode: 'instant',
  } };
  validator.replica.state.config.jurisdiction = jurisdiction;
  validator.replica.state.accounts = validator.replica.state.accounts
    .updated(hub, makeAccount(board.entityId, hub, jurisdiction));
  // The board approves the payment; the leader's own vote completes the quorum.
  const voterId = proposer.signerId;
  validator.replica.state.proposals = new Map([['payment', {
    id: 'payment', proposer: validator.signerId, boardHash: '', boardEpoch: 0, actionHash: '', created: 0,
    action: { type: 'entity_transaction', data: { txs: [payment] } },
    votes: new Map([[validator.signerId, 'yes']]),
  }]]);
  frame.txs = [signedEntityCommandTx(buildSignedEntityCommand(proposer.env, validator.replica.state, voterId, [
    { type: 'vote', data: { proposalId: 'payment', voter: voterId, choice: 'yes' } },
  ]))];
  frame.entityContext.gossipProfiles = await profilesWith(2);
  expect(() => quoteHtlcPaymentRoute(frame.entityContext.gossipProfiles, payment.data.route, 1, payment.data.amount))
    .toThrow(`HTLC_PAYMENT_PROFILE_TOKEN_NOT_ADVERTISED:${hub}:${target}:1`);
  const advertisedProfiles = await profilesWith(1);
  frame.entityContext.htlc.originated = await materializeOriginatedHtlcPayments({
    state: { ...validator.replica.state, timestamp: frame.timestamp }, proposalTxs: [payment],
    profiles: advertisedProfiles, height: 1, resolveRoute: async () => [],
  });
  // Replay has only the context of the committed frame, which is smaller than the one live measured.
  // The payments that context prepared must bound the prefix, or replay takes the deferred tail too.
  const infrastructure = proposer.env.infrastructure!;
  infrastructure.replayEntityContexts = new Map([[`${board.entityId}:${voterId}:1`,
    { ...frame.entityContext, gossipProfiles: advertisedProfiles }]]);
  const deferred: EntityTx = { ...payment, data: { ...payment.data, amount: 11n } };
  const replayed = await fitEntityProposalToWireBudget({
    env: proposer.env, replica: { ...validator.replica, signerId: voterId },
    proposalTxs: [payment, deferred], usePersistedReplayContext: true,
  });
  expect(replayed.txs).toEqual([payment]);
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

test('getEffectiveHtlcFrameTxs accumulates yes votes in order and expands an approved draft exactly once (books-1)', () => {
  const source = entity('a1');
  const target = entity('a2');
  const [a, b, c] = [entity('11').slice(0, 42), entity('22').slice(0, 42), entity('33').slice(0, 42)];
  const jurisdiction = makeJurisdiction('htlc-quorum', 31337, '33', '44');
  const state = makeState(source, a, jurisdiction, target);
  state.config.validators = [a, b, c];
  state.config.shares = { [a]: 1n, [b]: 1n, [c]: 1n };
  state.config.threshold = 3n;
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
  const proposalId = 'prop-htlc-1';
  state.proposals.set(proposalId, {
    id: proposalId,
    proposer: a,
    action: { type: 'entity_transaction', data: { txs: [payment] } },
    votes: new Map([[a, { choice: 'yes', comment: '' }]]),
    status: 'pending',
    created: 1,
  });
  const voteB: EntityTx = { type: 'vote', data: { proposalId, voter: b, choice: 'yes', comment: '' } };
  const voteC: EntityTx = { type: 'vote', data: { proposalId, voter: c, choice: 'yes', comment: '' } };
  // Threshold 3, A committed; B and C arrive together in one frame -> expands once on C.
  const expanded3 = getEffectiveHtlcFrameTxs(state, [voteB, voteC]);
  expect(expanded3).toHaveLength(1);
  expect(expanded3[0]).toEqual(payment);

  // Threshold 2, A committed; B and C arrive together -> expands once on B, NOT twice.
  state.config.threshold = 2n;
  const expanded2 = getEffectiveHtlcFrameTxs(state, [voteB, voteC]);
  expect(expanded2).toHaveLength(1);
  expect(expanded2[0]).toEqual(payment);

  // Refused proposal never expands even if votes reach threshold.
  state.config.threshold = 3n;
  state.proposals.get(proposalId)!.refused = { height: 1, reason: 'closed' } as never;
  expect(getEffectiveHtlcFrameTxs(state, [voteB, voteC])).toHaveLength(0);
  delete state.proposals.get(proposalId)!.refused;

  // In-frame 'no' vote blocks 3-of-3 quorum when C subsequently votes 'yes'.
  const voteBNo: EntityTx = { type: 'vote', data: { proposalId, voter: b, choice: 'no', comment: '' } };
  expect(getEffectiveHtlcFrameTxs(state, [voteBNo, voteC])).toHaveLength(0);

  // Duplicate vote inside the same proposal or frame cannot add power or re-trigger execution.
  const voteADup: EntityTx = { type: 'vote', data: { proposalId, voter: a, choice: 'yes', comment: '' } };
  expect(getEffectiveHtlcFrameTxs(state, [voteADup, voteB])).toHaveLength(0);
});

test('WAL replay wire-budget accepts cumulative yes-votes crossing quorum in one frame (books-1 P0)', async () => {
  const board = createEntityProposalFixture('cumulative-replay-wire-budget', 3n);
  const { proposer } = await board.buildHonestProposal();
  const [a, b, c] = proposer.replica.state.config.validators;
  const jurisdiction = makeJurisdiction('replay-quorum', 31337, '33', '44');
  const domain = { chainId: jurisdiction.chainId!, depositoryAddress: jurisdiction.depositoryAddress! };
  const keys = createEmptyEnv('cumulative-replay-wire-budget:profiles');
  const key = (label: string) => deriveSignerKeySync('cumulative-replay-wire-budget', label);
  const targetSigner = deriveSignerAddressSync('cumulative-replay-wire-budget', 'target').toLowerCase();
  registerSignerKey(keys, targetSigner, key('target'));
  for (const [label, signer] of [['1', a!], ['2', b!], ['3', c!]] as const) {
    registerSignerKey(keys, signer.toLowerCase(), key(label));
  }
  const target = generateLazyEntityId([targetSigner], 1n).toLowerCase();
  const certify = async (id: string, signers: string[], threshold: bigint, peer: string) => {
    const profile: Profile = {
      entityId: id.toLowerCase(),
      entityEncryptionPublicKey: id === board.entityId
        ? proposer.replica.state.entityEncryptionPublicKey
        : deriveEntityEncryptionPublicKey(hexlify(key('target')), id.toLowerCase()),
      name: 'member', avatar: '', bio: '', website: '', lastUpdated: 1,
      runtimeId: signers[0]!.toLowerCase(), runtimeEncPubKey: `0x${'12'.repeat(32)}`,
      publicAccounts: [peer], wsUrl: null, relays: [],
      metadata: { isHub: true, routingFeePPM: 0, baseFee: 0n, jurisdiction: { name: jurisdiction.name, ...domain } },
      accounts: [{
        counterpartyId: peer, domain, tokenCapacities: { 1: { inCapacity: 1000n, outCapacity: 1000n } },
      }],
    };
    const digest = computeProfileHash(profile);
    const normalizedSigners = signers.map(s => s.toLowerCase());
    profile.metadata.profileHanko = await buildQuorumHanko(
      keys,
      id.toLowerCase(),
      digest,
      normalizedSigners.slice(0, Number(threshold)).map(signerId => ({ signerId, signature: signAccountFrame(keys, signerId, digest) })),
      {
        mode: 'proposer-based',
        threshold,
        validators: normalizedSigners,
        shares: Object.fromEntries(normalizedSigners.map(s => [s, 1n])),
      },
    );
    return signProfileRuntimeRoute(keys, profile, normalizedSigners[0]!);
  };
  proposer.replica.state.config.jurisdiction = jurisdiction;
  proposer.replica.state.timestamp = 1_000;
  proposer.replica.state.accounts = proposer.replica.state.accounts
    .updated(target, makeAccount(board.entityId, target, jurisdiction));
  const sortedProfiles = (await Promise.all([
    certify(board.entityId, [a!, b!, c!], 3n, target),
    certify(target, [targetSigner], 1n, board.entityId),
  ])).sort((left, right) => left.entityId < right.entityId ? -1 : left.entityId > right.entityId ? 1 : 0);
  const payment: EntityTx = {
    type: 'htlcPayment',
    data: {
      targetEntityId: target,
      tokenId: 1,
      amount: 10n,
      maxSenderDebit: 10n,
      route: [board.entityId, target],
      deliveryMode: 'instant',
    },
  };
  const proposalId = 'prop-replay-1';
  proposer.replica.state.proposals.set(proposalId, {
    id: proposalId,
    proposer: a!,
    action: { type: 'entity_transaction', data: { txs: [payment] } },
    votes: new Map([[a!, { choice: 'yes', comment: '' }]]),
    status: 'pending',
    created: 1,
  });
  const voteB: EntityTx = { type: 'vote', data: { proposalId, voter: b!, choice: 'yes', comment: '' } };
  const voteC: EntityTx = { type: 'vote', data: { proposalId, voter: c!, choice: 'yes', comment: '' } };
  const replicaKey = `${proposer.replica.entityId}:${proposer.replica.signerId}`;
  const originated = await materializeOriginatedHtlcPayments({
    state: proposer.replica.state,
    proposalTxs: [payment],
    profiles: sortedProfiles,
    height: proposer.replica.state.height + 1,
    resolveRoute: async () => [board.entityId, target],
  });
  const persistedContext = {
    version: 1 as const,
    proposerReplicaId: replicaKey,
    entityId: board.entityId,
    proposerSignerId: proposer.replica.signerId,
    parentFrameHash: proposer.replica.state.prevFrameHash ?? `0x${'00'.repeat(32)}`,
    height: proposer.replica.state.height + 1,
    gossipProfiles: sortedProfiles,
    peerAssertions: [],
    htlc: {
      version: 1 as const,
      entries: [],
      originated,
    },
  };
  const env = createEmptyEnv('cumulative-replay-wire-budget:replay');
  env.infrastructure = {
    ...(env.infrastructure ?? {}),
    replayEntityContexts: new Map([[`${replicaKey}:${proposer.replica.state.height + 1}`, persistedContext]]),
  } as never;
  const fitted = await fitEntityProposalToWireBudget({
    env,
    replica: proposer.replica,
    proposalTxs: [voteB, voteC],
    usePersistedReplayContext: true,
  });
  expect(fitted.replayed).toBe(true);
  expect(fitted.txs).toEqual([voteB, voteC]);
  // Verify owner attribution strictly lands on voteC (the vote crossing threshold 3/3), never voteB.
  const expandedWithOwners = expandEffectiveHtlcFrameTxsWithOwners(proposer.replica.state, [voteB, voteC]);
  expect(expandedWithOwners).toHaveLength(1);
  expect(expandedWithOwners[0]?.owner).toBe(voteC);
});
