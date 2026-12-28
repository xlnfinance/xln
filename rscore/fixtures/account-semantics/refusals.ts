import { computeAccountStateRootCold } from '../../../core/account/commitment/state-root';
import { canonicalAccountJClaimTx } from '../../../core/account/j-claims/pending';
import { createDefaultDelta } from '../../../core/account/state/delta';
import { applyAccountTxToMutableReplica } from '../../../core/account/tx/apply';
import { accountTxFailureMessage } from '../../../core/account/tx/apply-result';
import { decodeAccountTx } from '../../../core/account/tx-validation';
import { createAccountConsensusContext } from '../../../core/entity/account/account-consensus-context';
import { generateLazyEntityId } from '../../../core/entity/factory';
import { buildSettlementHankoDraft } from '../../../core/entity/tx/handlers/payments/settle';
import { signEntityHashes } from '../../../core/hanko/signing';
import { UINT256_MAX } from '../../../core/protocol/boundary/integer-ranges';
import { createEmptyEnv } from '../../../core/runtime';
import type { AccountReplica, AccountTx } from '../../../core/types/account';
import {
  addReplica,
  installJurisdictions,
  makeJurisdiction,
  makeState,
  openWritableEntityAccounts,
  putTestAccountDelta,
  registerTestSigner,
} from '../../../core/__tests__/helpers/cross-j';

const SEED = 'account-refusal-vector';
const DEV_CHAIN = 31_337;
const PUBLIC_CHAIN = 137;
const HASHLOCK = `0x${'ab'.repeat(32)}`;

/** Both sides of one Account with real keys, each with its own replica of it. */
const makeParties = (chainId: number) => {
  const jurisdiction = makeJurisdiction(SEED, chainId, 'a1', 'b2');
  const env = createEmptyEnv(SEED);
  env.quietRuntimeLogs = true;
  installJurisdictions(env, jurisdiction);
  const [left, right] = ['1', '2']
    .map(label => {
      const signerId = registerTestSigner(env, SEED, label);
      return { signerId, entityId: generateLazyEntityId([signerId], 1n).toLowerCase() };
    })
    .sort((a, b) => (a.entityId < b.entityId ? -1 : 1));
  if (!left || !right) throw new Error('REFUSAL_VECTOR_PARTIES_MISSING');
  const view = (self: typeof left, peer: typeof left) => {
    const state = makeState(self.entityId, self.signerId, jurisdiction, peer.entityId);
    addReplica(env, state, self.signerId);
    const account = openWritableEntityAccounts(state).getForWrite(peer.entityId);
    if (!account) throw new Error('REFUSAL_VECTOR_ACCOUNT_MISSING');
    const delta = createDefaultDelta(1);
    delta.collateral = 1_000n;
    delta.leftCreditLimit = 500n;
    delta.rightCreditLimit = 500n;
    putTestAccountDelta(account, delta);
    return { ...self, state, account, peer: peer.entityId };
  };
  return { env, left: view(left, right), right: view(right, left) };
};
type Parties = ReturnType<typeof makeParties>;

const draft = (parties: Parties, side: 'left' | 'right') => {
  const { state, account, peer } = parties[side];
  return buildSettlementHankoDraft(account, state, peer, parties.env);
};

