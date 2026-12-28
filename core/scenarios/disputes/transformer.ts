/**
 * Worst-case programmable swap dispute: both peers hold a locally signed
 * resolution frame while the network is partitioned. The starter commits its
 * swap arguments at dispute start; the non-starter closes with a newer signed
 * proof and its opposite-side arguments before the timeout.
 */

import { ethers } from 'ethers';
import { defaultAccountDisputeConfig } from '../../account/config/dispute-config';

import type { AccountFrame, AccountInput, AccountReplica } from '../../types/account';
import type { EntityTx } from '../../types/entity-tx';
import type { RoutedEntityInput, RuntimeReplica } from '../../runtime/types';
import type { JAdapter } from '../../jurisdiction/adapter/types';
import { deriveDisputeTokenFinalization } from '../../protocol/dispute/finalization';
import { decodeInt512, decodeInt768, decodeUint768, encodeInt768 } from '../../protocol/crypto/abi-money';
import { deriveSwapNetAuthorization } from '../../account/swap/swap-net-authorization';
import { getStaticSwapTokenDimensions } from '../../books/swap';
import { safeStringify } from '../../protocol/serialization';
import { buildCurrentDisputeArgumentPlan } from '../../protocol/dispute/arguments';
import { decodeJBatch, type JBatch } from '../../jurisdiction/machine/batch';
import { bootScenario, fundEntities, registerEntities } from '../harness/boot';
import {
  assert,
  converge,
  enableStrictScenario,
  findReplica,
  getProcess,
  processJEvents,
  syncChain,
  pinScenarioJurisdictionUnix,
  usd,
} from '../harness/helpers';

const USDC = 1;
const WETH = 2;
const MAX_FILL_RATIO = 65_535n;
const WETH_LOT = 1_000_000_000_000n;
const DETERMINISTIC_DISPUTE_START_UNIX = 4_102_445_800;

type Registered = { id: string; signer: string; name: string };
type DecodedArguments = { swapFills: Array<{ give: bigint; want: bigint }> };
type AccountAckInput = Extract<AccountInput, { kind: 'ack' }>;
type AccountProposalInput = Extract<AccountInput, { kind: 'ack_frame' }>;

const requireRegistered = (value: Registered | undefined, name: string): Registered => {
  if (!value) throw new Error(`DISPUTE_TRANSFORMER_MISSING_ENTITY:${name}`);
  return value;
};

const takeQueuedEnvelope = (
  env: RuntimeReplica,
  matches: (output: RoutedEntityInput) => boolean,
): RoutedEntityInput | undefined => {
  const take = (
    queue: readonly RoutedEntityInput[],
    assign: (remaining: RoutedEntityInput[]) => void,
  ): RoutedEntityInput | undefined => {
    const index = queue.findIndex(matches);
    if (index < 0) return undefined;
    const output = queue[index];
    if (!output) throw new Error('DISPUTE_TRANSFORMER_QUEUED_OUTPUT_MISSING');
    assign(queue.filter((_, outputIndex) => outputIndex !== index));
    return output;
  };
  return take(env.pendingNetworkOutputs ?? [], (remaining) => { env.pendingNetworkOutputs = remaining; })
    ?? take(env.runtimeMempool.entityInputs, (remaining) => { env.runtimeMempool.entityInputs = remaining; });
};

const offersCommitted = (
  env: RuntimeReplica,
  leftEntityId: string,
  rightEntityId: string,
  offerIds: readonly string[],
): boolean => {
  const left = findReplica(env, leftEntityId)[1].state.accounts.get(rightEntityId);
  const right = findReplica(env, rightEntityId)[1].state.accounts.get(leftEntityId);
  return Boolean(left && right && offerIds.every(id =>
    left.state.swapOffers.has(id) && right.state.swapOffers.has(id)
  ));
};

const frameTxTypes = (frame: AccountFrame | undefined): string[] =>
  frame?.accountTxs.map((tx) => tx.type) ?? [];

const accountEvidenceSummary = (account: AccountReplica | undefined) => ({
  status: account?.status,
  pendingFrameTxs: frameTxTypes(account?.pendingFrame),
  mempool: account?.mempool,
});

const findAccountAck = (txs: readonly EntityTx[] | undefined): AccountAckInput | undefined => {
  // AccountInput is a raw top-level Runtime outbox item. Never restore readers
  // for the Runtime output nesting shape.
  for (const tx of txs ?? []) {
    if (tx.type === 'accountInput' && tx.data.kind === 'ack') return structuredClone(tx.data);
  }
  return undefined;
};

const findSwapProposal = (
  txs: readonly EntityTx[] | undefined,
  fromEntityId: string,
  toEntityId: string,
  offerId: string,
): AccountProposalInput | undefined => {
  for (const tx of txs ?? []) {
    if (tx.type === 'accountInput' && tx.data.kind === 'ack_frame') {
      const matchesParticipants = tx.data.fromEntityId === fromEntityId && tx.data.toEntityId === toEntityId;
      const containsOffer = tx.data.proposal.frame.accountTxs.some((accountTx) =>
        accountTx.type === 'swap_offer' && accountTx.data.offerId === offerId
      );
      if (matchesParticipants && containsOffer) return structuredClone(tx.data);
    }
  }
  return undefined;
};

const takePendingSwapProposal = (
  env: RuntimeReplica,
  fromEntityId: string,
  toEntityId: string,
  offerId: string,
): AccountProposalInput | undefined => {
  const output = takeQueuedEnvelope(env, (candidate) =>
    findSwapProposal(candidate.entityTxs, fromEntityId, toEntityId, offerId) !== undefined
  );
  if (!output) return undefined;
  const proposal = findSwapProposal(output.entityTxs, fromEntityId, toEntityId, offerId);
  if (!proposal) throw new Error(`DISPUTE_TRANSFORMER_SWAP_PROPOSAL_MISSING:${offerId}`);
  return proposal;
};