/** What each side would sign next for the committed workspace, or why it may not. */
const nextSignatures = (parties: Parties, side: 'left' | 'right'): readonly string[] | string => {
  try {
    return draft(parties, side).hashesToSign.map(({ type }) => type);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
};

const applyStep = async (parties: Parties, tx: AccountTx, byLeft: boolean, timestamp: number) => {
  decodeAccountTx(tx, 'REFUSAL_VECTOR_PEER_COULD_NOT_SEND');
  const { env } = parties;
  const apply = (account: AccountReplica) => applyAccountTxToMutableReplica(
    account, tx, byLeft, timestamp, 10, { consensusContext: createAccountConsensusContext(env) },
  );
  const result = await apply(parties.left.account);
  const mirrored = await apply(parties.right.account);
  if (mirrored.ok !== result.ok) throw new Error('REFUSAL_VECTOR_SIDES_DIFFER');
  return {
    tx,
    byLeft,
    timestamp,
    ...(result.ok ? {} : { refused: accountTxFailureMessage(result) }),
    ...(result.ok && tx.type === 'request_collateral' ? { events: result.events } : {}),
    accountStateRoot: computeAccountStateRootCold(parties.left.account.state),
    ...(parties.left.account.state.settlementWorkspace
      ? { next: { left: nextSignatures(parties, 'left'), right: nextSignatures(parties, 'right') } }
      : {}),
  };
};

const signedDraft = async (parties: Parties, side: 'left' | 'right'): Promise<AccountTx> => {
  const { signerId, entityId } = parties[side];
  const { tx, hashesToSign } = draft(parties, side);
  if (tx.data.kind !== 'hanko') throw new Error('REFUSAL_VECTOR_DRAFT_INVALID');
  const { settlementHash } = tx.data;
  const sign = async (hash: string | undefined) =>
    (hash === undefined ? undefined : (await signEntityHashes(parties.env, entityId, signerId, [hash]))[0]);
  const settlementHanko = await sign(settlementHash);
  const hanko = tx.data.postProof.hanko
    ?? await sign(hashesToSign.find(({ type }) => type === 'dispute')?.hash);
  return {
    type: 'settle_transition',
    data: {
      ...tx.data,
      ...(settlementHash && settlementHanko ? { settlementHash, settlementHanko } : {}),
      postProof: { ...tx.data.postProof, ...(hanko ? { hanko } : {}) },
    },
  };
};

const upsert: AccountTx = {
  type: 'settle_transition',
  data: { kind: 'upsert', revision: 1, ops: [{ type: 'r2r', tokenId: 1, amount: 4n }], executorIsLeft: true },
};

const settledClaim = ({ left, right }: Parties, jHeight: number, tokenId: number): AccountTx =>
  canonicalAccountJClaimTx({
    type: 'j_event_claim',
    data: {
      jHeight,
      jBlockHash: `0x${String(jHeight).padStart(64, '0')}`,
      events: [{
        type: 'AccountSettled',
        data: {
          leftEntity: left.entityId,
          rightEntity: right.entityId,
          tokenId,
          leftReserve: '0',
          rightReserve: '0',
          collateral: tokenId === 1 ? '1000' : '1',
          ondelta: '0',
          nonce: 1,
        },
      }],
    },
  });

const releaseOrder = async () => {
  const parties = makeParties(DEV_CHAIN);
  const payment: AccountTx = {
    type: 'direct_payment',
    data: {
      tokenId: 1,
      amount: 1n,
      route: [parties.right.entityId],
      fromEntityId: parties.left.entityId,
      toEntityId: parties.right.entityId,
      deliveryMode: 'direct',
    },
  };
  const steps = [await applyStep(parties, upsert, true, 1_000)];
  // The executor (LEFT) must not hold the settlement Hanko before its own proof is pinned.
  const approval = await signedDraft(parties, 'right');
  steps.push(await applyStep(parties, approval, false, 2_000));
  steps.push(await applyStep(parties, await earlyRelease(parties, approval), false, 2_001));
  steps.push(await applyStep(parties, payment, true, 2_002));
  steps.push(await applyStep(parties, await signedDraft(parties, 'left'), true, 3_000));
  const release = await signedDraft(parties, 'right');
  if (release.type !== 'settle_transition' || release.data.kind !== 'hanko') throw new Error('REFUSAL_VECTOR_RELEASE_INVALID');
  const { settlementHash: _hash, ...withoutHash } = release.data;
  steps.push(await applyStep(parties, { type: 'settle_transition', data: withoutHash }, false, 3_999));
  steps.push(await applyStep(parties, release, false, 4_000));
  // Block 8 carries the settlement nonce for another token only. Its finality
  // would prune the claim of block 7, so token 1 would keep what it paid out.
  for (const [byLeft, jHeight, tokenId] of [
    [true, 7, 1], [true, 8, 2], [false, 8, 2], [false, 7, 1], [false, 8, 2],
  ] as const) {
    steps.push(await applyStep(parties, settledClaim(parties, jHeight, tokenId), byLeft, 5_000));
  }
  return { name: 'settlement-release-order', account: describeAccount(parties), steps };
};

const earlyRelease = async (parties: Parties, approval: AccountTx): Promise<AccountTx> => {
  if (approval.type !== 'settle_transition' || approval.data.kind !== 'hanko') {
    throw new Error('REFUSAL_VECTOR_APPROVAL_INVALID');
  }
  const settlementHash = parties.left.account.state.settlementWorkspace?.settlementHash;
  if (!settlementHash) throw new Error('REFUSAL_VECTOR_SETTLEMENT_HASH_MISSING');
  const [settlementHanko] = await signEntityHashes(
    parties.env, parties.right.entityId, parties.right.signerId, [settlementHash],
  );
  if (!settlementHanko) throw new Error('REFUSAL_VECTOR_SETTLEMENT_HANKO_MISSING');
  return { type: 'settle_transition', data: { ...approval.data, settlementHash, settlementHanko } };
};

/** A signed frame we refuse keeps this text in the Account leaf, so it is consensus data. */
const peerTransactions = ({ left, right }: Parties): readonly AccountTx[] => {
  const lock = { lockId: HASHLOCK, hashlock: HASHLOCK, timelock: 60_000n, revealBeforeHeight: 100, amount: 10n, tokenId: 1 };
  const pay = {
    tokenId: 1,
    amount: 5_000n,
    route: [right.entityId],
    fromEntityId: left.entityId,
    toEntityId: right.entityId,
    deliveryMode: 'direct' as const,
  };
  return [
    { type: 'swap_cancel_request', data: { offerId: 'never-existed' } },
    { type: 'htlc_lock', data: { ...lock, timelock: 1_000n } },
    { type: 'htlc_lock', data: { ...lock, revealBeforeHeight: 10 } },
    { type: 'htlc_lock', data: { ...lock, amount: 0n } },
    { type: 'htlc_lock', data: { ...lock, amount: 5_000n } },
    { type: 'htlc_resolve', data: { lockId: HASHLOCK, outcome: 'secret', secret: `0x${'42'.repeat(32)}` } },
    { type: 'direct_payment', data: pay },
    { type: 'direct_payment', data: { ...pay, amount: 0n } },
    { type: 'direct_payment', data: { ...pay, fromEntityId: right.entityId, toEntityId: left.entityId, route: [left.entityId] } },
    { type: 'set_credit_limit', data: { tokenId: 1, amount: -1n } },
    { type: 'settle_transition', data: { kind: 'clear', revision: 1, workspaceHash: `0x${'33'.repeat(32)}` } },
    {
      type: 'cross_pull_close',
      data: {
        pullId: 'never-existed',
        crossJurisdiction: { orderId: 'order', routeHash: HASHLOCK, leg: 'source' },
        binary: '0x',
      },
    },
  ];
};

const peerRefusals = async () => {
  const parties = makeParties(DEV_CHAIN);
  const steps = [];
  for (const tx of peerTransactions(parties)) steps.push(await applyStep(parties, tx, true, 1_000));
  return { name: 'peer-refusals', account: describeAccount(parties), steps };
};

/** The maker's order must fit what it can still send and, with its other open orders, what it can still receive. */
const swapOfferRefusals = async () => {
  const parties = makeParties(DEV_CHAIN);
  const offer = (changes: Partial<Extract<AccountTx, { type: 'swap_offer' }>['data']> = {}): AccountTx => ({
    type: 'swap_offer',
    data: {
      offerId: 'first', giveTokenId: 1, giveTokenDecimals: 6, giveAmount: 200n, wantTokenId: 3, wantTokenDecimals: 6,
      wantAmount: 200n, maxFee: 0n, minNetReceive: 200n, ...changes,
    },
  });
  const sized = (offerId: string, amount: bigint): AccountTx =>
    offer({ offerId, giveAmount: amount, wantAmount: amount, minNetReceive: amount });
  const receiveLimit: AccountTx = { type: 'set_credit_limit', data: { tokenId: 3, amount: 300n } };
  const refused = [
    offer({ offerId: 'a:b' }),
    offer({ giveTokenDecimals: 256 }),
    offer({ giveAmount: 0n }),
    offer({ giveAmount: UINT256_MAX, wantAmount: 0n }),
    offer({ maxFee: 200n }),
    offer({ maxFee: -1n }),
    offer({ minNetReceive: 0n }),
    offer({ minNetReceive: 201n }),
    offer({ maxFee: 1n }),
    offer({ wantTokenId: 1 }),
    offer({ giveTokenId: 2, giveTokenDecimals: 18 }),
    offer({ giveAmount: UINT256_MAX }),
    offer({ priceTicks: 0n }),
    offer({ priceTicks: 9_000n }),
    sized('first', 501n),
    offer(),
  ];
  const steps = [];
  for (const tx of refused) steps.push(await applyStep(parties, tx, true, 1_000));
  if (steps.some(step => step.refused === undefined)) throw new Error('REFUSAL_VECTOR_OFFER_ACCEPTED');
  steps.push(await applyStep(parties, receiveLimit, true, 1_000));
  steps.push(await applyStep(parties, receiveLimit, false, 1_000));
  for (const tx of [offer(), offer(), sized('second', 101n), sized('second', 100n), sized('third', 1n)]) {
    steps.push(await applyStep(parties, tx, true, 1_000));
  }
  // The other side sells the same pair the other way round.
  steps.push(await applyStep(parties, offer({
    offerId: 'peer', giveTokenId: 3, wantTokenId: 1, giveAmount: 200n, wantAmount: 200n, minNetReceive: 200n,
  }), false, 1_000));
  return { name: 'swap-offer-refusals', account: describeAccount(parties), steps };
};

/** The tariff is priced in the requested token, so only that token may pay it. A refused or skipped request takes no fee. */
const collateralRequests = async () => {
  const parties = makeParties(DEV_CHAIN);
  const request = (changes: Partial<Extract<AccountTx, { type: 'request_collateral' }>['data']> = {}): AccountTx =>
    ({ type: 'request_collateral', data: { tokenId: 1, amount: 200n, feeTokenId: 1, feeAmount: 13n, policyVersion: 1, ...changes } });
  const policy = (tokenId: number, baseFee: bigint, liquidityFeeBps: bigint, gasFee: bigint): AccountTx =>
    ({ type: 'rebalance_policy', data: { tokenId, policyVersion: 1, baseFee, liquidityFeeBps, gasFee } });
  const credit: AccountTx = { type: 'set_credit_limit', data: { tokenId: 3, amount: 300n } };
  const otherToken = [{ feeTokenId: 3 }, { feeTokenId: 2 }] as const;
  const steps = [];
  const add = async (tx: AccountTx, byLeft = true) => {
    const step = await applyStep(parties, tx, byLeft, 1_000);
    steps.push(step);
    return step;
  };
  const refuse = async (tx: AccountTx) => {
    if ((await add(tx)).refused === undefined) throw new Error('REFUSAL_VECTOR_COLLATERAL_REQUEST_ACCEPTED');
  };
  const accept = async (tx: AccountTx, byLeft = true) => {
    if ((await add(tx, byLeft)).refused !== undefined) throw new Error('REFUSAL_VECTOR_COLLATERAL_REQUEST_REFUSED');
  };
  await accept(credit);
  await accept(credit, false);
  // Before the hub has a tariff, a foreign fee token is still the first fault named.
  for (const changes of [{}, { feeTokenId: 3 }, { tokenId: 2 }]) await refuse(request(changes));
  await accept(policy(1, 10n, 100n, 1n), false);
  await accept(policy(3, 0n, 0n, 0n), false);
  for (const fee of otherToken) {
    for (const changes of [
      {}, { policyVersion: 2 }, { feeAmount: 12n }, { feeAmount: 0n }, { amount: 13n }, { amount: 5_000n, feeAmount: 600n },
    ]) await refuse(request({ ...changes, ...fee }));
  }
  for (const changes of [
    { amount: 0n }, { policyVersion: 2 }, { feeAmount: 12n }, { amount: 5_000n, feeAmount: 501n },
  ]) await refuse(request(changes));
  // The fee takes the whole request: nothing is stored and nothing is paid.
  for (const changes of [{ amount: 13n }, { amount: 12n }]) await accept(request(changes));
  await accept(request());
  await accept(request({ amount: 300n, feeAmount: 20n }));
  await refuse(request({ feeTokenId: 3 }));
  await accept({ type: 'request_collateral', data: { tokenId: 3, amount: 50n, feeAmount: 0n, policyVersion: 1 } });
  return { name: 'collateral-requests', account: describeAccount(parties), steps };
};

/** A public chain needs minutes, not seconds, per hop; the longest signed lock grows with it. */
const longestLock = async (name: string, chainId: number, horizonMs: number) => {
  const parties = makeParties(chainId);
  const lock = (timelock: number): AccountTx => ({
    type: 'htlc_lock',
    data: { lockId: HASHLOCK, hashlock: HASHLOCK, timelock: BigInt(timelock), revealBeforeHeight: 100, amount: 10n, tokenId: 1 },
  });
  const steps = [];
  for (const timelock of [1_000 + horizonMs + 1, 1_000 + horizonMs]) {
    steps.push(await applyStep(parties, lock(timelock), true, 1_000));
  }
  return { name, account: describeAccount(parties), steps };
};

/** A number the chain word or a uint16 token cannot hold dies at decode, before any Account state. */
const decodeBoundary = () => {
  const entity = `0x${'11'.repeat(32)}`;
  const collateral = (amount: bigint, tokenId = 1): AccountTx =>
    ({ type: 'request_collateral', data: { tokenId, amount, feeAmount: 0n, policyVersion: 1 } });
  const policy = (baseFee: bigint, tokenId = 1): AccountTx =>
    ({ type: 'rebalance_policy', data: { tokenId, policyVersion: 1, baseFee, liquidityFeeBps: 1n, gasFee: 1n } });
  const settlement = (amount: bigint): AccountTx => ({
    type: 'settle_transition',
    data: { kind: 'upsert', revision: 1, ops: [{ type: 'r2r', tokenId: 1, amount }], executorIsLeft: true },
  });
  const borrow = (tokenId: number): AccountTx => ({
    type: 'lending_borrow_request',
    data: {
      requestId: 'borrow-2222222222222222', hubEntityId: entity, borrowerEntityId: entity, tokenId, amount: 1n,
      termId: '1d', maxInterestBps: 100, maxLateMs: 86_400_000, expiresAt: 5_000,
    },
  });
  const repay = (tokenId: number): AccountTx => ({
    type: 'lending_repay',
    data: { loanId: 'loan-0327fd9035d42518', hubEntityId: entity, borrowerEntityId: entity, tokenId, amount: 1n, claimHash: entity },
  });
  // The engine reads only the fields it knows. An extra or mistyped one must not reach a frame hash.
  const { data } = settlement(1n);
  const malformed = [
    { type: 'settle_transition', data: { ...data, extra: 1 } },
    { type: 'settle_transition', data: { ...data, ops: [] } },
    { type: 'settle_transition', data: { ...data, ops: [{ type: 'r2r', tokenId: 1, amount: 1n, extra: 1 }] } },
    { type: 'settle_transition', data: { ...data, revision: '1' } },
    { type: 'settle_transition', data: { kind: 'hanko', revision: 1, workspaceHash: HASHLOCK, settlementNonce: 1, postProof: {} } },
    { type: 'cross_pull_close', data: { pullId: 'a', binary: '0x' } },
    { type: 'lending_close_request', data: { positionId: 'lend-1111111111111111', hubEntityId: entity, lenderEntityId: entity.toUpperCase() } },
    { type: 'lending_rate', data: { positionId: 'lend-1111111111111111', hubEntityId: entity, lenderEntityId: entity, tokenId: 1, claimHash: entity, interestBps: -1 } },
    { type: 'swap_resolve', data: { offerId: 'offer', fillRatio: 0, cancelRemainder: false, feeTokenId: 65_536 } },
    { type: 'htlc_lock', data: { lockId: 'lock', hashlock: entity, timelock: 1n, revealBeforeHeight: 1, amount: 1n, tokenId: 1 } },
    { type: 'cross_pull_lock', data: { leg: 'source' } },
  ];
  const amounts = [UINT256_MAX, -UINT256_MAX, UINT256_MAX + 1n, -UINT256_MAX - 1n, 10n ** 78n];
  const tokens = [65_535, 65_536, 4_294_967_297];
  return [
    ...amounts.flatMap(amount => [collateral(amount), policy(amount), settlement(amount)]),
    ...tokens.flatMap(tokenId => [collateral(1n, tokenId), policy(1n, tokenId), borrow(tokenId), repay(tokenId)]),
    ...malformed,
  ].map((tx) => {
    try {
      return { tx: decodeAccountTx(tx, 'VECTOR'), accepted: true };
    } catch {
      return { tx, accepted: false };
    }
  });
};

const describeAccount = ({ env, left, right }: Parties) => ({
  left: left.entityId,
  right: right.entityId,
  chainId: left.account.state.domain.chainId,
  depository: left.account.state.domain.depositoryAddress,
  watchSeed: left.account.state.watchSeed,
  clauseEvaluator: [...env.state.jReplicas.values()][0]?.contracts?.clauseEvaluator,
});

export const executeAccountRefusalSemanticVector = async () => ({
  version: 1,
  canonicalSource: 'TypeScript decodeAccountTx and applyAccountTxToMutableReplica',
  decode: decodeBoundary(),
  cases: [
    await peerRefusals(),
    await swapOfferRefusals(),
    await collateralRequests(),
    await longestLock('longest-lock-dev-chain', DEV_CHAIN, 87_440_000),
    await longestLock('longest-lock-public-chain', PUBLIC_CHAIN, 117_300_000),
    await releaseOrder(),
  ],
});