const capturePendingSwapProposal = async (
  env: RuntimeReplica,
  fromEntityId: string,
  toEntityId: string,
  offerId: string,
): Promise<AccountProposalInput> => {
  const process = await getProcess();
  for (let cycle = 0; cycle < 24; cycle += 1) {
    const proposal = takePendingSwapProposal(env, fromEntityId, toEntityId, offerId);
    if (proposal) return proposal;
    await process(env);
  }
  throw new Error(`DISPUTE_TRANSFORMER_SWAP_PROPOSAL_NOT_QUEUED:${offerId}`);
};

const captureQueuedAck = (env: RuntimeReplica, toEntityId: string): AccountAckInput | undefined => {
  const queues = [
    env.pendingNetworkOutputs ?? [],
    env.runtimeMempool.entityInputs,
  ];
  for (const queue of queues) {
    for (const envelope of queue) {
      const ack = findAccountAck(envelope.entityTxs);
      if (ack?.toEntityId === toEntityId) return ack;
    }
  }
  return undefined;
};

const requirePendingResolution = (account: AccountReplica | undefined, side: string): AccountFrame => {
  const frame = account?.pendingFrame;
  const types = frameTxTypes(frame);
  if (!frame || !types.includes('swap_resolve')) {
    throw new Error(`DISPUTE_TRANSFORMER_PENDING_FRAME_MISSING:${side}:${types.join(',') || 'none'}`);
  }
  return frame;
};

const requirePendingSwapResolution = (
  frame: AccountFrame,
  offerId: string,
  expectedGiveAmount: bigint,
): void => {
  const resolution = frame.accountTxs.find((tx) =>
    tx.type === 'swap_resolve' && tx.data.offerId === offerId
  );
  if (resolution?.type !== 'swap_resolve') {
    throw new Error(`DISPUTE_TRANSFORMER_MATCHER_RESOLUTION_MISSING:${offerId}`);
  }
  if (resolution.data.giveAmount !== expectedGiveAmount) {
    throw new Error(
      `DISPUTE_TRANSFORMER_MATCHER_FILL_MISMATCH:${offerId}:` +
      `${resolution.data.giveAmount}:${expectedGiveAmount}`,
    );
  }
};

const containsPartitionedAccountInput = (
  txs: readonly EntityTx[] | undefined,
  leftEntityId: string,
  rightEntityId: string,
): boolean => {
  for (const tx of txs ?? []) {
    if (tx.type === 'accountInput') {
      const participants = new Set([tx.data.fromEntityId, tx.data.toEntityId]);
      if (participants.size === 2 && participants.has(leftEntityId) && participants.has(rightEntityId)) return true;
    }
  }
  return false;
};

const dropPartitionedOutputs = (
  env: RuntimeReplica,
  leftEntityId: string,
  rightEntityId: string,
): void => {
  const keep = (output: { entityTxs?: EntityTx[] }): boolean =>
    !containsPartitionedAccountInput(output.entityTxs, leftEntityId, rightEntityId);
  env.pendingNetworkOutputs = (env.pendingNetworkOutputs ?? []).filter(keep);
  env.runtimeMempool.entityInputs = env.runtimeMempool.entityInputs.filter(keep);
};

const countOrderbookRows = (env: RuntimeReplica, offerIds: ReadonlySet<string>): number => {
  let rows = 0;
  for (const replica of env.state.eReplicas.values()) {
    for (const book of replica.state.orderbookExt?.books?.values() ?? []) {
      for (const orderId of book.orders.keys()) {
        if ([...offerIds].some((offerId) => orderId === offerId || orderId.endsWith(`:${offerId}`))) rows++;
      }
    }
  }
  return rows;
};

const orderbookRowsByEntity = (
  env: RuntimeReplica,
  offerIds: ReadonlySet<string>,
): Record<string, string[]> => Object.fromEntries(
  [...env.state.eReplicas.values()].map((replica) => [
    replica.state.entityId.slice(-4),
    [...(replica.state.orderbookExt?.books?.values() ?? [])]
      .flatMap((book) => [...book.orders.keys()])
      .filter((orderId) =>
        [...offerIds].some((offerId) => orderId === offerId || orderId.endsWith(`:${offerId}`))
      ),
  ]),
);

const transformerClauseArguments = (
  encoded: string,
  context: string,
  clauseIndex = 0,
): string => {
  // Account.sol supplies empty evidence when the starter did not precommit
  // arguments for the newer proof selected by the finalizer.
  if (encoded === '0x') return '0x';
  const coder = ethers.AbiCoder.defaultAbiCoder();
  const [clauses] = coder.decode(['bytes[]'], encoded) as unknown as [string[]];
  const clause = clauses[clauseIndex];
  if (!clause) throw new Error(`DISPUTE_TRANSFORMER_CLAUSE_MISSING:${context}:${clauseIndex}`);
  return clause;
};

const decodeArguments = (encoded: string, context: string): DecodedArguments => {
  const clause = transformerClauseArguments(encoded, context);
  const coder = ethers.AbiCoder.defaultAbiCoder();
  const [decoded] = coder.decode(
    ['tuple(tuple(uint256 give, uint256 want)[] swapFills)'],
    clause,
  ) as unknown as [{ swapFills: readonly { give: bigint; want: bigint }[] }];
  // ethers Result loses named keys under object-spread; copy fields explicitly.
  return {
    swapFills: Array.from(decoded.swapFills, fill => ({ give: BigInt(fill.give), want: BigInt(fill.want) })),
  };
};

const currentDelta = (account: AccountReplica, tokenId: number) => {
  const delta = account.state.deltas.get(tokenId);
  if (!delta) throw new Error(`DISPUTE_TRANSFORMER_BASE_DELTA_MISSING:${tokenId}`);
  return delta;
};

const readDebtOutstanding = async (jadapter: JAdapter, entityId: string, tokenId: number): Promise<bigint> =>
  decodeUint768(await jadapter.depository.debtOutstanding(entityId, tokenId));

export async function runDisputeTransformer(runtimeReplica: RuntimeReplica): Promise<RuntimeReplica> {
  const process = await getProcess();
  const { env, jadapter, jurisdiction } = await bootScenario({
    name: 'dispute-transformer',
    signerIds: ['2', '3', '4', '5'],
    runtimeReplica,
  });
  env.quietRuntimeLogs = true;
  env.scenarioLogLevel = 'info';
  const restoreStrict = enableStrictScenario(env, 'dispute-transformer');

  try {
    const registered = await registerEntities(env, jadapter, [
      { name: 'Alice', signer: '2', position: { x: -20, y: -30, z: 0 } },
      { name: 'Hub', signer: '3', position: { x: 20, y: -30, z: 0 } },
      { name: 'Bob', signer: '4', position: { x: 40, y: -10, z: 0 } },
      { name: 'Carol', signer: '5', position: { x: -40, y: -10, z: 0 } },
    ], jurisdiction) as Registered[];
    const alice = requireRegistered(registered[0], 'Alice');
    const hub = requireRegistered(registered[1], 'Hub');
    const bob = requireRegistered(registered[2], 'Bob');
    const carol = requireRegistered(registered[3], 'Carol');
    assert(alice.id.toLowerCase() < hub.id.toLowerCase(), 'Alice must be canonical left', env);

    await fundEntities(env, jadapter, [
      { id: alice.id, tokenId: USDC, amount: usd(2_000_000) },
      { id: hub.id, tokenId: USDC, amount: usd(2_000_000) },
      { id: alice.id, tokenId: WETH, amount: 100n * 10n ** 18n },
      { id: hub.id, tokenId: WETH, amount: 100n * 10n ** 18n },
      { id: bob.id, tokenId: USDC, amount: usd(2_000_000) },
      { id: carol.id, tokenId: USDC, amount: usd(2_000_000) },
      { id: bob.id, tokenId: WETH, amount: 100n * 10n ** 18n },
      { id: carol.id, tokenId: WETH, amount: 100n * 10n ** 18n },
    ]);

    await process(env, [
      {
        entityId: alice.id,
        signerId: alice.signer,
        entityTxs: [{ type: 'openAccount', data: {
          targetEntityId: hub.id,
          disputeConfig: defaultAccountDisputeConfig(),
        } }],
      },
      {
        entityId: bob.id,
        signerId: bob.signer,
        entityTxs: [{ type: 'openAccount', data: {
          targetEntityId: hub.id,
          disputeConfig: defaultAccountDisputeConfig(),
        } }],
      },
      {
        entityId: carol.id,
        signerId: carol.signer,
        entityTxs: [{ type: 'openAccount', data: {
          targetEntityId: alice.id,
          disputeConfig: defaultAccountDisputeConfig(),
        } }],
      },
    ]);
    await converge(env, 12);
    await process(env, [
      {
        entityId: alice.id,
        signerId: alice.signer,
        entityTxs: [
          { type: 'extendCredit', data: { counterpartyEntityId: hub.id, tokenId: USDC, amount: usd(1_000_000) } },
          { type: 'extendCredit', data: { counterpartyEntityId: hub.id, tokenId: WETH, amount: 100n * 10n ** 18n } },
          { type: 'extendCredit', data: { counterpartyEntityId: carol.id, tokenId: USDC, amount: usd(1_000_000) } },
          { type: 'extendCredit', data: { counterpartyEntityId: carol.id, tokenId: WETH, amount: 100n * 10n ** 18n } },
        ],
      },
      {
        entityId: hub.id,
        signerId: hub.signer,
        entityTxs: [
          { type: 'extendCredit', data: { counterpartyEntityId: alice.id, tokenId: USDC, amount: usd(1_000_000) } },
          { type: 'extendCredit', data: { counterpartyEntityId: alice.id, tokenId: WETH, amount: 100n * 10n ** 18n } },
          { type: 'extendCredit', data: { counterpartyEntityId: bob.id, tokenId: USDC, amount: usd(1_000_000) } },
          { type: 'extendCredit', data: { counterpartyEntityId: bob.id, tokenId: WETH, amount: 100n * 10n ** 18n } },
        ],
      },
      {
        entityId: bob.id,
        signerId: bob.signer,
        entityTxs: [
          { type: 'extendCredit', data: { counterpartyEntityId: hub.id, tokenId: USDC, amount: usd(1_000_000) } },
          { type: 'extendCredit', data: { counterpartyEntityId: hub.id, tokenId: WETH, amount: 100n * 10n ** 18n } },
        ],
      },
      {
        entityId: carol.id,
        signerId: carol.signer,
        entityTxs: [
          { type: 'extendCredit', data: { counterpartyEntityId: alice.id, tokenId: USDC, amount: usd(1_000_000) } },
          { type: 'extendCredit', data: { counterpartyEntityId: alice.id, tokenId: WETH, amount: 100n * 10n ** 18n } },
        ],
      },
    ]);
    await converge(env, 16);

    const { DEFAULT_SPREAD_DISTRIBUTION } = await import('../../books/swap');
    await process(env, [{
      entityId: hub.id,
      signerId: hub.signer,
      entityTxs: [{
        type: 'initOrderbookExt',
        data: {
          name: 'Dispute matcher hub',
          spreadDistribution: DEFAULT_SPREAD_DISTRIBUTION,
          referenceTokenId: USDC,
          usdQuoteAuthorityEntityId: alice.id,
          minTradeSize: 0n,
        },
      }],
    }]);
    await converge(env, 8);

    // Capture one genuine, quorum-certified ACK and let the original delivery
    // settle normally. Replaying this exact ACK after disputeStart proves the
    // frozen Account gate rejects late/retried transport input, not merely a
    // hand-written test fixture.
    await process(env, [{
      entityId: hub.id,
      signerId: hub.signer,
      entityTxs: [{
        type: 'directPayment',
        data: {
          targetEntityId: alice.id,
          tokenId: USDC,
          amount: usd(11),
          route: [hub.id, alice.id],
          deliveryMode: 'direct',
          description: 'signed-base-payment-and-late-ack-source',
        },
      }],
    }]);
    let lateAck: AccountAckInput | undefined;
    for (let round = 0; round < 16; round += 1) {
      lateAck ??= captureQueuedAck(env, hub.id);
      await process(env);
    }
    await converge(env, 16);
    assert(!!lateAck, 'Failed to capture a real signed ACK for late-delivery replay', env);

    const giveAmount = MAX_FILL_RATIO * WETH_LOT;
    const aliceWantAmount = MAX_FILL_RATIO * 3_000n;
    const hubGiveAmount = 32_768n * WETH_LOT;
    const hubWantAmount = 32_768n * 3_100n;

    await process(env, [{
      entityId: alice.id,
      signerId: alice.signer,
      entityTxs: [
        { type: 'placeSwapOffer', data: { counterpartyEntityId: hub.id, offerId: 'alice-maker-left', giveTokenId: WETH, giveAmount, wantTokenId: USDC, ...getStaticSwapTokenDimensions(WETH, USDC), wantAmount: aliceWantAmount, ...deriveSwapNetAuthorization(aliceWantAmount, 1) } },
      ],
    }]);
    await converge(env, 16);
    assert(offersCommitted(env, alice.id, hub.id, ['alice-maker-left']), 'Alice maker offer did not commit', env);
    assert(
      findReplica(env, alice.id)[1].state.orderbookExt === undefined,
      'User Entity commits the maker offer without becoming a matcher',
      env,
    );
    assert(
      countOrderbookRows(env, new Set(['alice-maker-left'])) === 1,
      'Hub matcher owns the single canonical book row',
      env,
    );

    // Initialize the second independent matcher only after Alice's historical
    // maker commit. Its empty book will later contain only Hub's maker.
    await process(env, [{
      entityId: alice.id,
      signerId: alice.signer,
      entityTxs: [{
        type: 'initOrderbookExt',
        data: {
          name: 'Dispute matcher alice',
          spreadDistribution: DEFAULT_SPREAD_DISTRIBUTION,
          referenceTokenId: USDC,
          usdQuoteAuthorityEntityId: hub.id,
          minTradeSize: 0n,
        },
      }],
    }]);
    await converge(env, 12);
    assert(findReplica(env, alice.id)[1].state.orderbookExt !== undefined, 'Alice matcher did not initialize', env);

    await process(env, [{
      entityId: hub.id,
      signerId: hub.signer,
      entityTxs: [
        {
          type: 'placeSwapOffer',
          data: {
            counterpartyEntityId: alice.id,
            offerId: 'hub-maker-right',
            giveTokenId: WETH,
            ...getStaticSwapTokenDimensions(WETH, USDC),
            giveAmount: hubGiveAmount,
            wantTokenId: USDC,
            wantAmount: hubWantAmount,
            ...deriveSwapNetAuthorization(hubWantAmount, 1),
          },
        },
      ],
    }]);
    await converge(env, 16);
    assert(
      offersCommitted(env, alice.id, hub.id, ['alice-maker-left', 'hub-maker-right']),
      'Both maker offers did not commit',
      env,
    );

    // Produce the exact signed peer proposals that the two independent
    // matchers consume. We intercept them before delivery so the opposing
    // HTLC resolution enters the same Entity frame as matcher-generated
    // swap_resolve. No scenario-only Account frame or state mutation exists.
    await process(env, [{
      entityId: bob.id,
      signerId: bob.signer,
      entityTxs: [{
        type: 'placeSwapOffer',
        data: {
          counterpartyEntityId: hub.id,
          offerId: 'bob-taker-hub',
          giveTokenId: USDC,
          ...getStaticSwapTokenDimensions(USDC, WETH),
          giveAmount: 16_384n * 3_000n,
          wantTokenId: WETH,
          wantAmount: 16_384n * WETH_LOT,
          ...deriveSwapNetAuthorization(16_384n * WETH_LOT, 1),
        },
      }],
    }]);
    const bobProposal = await capturePendingSwapProposal(
      env,
      bob.id,
      hub.id,
      'bob-taker-hub',
    );

    await process(env, [{
      entityId: carol.id,
      signerId: carol.signer,
      entityTxs: [{
        type: 'placeSwapOffer',
        data: {
          counterpartyEntityId: alice.id,
          offerId: 'carol-taker-alice',
          giveTokenId: USDC,
          ...getStaticSwapTokenDimensions(USDC, WETH),
          giveAmount: 32_768n * 3_100n,
          wantTokenId: WETH,
          wantAmount: 32_768n * WETH_LOT,
          ...deriveSwapNetAuthorization(32_768n * WETH_LOT, 1),
        },
      }],
    }]);
    const carolProposal = await capturePendingSwapProposal(
      env,
      carol.id,
      alice.id,
      'carol-taker-alice',
    );

    const base = findReplica(env, alice.id)[1].state.accounts.get(hub.id);
    assert(!!base, 'Base bilateral account missing', env);
    assert(
      currentDelta(base!, USDC).offdelta === usd(11),
      `Signed base payment mismatch actual=${currentDelta(base!, USDC).offdelta} expected=${usd(11)}`,
      env,
    );
    const baseHeight = base!.currentHeight;
    const baseProofHash = findReplica(env, hub.id)[1].state.accounts.get(alice.id)?.counterpartyDisputeProofBodyHash;
    assert(!!baseProofHash, 'Last mutually signed dispute ProofBody missing', env);
    await process(env, [
      {
        entityId: alice.id,
        signerId: alice.signer,
        entityTxs: [
          { type: 'accountInput', data: carolProposal },
        ],
      },
      {
        entityId: hub.id,
        signerId: hub.signer,
        entityTxs: [
          { type: 'accountInput', data: bobProposal },
        ],
      },
    ]);
    dropPartitionedOutputs(env, alice.id, hub.id);
    for (let round = 0; round < 8; round += 1) {
      const aliceAccount = findReplica(env, alice.id)[1].state.accounts.get(hub.id);
      const hubAccount = findReplica(env, hub.id)[1].state.accounts.get(alice.id);
      if (aliceAccount?.pendingFrame && hubAccount?.pendingFrame) break;
      await process(env);
      dropPartitionedOutputs(env, alice.id, hub.id);
    }

    const alicePendingAccount = findReplica(env, alice.id)[1].state.accounts.get(hub.id);
    const hubPendingAccount = findReplica(env, hub.id)[1].state.accounts.get(alice.id);
    const alicePending = requirePendingResolution(alicePendingAccount, 'alice');
    const hubPending = requirePendingResolution(hubPendingAccount, 'hub');
    if (!alicePendingAccount || !hubPendingAccount) throw new Error('DISPUTE_TRANSFORMER_PENDING_ACCOUNT_MISSING');
    requirePendingSwapResolution(alicePending, 'hub-maker-right', hubGiveAmount);
    requirePendingSwapResolution(hubPending, 'alice-maker-left', 16_384n * WETH_LOT);
    console.log(`[DISPUTE_DEBUG:pending-evidence] ${safeStringify({
      alice: accountEvidenceSummary(findReplica(env, alice.id)[1].state.accounts.get(hub.id)),
      hub: accountEvidenceSummary(findReplica(env, hub.id)[1].state.accounts.get(alice.id)),
    })}`);
    const baseAccount = base!;

    const before = new Map<number, { leftReserve: bigint; rightReserve: bigint; collateral: bigint; ondelta: bigint; offdelta: bigint }>();
    for (const tokenId of baseAccount.state.deltas.keys()) {
      before.set(tokenId, {
        leftReserve: await jadapter.getReserves(alice.id, tokenId),
        rightReserve: await jadapter.getReserves(hub.id, tokenId),
        collateral: await jadapter.getCollateral(alice.id, hub.id, tokenId),
        ondelta: currentDelta(baseAccount, tokenId).ondelta,
        offdelta: currentDelta(baseAccount, tokenId).offdelta,
      });
    }

    dropPartitionedOutputs(env, alice.id, hub.id);
    await process(env, [{ entityId: hub.id, signerId: hub.signer, entityTxs: [{
      type: 'prepareDispute', data: { counterpartyEntityId: alice.id, description: 'mixed-transformer-prepare' },
    }] }]);
    const prepared = findReplica(env, hub.id)[1].state.accounts.get(alice.id);
    assert(prepared?.status === 'disputed', 'Ready dispute preparation did not auto-draft disputeStart', env);
    assert(prepared.pendingFrame === undefined, 'Prepare retained an optimistic pending frame', env);
    assert(prepared.currentHeight === baseHeight, 'Prepare changed committed Account height', env);
    assert(prepared.counterpartyDisputeProofBodyHash === baseProofHash, 'Prepare changed signed ProofBody', env);
    console.log(`[DISPUTE_DEBUG:book-rows-after-prepare] ${safeStringify(
      orderbookRowsByEntity(env, new Set(['alice-maker-left', 'hub-maker-right'])),
    )}`);
    assert(
      countOrderbookRows(env, new Set(['alice-maker-left', 'hub-maker-right'])) === 0,
      'Prepare left a disputed swap in an orderbook',
      env,
    );
    assert(
      (prepared.disputePrepare?.pendingOrderbookRemovalIds?.length ?? 0) === 0,
      'Prepare still awaits remote orderbook removal',
      env,
    );
    const start = findReplica(env, hub.id)[1].state.jBatchState?.batch.disputeStarts[0];
    if (!start) throw new Error('DISPUTE_TRANSFORMER_START_NOT_DRAFTED');
    assert(start.proofbodyHash === baseProofHash, 'Dispute start did not use the last mutually signed ProofBody', env);
    const starter = decodeArguments(start.starterInitialArguments, 'starter.initial');
    console.log(`[DISPUTE_DEBUG:start] ${safeStringify({
      nonce: start.nonce,
      proofbodyHash: start.proofbodyHash,
      starterInitialArguments: start.starterInitialArguments,
      starterCounterArguments: start.starterCounterArguments,
      decoded: starter,
    })}`);
    assert(starter.swapFills.some(fill => fill.give > 0n && fill.want > 0n), 'Starter swap fill argument missing', env);

    const frozenBeforeLateAck = findReplica(env, hub.id)[1].state.accounts.get(alice.id);
    const frozenHeight = frozenBeforeLateAck?.currentHeight;
    const frozenProofHash = frozenBeforeLateAck?.counterpartyDisputeProofBodyHash;
    await process(env, [{
      entityId: hub.id,
      signerId: hub.signer,
      entityTxs: [{ type: 'accountInput', data: lateAck! }],
    }]);
    const frozenAfterLateAck = findReplica(env, hub.id)[1].state.accounts.get(alice.id);
    assert(frozenAfterLateAck?.status === 'disputed', 'Late ACK reopened the disputed Account', env);
    assert(frozenAfterLateAck?.currentHeight === frozenHeight, 'Late ACK changed frozen Account height', env);
    assert(
      frozenAfterLateAck?.counterpartyDisputeProofBodyHash === frozenProofHash,
      'Late ACK changed the selected dispute ProofBody',
      env,
    );
    assert(
      findReplica(env, hub.id)[1].state.jBatchState?.batch.disputeStarts.length === 1,
      'Late ACK drafted a second dispute start',
      env,
    );

    console.log(`[DISPUTE_DEBUG:before-start-broadcast] ${safeStringify({
      alice: accountEvidenceSummary(findReplica(env, alice.id)[1].state.accounts.get(hub.id)),
      hub: accountEvidenceSummary(findReplica(env, hub.id)[1].state.accounts.get(alice.id)),
    })}`);

    // Anvil automining derives a block timestamp from elapsed host time even
    // when genesis is fixed. Pin the economically relevant dispute-start block
    // so repeated runs exercise identical transformer windows and J-event bytes.
    await pinScenarioJurisdictionUnix(env, jadapter, DETERMINISTIC_DISPUTE_START_UNIX);

    // Snapshot Alice's pre-dispute Account before hub broadcasts DisputeStarted:
    // under Wave 4B-3a, Alice's scheduler closes immediately upon observing DisputeStarted
    // when she holds a newer pull-free peer proof.
    const aliceBeforeDisputeSnapshot = findReplica(env, alice.id)[1].state.accounts.get(hub.id);
    if (!aliceBeforeDisputeSnapshot) throw new Error('DISPUTE_TRANSFORMER_FROZEN_ACCOUNT_MISSING');
    const preDisputeArgumentPlan = buildCurrentDisputeArgumentPlan(aliceBeforeDisputeSnapshot);
    const preDisputeLockCount = aliceBeforeDisputeSnapshot.state.locks.size;

    await process(env, [{ entityId: hub.id, signerId: hub.signer, entityTxs: [{ type: 'j_broadcast', data: {} }] }]);
    await syncChain(env, 5);
    console.log(`[DISPUTE_DEBUG:before-start-event] ${safeStringify({
      alice: accountEvidenceSummary(findReplica(env, alice.id)[1].state.accounts.get(hub.id)),
      hub: accountEvidenceSummary(findReplica(env, hub.id)[1].state.accounts.get(alice.id)),
    })}`);
    await processJEvents(env);
    console.log(`[DISPUTE_DEBUG:after-start-event] ${safeStringify({
      alice: accountEvidenceSummary(findReplica(env, alice.id)[1].state.accounts.get(hub.id)),
      hub: accountEvidenceSummary(findReplica(env, hub.id)[1].state.accounts.get(alice.id)),
    })}`);
    await converge(env, 12);
    const aliceActive = findReplica(env, alice.id)[1].state.accounts.get(hub.id)?.activeDispute;
    let disputeStartUnix: number;
    let timeoutUnix: number;
    let finalization: JBatch['disputeFinalizations'][number] | undefined;
    let finalizedBlockTimestamp: number | undefined;
    let expectedCanonicalClauses: number;

    if (!aliceActive) {
      // Autonomous Wave 4B-3a path: verify Alice already finalized on-chain immediately.
      const aliceIdLower = alice.id.toLowerCase();
      const hubIdLower = hub.id.toLowerCase();
      const matchesPair = (sender: string, counter: string): boolean => {
        const s = sender.toLowerCase();
        const c = counter.toLowerCase();
        return (s === aliceIdLower && c === hubIdLower) || (s === hubIdLower && c === aliceIdLower);
      };
      const startedLogs = await jadapter.depository.queryFilter(jadapter.depository.filters.DisputeStarted());
      const finalizedLogs = await jadapter.depository.queryFilter(jadapter.depository.filters.DisputeFinalized());
      const startedLog = startedLogs.findLast(log => matchesPair(String(log.args.sender), String(log.args.counterentity)));
      const finalizedLog = finalizedLogs.findLast(log => matchesPair(String(log.args.sender), String(log.args.counterentity)));
      if (!startedLog || !finalizedLog) throw new Error('DISPUTE_TRANSFORMER_ACTIVE_DISPUTE_MISSING');
      disputeStartUnix = Number(startedLog.args.disputeStartTimestamp);
      timeoutUnix = Number(startedLog.args.disputeTimeout);
      assert(disputeStartUnix > 0 && timeoutUnix > disputeStartUnix, 'Active dispute missing absolute unix clock', env);
      const finalizedTx = await jadapter.provider.getTransaction(finalizedLog.transactionHash);
      if (!finalizedTx) throw new Error('DISPUTE_TRANSFORMER_FINALIZED_TX_MISSING');
      const [batchEntityId, encodedBatch] = jadapter.depository.interface.decodeFunctionData('processBatch', finalizedTx.data);
      assert(String(batchEntityId).toLowerCase() === aliceIdLower, 'Finalization batch must be sent by Alice', env);
      const decodedBatch = decodeJBatch(String(encodedBatch));
      const startedNonce = BigInt(startedLog.args.nonce);
      const startedProofHash = String(startedLog.args.proofbodyHash).toLowerCase();
      finalization = decodedBatch.disputeFinalizations.find(entry =>
        entry.counterentity.toLowerCase() === hubIdLower
        && BigInt(entry.initialNonce) === startedNonce
        && entry.initialProofbodyHash.toLowerCase() === startedProofHash,
      );
      if (!finalization) throw new Error('DISPUTE_TRANSFORMER_FINALIZATION_NOT_DRAFTED');
      const finalizedBlock = await jadapter.provider.getBlock(finalizedLog.blockNumber);
      if (!finalizedBlock) throw new Error('DISPUTE_TRANSFORMER_FINALIZED_BLOCK_MISSING');
      finalizedBlockTimestamp = finalizedBlock.timestamp;
      expectedCanonicalClauses = Number(preDisputeLockCount > 0) + Number(
        preDisputeArgumentPlan.leftSwapOfferIds.length > 0
        || preDisputeArgumentPlan.rightSwapOfferIds.length > 0,
      );
      assert(finalization.finalNonce > finalization.initialNonce, 'Newer signed proof must supersede the stale exit', env);
      assert(finalization.starterArguments === '0x', 'Uncommitted starter arguments must not migrate to the newer proof', env);
      const finalizer = decodeArguments(finalization.otherArguments, 'finalizer.other');
      assert(finalizer.swapFills.some(fill => fill.give > 0n && fill.want > 0n), 'Finalizer swap fill argument missing', env);
    } else {
      disputeStartUnix = Number(aliceActive.disputeStartTimestamp || 0);
      timeoutUnix = Number(aliceActive.disputeTimeout || 0);
      assert(disputeStartUnix > 0 && timeoutUnix > disputeStartUnix, 'Active dispute missing absolute unix clock', env);
      // A newer pull-free peer proof permits immediate closure. Exercise that
      // production path before both parties become eligible to race the timeout;
      // dispute-lifecycle separately verifies rejection before T and auto-exit at T.
      const aliceBeforeFinalizeState = findReplica(env, alice.id)[1].state;
      const aliceBeforeFinalize = aliceBeforeFinalizeState.accounts.get(hub.id);
      if (!aliceBeforeFinalize) throw new Error('DISPUTE_TRANSFORMER_FROZEN_ACCOUNT_MISSING');
      const frozenArgumentPlan = buildCurrentDisputeArgumentPlan(aliceBeforeFinalize);
      console.log(`[DISPUTE_DEBUG:finalizer-account] ${safeStringify({
        ...accountEvidenceSummary(aliceBeforeFinalize),
        readyAfter: aliceBeforeFinalize?.disputePrepare?.readyAfter,
        pendingOrderbookRemovalIds: aliceBeforeFinalize?.disputePrepare?.pendingOrderbookRemovalIds,
        jBatch: {
          draftFinalizations: aliceBeforeFinalizeState.jBatchState?.batch.disputeFinalizations?.length ?? 0,
          sentFinalizations:
            aliceBeforeFinalizeState.jBatchState?.sentBatch?.batch.disputeFinalizations?.length ?? 0,
          hasSentBatch: Boolean(aliceBeforeFinalizeState.jBatchState?.sentBatch),
          sentEntityNonce: aliceBeforeFinalizeState.jBatchState?.sentBatch?.entityNonce,
        },
        activeDispute: aliceBeforeFinalize?.activeDispute,
      })}`);

      await process(env, [{ entityId: alice.id, signerId: alice.signer, entityTxs: [{
        type: 'disputeFinalize', data: { counterpartyEntityId: hub.id, description: 'mixed-transformer-finalize' },
      }] }]);
      const aliceAfterFinalizeAttempt = findReplica(env, alice.id)[1].state;
      finalization = aliceAfterFinalizeAttempt.jBatchState?.batch.disputeFinalizations[0]
        ?? aliceAfterFinalizeAttempt.jBatchState?.sentBatch?.batch.disputeFinalizations[0];
      if (!finalization) {
        throw new Error(
          `DISPUTE_TRANSFORMER_FINALIZATION_NOT_DRAFTED:` +
          `runtimeTs=${env.state.timestamp}:entityTs=${aliceAfterFinalizeAttempt.timestamp}:` +
          `timeout=${timeoutUnix}:finalizeQueued=${String(
            aliceAfterFinalizeAttempt.accounts.get(hub.id)?.activeDispute?.finalizeQueued,
          )}:jBatch=${safeStringify({
            draft: aliceAfterFinalizeAttempt.jBatchState?.batch.disputeFinalizations?.length ?? 0,
            sent: aliceAfterFinalizeAttempt.jBatchState?.sentBatch?.batch.disputeFinalizations?.length ?? 0,
            hasSentBatch: Boolean(aliceAfterFinalizeAttempt.jBatchState?.sentBatch),
          })}`,
        );
      }
      assert(finalization.finalNonce > finalization.initialNonce, 'Newer signed proof must supersede the stale exit', env);
      assert(finalization.starterArguments === '0x', 'Uncommitted starter arguments must not migrate to the newer proof', env);
      const finalizer = decodeArguments(finalization.otherArguments, 'finalizer.other');
      console.log(`[DISPUTE_DEBUG:finalize] ${safeStringify({
        initialNonce: finalization.initialNonce,
        finalNonce: finalization.finalNonce,
        initialProofbodyHash: finalization.initialProofbodyHash,
        starterArguments: finalization.starterArguments,
        otherArguments: finalization.otherArguments,
        decoded: finalizer,
      })}`);
      assert(finalizer.swapFills.some(fill => fill.give > 0n && fill.want > 0n), 'Finalizer swap fill argument missing', env);

      // The scheduler may already have broadcast the explicitly requested close.
      const aliceBatch = findReplica(env, alice.id)[1].state.jBatchState;
      const finalizeAlreadySent = (aliceBatch?.sentBatch?.batch.disputeFinalizations?.length ?? 0) > 0;
      if (!finalizeAlreadySent) {
        await process(env, [{ entityId: alice.id, signerId: alice.signer, entityTxs: [{ type: 'j_broadcast', data: {} }] }]);
      }
      await syncChain(env, 8);
      await processJEvents(env);
      await converge(env, 12);
      expectedCanonicalClauses = Number(
        aliceBeforeFinalize.state.locks.size > 0,
      ) + Number(
        frozenArgumentPlan.leftSwapOfferIds.length > 0
        || frozenArgumentPlan.rightSwapOfferIds.length > 0,
      );
      const finalizedBlock = await jadapter.provider.getBlock('latest');
      if (!finalizedBlock) throw new Error('DISPUTE_TRANSFORMER_FINALIZED_BLOCK_MISSING');
      finalizedBlockTimestamp = finalizedBlock.timestamp;
    }

    const clampedDeltas = await jadapter.depository.queryFilter(
      jadapter.depository.filters.TransformerDeltaClamped(),
    );
    console.log(`[DISPUTE_DEBUG:transformers] ${safeStringify({
      clamped: clampedDeltas.map((entry) => ({ blockNumber: entry.blockNumber, args: Array.from(entry.args) })),
    })}`);
    assert(clampedDeltas.length === 0, `Transformer clamped ${clampedDeltas.length} delta(s)`, env);

    // Derive the Account input from the exact signed executable program, not
    // from optimistic pending frames. Pending frames describe candidate RJEA
    // state; dispute finality executes finalProofbody + positional swap fills,
    // including HTLC payments that never became a bilateral frame.
    const finalProofbody = finalization.finalProofbody;
    if (finalProofbody.transformers.length !== expectedCanonicalClauses) {
      throw new Error(
        `DISPUTE_TRANSFORMER_CANONICAL_CLAUSE_COUNT:`
        + `actual=${finalProofbody.transformers.length}:expected=${expectedCanonicalClauses}`,
      );
    }
    assert(finalizedBlockTimestamp < timeoutUnix, 'Newer proof must close before the timeout', env);
    const startedByLeft = finalization.startedByLeft;
    // Account.prepareSettlementDeltas feeds absolute ondelta + signed offdelta
    // into the first transformer; feeding offdelta alone changes its execution.
    let transformed = finalProofbody.tokenIds.map((tokenId, index) => {
      const baseInput = before.get(Number(tokenId));
      const offdelta = finalProofbody.offdeltas[index];
      if (!baseInput || offdelta === undefined) {
        throw new Error(`DISPUTE_TRANSFORMER_BASE_DELTA_MISSING:${tokenId}`);
      }
      return encodeInt768(baseInput.ondelta + decodeInt512(offdelta));
    });
    for (const [clauseIndex, transformer] of finalProofbody.transformers.entries()) {
      transformed = await jadapter.clauseEvaluator.applyBatch.staticCall(
        transformed,
        finalProofbody.tokenIds,
        transformer.encodedBatch,
        transformerClauseArguments(
          startedByLeft ? finalization.starterArguments : finalization.otherArguments,
          'expected.left',
          clauseIndex,
        ),
        transformerClauseArguments(
          startedByLeft ? finalization.otherArguments : finalization.starterArguments,
          'expected.right',
          clauseIndex,
        ),
        alice.id,
        hub.id,
        disputeStartUnix,
        timeoutUnix,
        finalProofbody.leftResponseSeconds,
        finalProofbody.rightResponseSeconds,
      );
    }
    const transformedByToken = new Map(
      finalProofbody.tokenIds.map((tokenId, index) => {
        const value = transformed[index];
        if (value === undefined) throw new Error(`DISPUTE_TRANSFORMER_FINAL_DELTA_MISSING:${tokenId}`);
        return [Number(tokenId), decodeInt768(value)] as const;
      }),
    );

    for (const tokenId of before.keys()) {
      const baseInput = before.get(tokenId);
      if (!baseInput) throw new Error(`DISPUTE_TRANSFORMER_BASE_DELTA_MISSING:${tokenId}`);
      const transformedAbsolute = transformedByToken.get(tokenId);
      if (transformedAbsolute === undefined) {
        throw new Error(`DISPUTE_TRANSFORMER_FINAL_DELTA_MISSING:${tokenId}`);
      }
      // The finalization mirror adds ondelta once; remove the already-included
      // baseline from the absolute transformer result before giving it offdelta.
      const input = { ...baseInput, offdelta: transformedAbsolute - baseInput.ondelta };
      const expected = deriveDisputeTokenFinalization({ tokenId, ...input });
      const actual = {
        leftReserve: await jadapter.getReserves(alice.id, tokenId),
        rightReserve: await jadapter.getReserves(hub.id, tokenId),
        leftDebt: await readDebtOutstanding(jadapter, alice.id, tokenId),
        rightDebt: await readDebtOutstanding(jadapter, hub.id, tokenId),
      };
      const expectedValues = {
        leftReserve: expected.after.reserves.left,
        rightReserve: expected.after.reserves.right,
        leftDebt: expected.after.debtOutstanding.left,
        rightDebt: expected.after.debtOutstanding.right,
      };
      console.log(`[DISPUTE_DEBUG:economics] ${safeStringify({ tokenId, input, expected: expectedValues, actual })}`);
      assert(actual.leftReserve === expectedValues.leftReserve, `Left reserve mismatch token=${tokenId} actual=${actual.leftReserve} expected=${expectedValues.leftReserve}`, env);
      assert(actual.rightReserve === expectedValues.rightReserve, `Right reserve mismatch token=${tokenId} actual=${actual.rightReserve} expected=${expectedValues.rightReserve}`, env);
      assert(actual.leftDebt === expectedValues.leftDebt, `Left debt mismatch token=${tokenId} actual=${actual.leftDebt} expected=${expectedValues.leftDebt}`, env);
      assert(actual.rightDebt === expectedValues.rightDebt, `Right debt mismatch token=${tokenId} actual=${actual.rightDebt} expected=${expectedValues.rightDebt}`, env);
      assert(expected.conservation.conserved, `Custody conservation failed for token ${tokenId}`, env);
    }

    console.log('✅ dispute-transformer passed: bilateral arguments + exact reserves/debts');
    return env;
  } finally {
    restoreStrict();
  }
}
