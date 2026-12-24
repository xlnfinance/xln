import { asTokenId, type TokenId } from '../../protocol/units';
/**
 * Cross-j P2P node — one Runtime per process.
 *
 *   --role hubs  : HubSrc + HubTgt, deploys both stacks, hosts the relay
 *   --role users : two user pairs, attaches to published stacks, submits the swap
 *
 * Topology: users share Runtime A, hubs share Runtime B, A ≠ B.
 *
 * Setup phases (never rush orders ahead of credit; fail-fast after each):
 *   1. ACCOUNTS_OPEN  — bilateral open frames committed + idle
 *   2. CREDIT_READY   — hub→MM credit committed, limits verified, idle
 *   3. ORDERS         — MM prepareCrossJurisdictionSwap only after (2)
 *   4. ORDERBOOK      — resting route + cross-j book + pulls
 *   5. CANCELLED      — unfilled order released on both stacks
 *   6. PARTIAL_MATCH  — taker auto-closes while the maker's remainder stays held
 *   7. SETTLED        — maker clears the remainder and both balances are verified
 */

import { wholeUsdToTokenAmount } from '../../jurisdiction/machine/config/usd-reference-rate';
import fs from 'node:fs';
import { defaultAccountDisputeConfig } from '../../account/config/dispute-config';
import path from 'node:path';

import {
  createLazyEntity,
  enqueueRuntimeInput,
  generateLazyEntityId,
  main,
  processRuntime,
  startP2P,
  startRuntimeLoop,
} from '../../runtime.ts';
import { createHubDirectRuntimeRoute } from '../../node/orchestrator/hub/hub-runtime-transport';
import { startStandaloneRelayServer } from '../../node/network/relay/standalone-server';
import {
  deriveSignerAddressSync,
  deriveSignerKeySync,
  registerSignerKey,
} from '../../account/crypto';
import type { JAdapter } from '../../jurisdiction/adapter/types';
import type { JurisdictionConfig , EntityReplica } from '../../entity/types';
import type { RuntimeReplica } from '../../runtime/types';
import { readCliOption } from '../../config/cli';
import { buildCrossJurisdictionSwapSubmission } from '../../runtime/j-submit/api';
import { createTestEntityImportRuntimeTx } from '../../qa/entity-creation-fixture';
const syncScenarioClockToWall = (env: RuntimeReplica): void => {
  env.state.timestamp = Math.max(Number(env.state.timestamp || 0), Date.now());
};
import {
  bindScenarioJReplica,
  createJReplica,
  createJurisdictionConfig,
  ensureJAdapter,
} from '../harness/boot';
import { assertScenarioRpcOutsideDev } from '../harness/scenario-isolation';
import { ensureLiveJAdapterForReplica } from '../../runtime/recovery/j-adapter-restore';
import { deriveDelta, isLeftEntity } from '../../account/utils';
import { DEFAULT_SPREAD_DISTRIBUTION } from '../../books/swap';
import { hasCrossJurisdictionBookOrder } from '../../books/swap/cross-j';
import { findLiveSourcePull } from '../../extensions/cross-j/pull-binding';
import type { AccountReplica } from '../../types/account';
import {
  assertAccountsOpenPhase,
  assertCreditReadyPhase,
  assertCrossJAccountHistory,
  assertCrossJOpenHolds,
  assertCrossJOrderbooksReady,
  assertCrossJPartialMatch,
  crossJOutcomeReady,
  defaultCrossJCreditPairs,
} from './phase-assert';

const args = globalThis.process.argv.slice(2);
const role = readCliOption(args, '--role', 'users');
const seed = readCliOption(args, '--seed', role);
const relayUrl = readCliOption(args, '--relay-url', 'ws://127.0.0.1:8787');
const seedRuntimeId = readCliOption(args, '--seed-runtime-id');
const relayPort = Number(readCliOption(args, '--relay-port', '0'));
const relayHost = readCliOption(args, '--relay-host', '127.0.0.1');
const directPort = Number(readCliOption(args, '--direct-port', '0'));
const sourceRpc = readCliOption(args, '--source-rpc', '');
const targetRpc = readCliOption(args, '--target-rpc', '');
const stacksJson = readCliOption(args, '--stacks', '');
const orderId = readCliOption(args, '--order-id', 'cross-j-scenario-1');
const makerId = orderId + '-maker';
const takerId = orderId + '-taker';
const barrierDir = readCliOption(args, '--barrier-dir', '');

const USDC = asTokenId(1);
const WETH = asTokenId(2);
const usd = (tokenId: TokenId, n: number) => wholeUsdToTokenAmount(tokenId, BigInt(n));

type StackPub = {
  name: string;
  chainId: number;
  rpcUrl: string;
  depository: string;
  entityRegistry: string;
  account: string;
  clauseEvaluator: string;
  entityRegistryDeploymentBlock: number;
};

type Party = { id: string; signer: string; name: string };

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

/**
 * Account outputs travel only over authenticated direct Runtime sessions; the
 * relay carries gossip. A scenario hub therefore hosts the production hub
 * inbound route (users dial it; it answers over their session) and advertises
 * the endpoint in its profile.
 */
const startDirectIngress = async (env: RuntimeReplica): Promise<string> => {
  if (!Number.isSafeInteger(directPort) || directPort <= 0) {
    throw new Error(`CROSS_J_DIRECT_PORT_INVALID:${String(directPort)}`);
  }
  const route = createHubDirectRuntimeRoute(env, seed, () => true, { lastSeen: null, lastError: null });
  type Socket = Parameters<typeof route.websocket.open>[0];
  Bun.serve<{ type?: string }>({
    hostname: '127.0.0.1',
    port: directPort,
    fetch(request, serverRef) {
      const upgrade = route.maybeUpgrade(request, serverRef);
      if (upgrade.handled) return upgrade.response;
      return new Response('not found', { status: 404 });
    },
    websocket: {
      maxPayloadLength: route.websocket.maxPayloadLength,
      open(ws) { route.websocket.open(ws as Socket); },
      message(ws, raw) { return route.websocket.message(ws as Socket, raw); },
      pong(ws) { route.websocket.pong(ws as Socket); },
      drain(ws) { route.websocket.drain(ws as Socket); },
      close(ws, code, reason) { route.websocket.close(ws as Socket, code, reason); },
    },
  });
  return `ws://127.0.0.1:${directPort}/ws`;
};

const registerSigner = (env: RuntimeReplica, label: string): string => {
  const seedBytes = new TextEncoder().encode(seed);
  const privateKey = deriveSignerKeySync(seedBytes, label);
  const signerId = deriveSignerAddressSync(seedBytes, label).toLowerCase();
  registerSignerKey(env, signerId, privateKey);
  return signerId;
};

const createEntity = async (
  env: RuntimeReplica,
  label: string,
  name: string,
  jurisdiction: JurisdictionConfig,
  position: { x: number; y: number; z: number },
): Promise<Party> => {
  const signer = registerSigner(env, label);
  const { config } = createLazyEntity(name, [signer], 1n, jurisdiction, env);
  const id = generateLazyEntityId([signer], 1n, env).toLowerCase();
  enqueueRuntimeInput(env, {
    runtimeTxs: [createTestEntityImportRuntimeTx(env, {
      entityId: id,
      signerId: signer,
      data: { config, isProposer: true, profileName: name, position },
    })],
    entityInputs: [],
  });
  await processRuntime(env);
  console.log(`CROSS_J_ENTITY role=${role} name=${name} id=${id.slice(-6)} j=${jurisdiction.name}`);
  return { id, signer, name };
};

const findReplica = (env: RuntimeReplica, entityId: string): EntityReplica => {
  const want = entityId.toLowerCase();
  for (const [key, replica] of env.state.eReplicas) {
    if (key.startsWith(`${want}:`)) return replica;
  }
  throw new Error(`CROSS_J_NODE_REPLICA_MISSING:${entityId}`);
};

const getAccount = (
  replica: EntityReplica,
  counterpartyId: string,
): AccountReplica | undefined =>
  [...replica.state.accounts.entries()]
    .find(([id]) => id.toLowerCase() === counterpartyId.toLowerCase())?.[1];

const localIsLeft = (account: AccountReplica): boolean =>
  isLeftEntity(account.proofHeader.fromEntity, account.proofHeader.toEntity);

const creditView = (account: AccountReplica, tokenId: number) => {
  const delta = account.state.deltas?.get(tokenId);
  return delta ? deriveDelta(delta, localIsLeft(account)) : null;
};

const accountFrameSettled = (account: AccountReplica, minHeight: number): boolean =>
  !account.pendingFrame && account.currentHeight >= minHeight && account.mempool.length === 0;

/**
 * Canonical hub enablement (orchestrator enableRouting path):
 * setHubConfig → profile.isHub (atomic ACK admission) + initOrderbookExt (book rows).
 */
const enableHub = async (env: RuntimeReplica, hub: Party): Promise<void> => {
  enqueueRuntimeInput(env, {
    runtimeTxs: [],
    entityInputs: [{
      entityId: hub.id,
      signerId: hub.signer,
      entityTxs: [
        {
          type: 'setHubConfig',
          data: {
            termNoticePeriodSeconds: 2,
            matchingStrategy: 'amount',
            policyVersion: 1,
            routingFeePPM: 1,
            baseFee: 0n,
            swapTakerFeeBps: 1,
            rebalanceLiquidityFeeBps: 0n,
            rebalanceTimeoutMs: 60_000,
          },
        },
        {
          type: 'initOrderbookExt',
          data: {
            name: hub.name,
            spreadDistribution: DEFAULT_SPREAD_DISTRIBUTION,
            referenceTokenId: USDC,
            usdQuoteAuthorityEntityId: hub.id,
            minTradeSize: usd(USDC, 10),
          },
        },
      ],
    }],
  });
  await processRuntime(env);
  const state = findReplica(env, hub.id).state;
  if (state.profile.isHub !== true) throw new Error(`CROSS_J_HUB_NOT_ENABLED:${hub.name}`);
  if (!state.orderbookExt) throw new Error(`CROSS_J_HUB_ORDERBOOK_MISSING:${hub.name}`);
};

const waitUntil = async (
  label: string,
  pred: () => boolean | Promise<boolean>,
  env: RuntimeReplica,
  timeoutMs = 90_000,
): Promise<void> => {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    // Both child Runtimes are separate processes with real sockets; they
    // share the wall clock the way production Runtimes do. Private tick
    // counts diverged (one node loops more than the other) and moved a signed
    // cross-j route into the sibling's future.
    syncScenarioClockToWall(env);
    await processRuntime(env);
    if (await pred()) return;
    await sleep(100);
  }
  throw new Error(`CROSS_J_NODE_TIMEOUT:${label}`);
};

const phase = (name: string, detail = ''): void => {
  console.log(`CROSS_J_PHASE_${name}${detail ? ` ${detail}` : ''}`);
};

/** Parent writes barrier files only after BOTH runtimes pass the prior phase. */
const waitForBarrier = async (
  name: string,
  env: RuntimeReplica,
  timeoutMs = 180_000,
): Promise<void> => {
  if (!barrierDir) throw new Error('CROSS_J_BARRIER_DIR_MISSING');
  const marker = path.join(barrierDir, name);
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    await processRuntime(env);
    if (fs.existsSync(marker)) {
      console.log(`CROSS_J_BARRIER_HIT ${name}`);
      return;
    }
    await sleep(50);
  }
  throw new Error(`CROSS_J_BARRIER_TIMEOUT:${name}`);
};

const jurisdictionFromStack = (stack: StackPub): JurisdictionConfig =>
  createJurisdictionConfig(
    stack.name,
    stack.depository,
    stack.entityRegistry,
    stack.rpcUrl,
    stack.chainId,
  );

const bindDeployedStack = async (
  env: RuntimeReplica,
  stack: StackPub,
  adapter: JAdapter,
  position: { x: number; y: number; z: number },
): Promise<void> => {
  const replica = createJReplica(env, stack.name, stack.depository, position);
  replica.chainId = stack.chainId;
  replica.entityRegistryDeploymentBlock = stack.entityRegistryDeploymentBlock;
  replica.contracts = {
    depository: stack.depository,
    entityRegistry: stack.entityRegistry,
    account: stack.account,
    clauseEvaluator: stack.clauseEvaluator,
  };
  env.state.jReplicas.set(stack.name, replica);
  await bindScenarioJReplica(env, replica, adapter);
  adapter.startWatching(env);
};

const attachExistingStack = async (
  env: RuntimeReplica,
  stack: StackPub,
): Promise<JAdapter> => {
  // importJ owns adapter creation + live attachment. Do not createJAdapter again
  // or the second import conflicts on the existing replica.
  enqueueRuntimeInput(env, {
    runtimeTxs: [{
      type: 'importJ',
      data: {
        name: stack.name,
        chainId: stack.chainId,
        ticker: 'XLN',
        rpcs: [stack.rpcUrl],
        blockTimeMs: 1_000,
        entityRegistryDeploymentBlock: stack.entityRegistryDeploymentBlock,
        contracts: {
          depository: stack.depository,
          entityRegistry: stack.entityRegistry,
          account: stack.account,
          clauseEvaluator: stack.clauseEvaluator,
        },
      },
    }],
    entityInputs: [],
  });
  // importJ → pending → completeImportJ (next frame) → live adapter reconcile.
  await processRuntime(env);
  await processRuntime(env);
  await processRuntime(env);
  const adapter = await ensureLiveJAdapterForReplica(env, stack.name, {
    context: `cross-j-user:${stack.name}`,
  });
  if (!adapter) throw new Error(`CROSS_J_USER_STACK_ADAPTER_MISSING:${stack.name}`);
  return adapter;
};

const fund = async (adapter: JAdapter, entityId: string, tokenId: number, amount: bigint): Promise<void> => {
  await adapter.debugFundReserves(entityId, tokenId, amount);
};

const stackPub = (name: string, adapter: JAdapter, rpcUrl: string): StackPub => ({
  name,
  chainId: Number(adapter.chainId),
  rpcUrl,
  depository: adapter.addresses.depository,
  entityRegistry: adapter.addresses.entityRegistry,
  account: String(adapter.addresses.account),
  clauseEvaluator: String(adapter.addresses.clauseEvaluator),
  entityRegistryDeploymentBlock: Number(adapter.entityRegistryDeploymentBlock ?? 1),
});

const deployHubStacks = async (env: RuntimeReplica): Promise<{
  source: StackPub;
  target: StackPub;
  sourceAdapter: JAdapter;
  targetAdapter: JAdapter;
}> => {
  if (!sourceRpc || !targetRpc) throw new Error('CROSS_J_RPC_BATCH_REQUIRED');
  assertScenarioRpcOutsideDev(sourceRpc);
  assertScenarioRpcOutsideDev(targetRpc);
  // ensureJAdapter auto-starts anvil when the RPC is unreachable — raw
  // createJAdapter does not.
  const sourceAdapter = await ensureJAdapter(env, 'rpc', {
    deployStack: true,
    rpcUrl: sourceRpc,
    chainId: 31337,
  });
  const targetAdapter = await ensureJAdapter(env, 'rpc', {
    deployStack: true,
    rpcUrl: targetRpc,
    chainId: 31338,
  });
  return {
    source: stackPub('CrossJ Source', sourceAdapter, sourceRpc),
    target: stackPub('CrossJ Target', targetAdapter, targetRpc),
    sourceAdapter,
    targetAdapter,
  };
};

const runHubs = async (): Promise<void> => {
  console.log(`CROSS_J_NODE_CONFIG role=hubs relayUrl=${relayUrl} relayPort=${relayPort}`);
  const env = await main(seed);
  env.scenarioMode = true;
  // Account consensus debug for dual-Runtime credit/opening — flip quiet off
  // when XLN_CROSS_J_ACCOUNT_DEBUG=1 so rejections/ACKs are visible.
  env.quietRuntimeLogs = process.env['XLN_CROSS_J_ACCOUNT_DEBUG'] !== '1';
  startRuntimeLoop(env);

  const { source, target, sourceAdapter, targetAdapter } = await deployHubStacks(env);
  console.log(`CROSS_J_STACKS_READY ${JSON.stringify({ source, target })}`);

  await bindDeployedStack(env, source, sourceAdapter, { x: 0, y: 600, z: 0 });
  await bindDeployedStack(env, target, targetAdapter, { x: 400, y: 600, z: 0 });

  if (!(relayPort > 0)) throw new Error('CROSS_J_RELAY_PORT_MISSING');
  startStandaloneRelayServer({
    host: relayHost,
    port: relayPort,
    serverId: 'hubs',
  });
  console.log(`P2P_RELAY_READY host=${relayHost} port=${relayPort}`);

  const sourceJ = jurisdictionFromStack(source);
  const targetJ = jurisdictionFromStack(target);
  const hubSrc = await createEntity(env, 'hub-src', 'HubSrc', sourceJ, { x: -10, y: 0, z: 0 });
  const hubTgt = await createEntity(env, 'hub-tgt', 'HubTgt', targetJ, { x: 10, y: 0, z: 0 });
  await enableHub(env, hubSrc);
  await enableHub(env, hubTgt);
  await fund(sourceAdapter, hubSrc.id, USDC, usd(USDC, 2_000_000));
  await fund(targetAdapter, hubTgt.id, WETH, usd(WETH, 2_000_000));
  await processRuntime(env);

  const directWsUrl = await startDirectIngress(env);
  const p2p = startP2P(env, {
    relayUrls: [relayUrl],
    wsUrl: directWsUrl,
    seedRuntimeIds: [],
    advertiseEntityIds: [hubSrc.id, hubTgt.id],
  });
  if (!p2p) throw new Error('CROSS_J_P2P_START_FAILED:hubs');
  console.log(`P2P_NODE_READY role=hubs runtimeId=${env.runtimeId}`);
  console.log(`CROSS_J_HUBS_READY ${JSON.stringify({ runtimeId: env.runtimeId, hubSrc, hubTgt })}`);

  // ── PHASE 1: accounts open + idle ──────────────────────────────────
  await waitUntil('hub-accounts', () => {
    const src = findReplica(env, hubSrc.id);
    const tgt = findReplica(env, hubTgt.id);
    return src.state.accounts.size >= 2 && tgt.state.accounts.size >= 2;
  }, env);
  await waitUntil('hub-accounts-stable', () => {
    for (const hub of [hubSrc, hubTgt]) {
      for (const account of findReplica(env, hub.id).state.accounts.values()) {
        if (!accountFrameSettled(account, 1)) return false;
      }
    }
    return true;
  }, env);
  const hubPairs = (): ReturnType<typeof defaultCrossJCreditPairs> => {
    const src = [...findReplica(env, hubSrc.id).state.accounts.keys()];
    const tgt = [...findReplica(env, hubTgt.id).state.accounts.keys()];
    if (src.length !== 2 || tgt.length !== 2) throw new Error('CROSS_J_HUB_ACCOUNT_COUNT_UNEXPECTED');
    // Credit checks apply to each account independently, regardless of opening order.
    return src.flatMap((user, i) => defaultCrossJCreditPairs(hubSrc.id, user, hubTgt.id, tgt[i]!, USDC, WETH));
  };
  assertAccountsOpenPhase(env, hubPairs(), 'hubs');
  phase('ACCOUNTS_OPEN', 'role=hubs');

  // Do NOT extend credit until users also finished ACCOUNTS_OPEN. Racing
  // set_credit_limit while the left proposer is still finishing height-1
  // leaves hub pending forever (ack_frame h=2 never ACKed).
  await waitForBarrier('accounts-open.ready', env);

  // ── PHASE 2: hub → MM credit (trusted hub extends first) ───────────
  for (const hub of [hubSrc, hubTgt]) {
    const tokenId = hub.name === 'HubSrc' ? USDC : WETH;
    const replica = findReplica(env, hub.id);
    for (const [counterparty] of replica.state.accounts) {
      console.log(
        `CROSS_J_HUB_CREDIT_EXTEND hub=${hub.name} cp=${counterparty.slice(-8)} ` +
        `token=${tokenId} left=${localIsLeft(getAccount(replica, counterparty)!)}`,
      );
      enqueueRuntimeInput(env, {
        runtimeTxs: [],
        entityInputs: [{
          entityId: hub.id,
          signerId: hub.signer,
          entityTxs: [{
            type: 'extendCredit',
            data: { counterpartyEntityId: counterparty, tokenId, amount: usd(tokenId, 500_000) },
          }],
        }],
      });
    }
  }
  await processRuntime(env);

  let creditWaitLogs = 0;
  await waitUntil('hub-credit-acked', () => {
    creditWaitLogs += 1;
    for (const hub of [hubSrc, hubTgt]) {
      const tokenId = hub.name === 'HubSrc' ? USDC : WETH;
      for (const [counterparty, account] of findReplica(env, hub.id).state.accounts) {
        const credit = creditView(account, tokenId);
        // peerCreditLimit = we granted counterparty (deriveDelta only).
        if (!accountFrameSettled(account, 2) || !credit || credit.peerCreditLimit < usd(tokenId, 500_000)) {
          if (creditWaitLogs === 1 || creditWaitLogs % 20 === 0) {
            const pending = (account.pendingFrame?.accountTxs ?? []).map(tx => tx.type).join('+') || 'none';
            console.log(
              `CROSS_J_HUB_CREDIT_WAIT hub=${hub.name} cp=${counterparty.slice(-8)} ` +
              `h=${account.currentHeight} pending=${pending} ` +
              `own=${credit?.ownCreditLimit ?? 0n} peer=${credit?.peerCreditLimit ?? 0n} ` +
              `token=${tokenId} left=${localIsLeft(account)} ` +
              `mempool=${account.mempool.map(tx => tx.type).join('+') || 'empty'} round=${creditWaitLogs}`,
            );
          }
          return false;
        }
      }
    }
    return true;
  }, env, 120_000);
  assertCreditReadyPhase(env, hubPairs(), 'hubs');
  p2p.updateConfig({});
  phase('CREDIT_READY', 'role=hubs');
  console.log('CROSS_J_HUB_CREDIT_READY');
  // Orders/materialize only after parent confirms users are also CREDIT_READY.
  await waitForBarrier('setup-ready', env);
  console.log('CROSS_J_SETUP_FINALIZED role=hubs');

  // ── PHASE 3+: wait for MM orders (users submit only after CREDIT_READY)
  await waitUntil('hub-route-materialized', () => {
    const sourceRoute = findReplica(env, hubSrc.id).state.crossJurisdictionSwaps?.get(orderId);
    const targetRoute = findReplica(env, hubTgt.id).state.crossJurisdictionSwaps?.get(orderId);
    return Boolean(sourceRoute?.sourcePull && targetRoute?.targetPull);
  }, env, 180_000);
  console.log(`CROSS_J_MATERIALIZED orderId=${orderId}`);

  // ── PHASE 4: orderbooks (cross-j book + pulls) ───────
  let orderbookLogs = 0;
  await waitUntil('hub-orderbook-ready', () => {
    orderbookLogs += 1;
    const hubSrcState = findReplica(env, hubSrc.id).state;
    const src = hubSrcState.crossJurisdictionSwaps?.get(orderId);
    const tgt = findReplica(env, hubTgt.id).state.crossJurisdictionSwaps?.get(orderId);
    const sourceUser = String(src?.source?.entityId || '').toLowerCase();
    const sourceAccount = sourceUser ? getAccount(findReplica(env, hubSrc.id), sourceUser) : undefined;
    const offer = Boolean(sourceAccount && findLiveSourcePull(sourceAccount.state, orderId));
    const book = Boolean(src && hasCrossJurisdictionBookOrder(hubSrcState, src));
    const ready =
      src?.status === 'resting' &&
      tgt?.status === 'resting' &&
      Boolean(src.sourcePull) &&
      Boolean(src.targetPull) &&
      offer &&
      book;
    if (!ready && (orderbookLogs === 1 || orderbookLogs % 40 === 0)) {
      console.log(
        `CROSS_J_HUB_ORDERBOOK_WAIT orderId=${orderId} ` +
        `src=${src?.status ?? 'ABSENT'} tgt=${tgt?.status ?? 'ABSENT'} ` +
        `offer=${offer} book=${book} acctH=${sourceAccount?.currentHeight ?? 'none'} ` +
        `pending=${(sourceAccount?.pendingFrame?.accountTxs ?? []).map(tx => tx.type).join('+') || 'none'} ` +
        `round=${orderbookLogs}`,
      );
    }
    return ready;
  }, env, 180_000);
  assertCrossJOrderbooksReady(env, orderId, hubSrc.id, hubTgt.id);
  phase('ORDERBOOK', `orderId=${orderId}`);
  console.log(`CROSS_J_HUB_ACCOUNT_DIAG orderId=${orderId} orderbook=ok`);

  // ── PHASE 5: pure cancellation ───────────────────────────────────────
  await waitUntil('hub-cancelled', () =>
    crossJOutcomeReady(env, orderId, 'hubs', hubSrc.id, hubTgt.id, 'cancelled'), env, 180_000);
  await assertCrossJAccountHistory(env, orderId, 'hubs', hubSrc.id);
  phase('CANCELLED', 'role=hubs');
  await waitForBarrier('cancelled', env);
  await waitUntil('maker-resting', () => {
    const state = findReplica(env, hubSrc.id).state;
    const maker = state.crossJurisdictionSwaps?.get(makerId);
    const target = findReplica(env, hubTgt.id).state.crossJurisdictionSwaps?.get(makerId);
    return !!maker && maker.status === 'resting' && target?.status === 'resting' &&
      hasCrossJurisdictionBookOrder(state, maker);
  }, env, 180_000);
  const makerLots = assertCrossJOrderbooksReady(env, makerId, hubSrc.id, hubTgt.id);
  phase('MAKER_RESTING');
  await waitUntil('hub-taker-fully-paid', () =>
    crossJOutcomeReady(env, takerId, 'hubs', hubTgt.id, hubSrc.id, 'full'), env, 180_000);
  const maker = findReplica(env, hubSrc.id).state.crossJurisdictionSwaps?.get(makerId);
  if (maker?.status !== 'partially_filled') throw new Error(`CROSS_J_PARTIAL_MAKER_STATUS:${maker?.status}`);
  assertCrossJPartialMatch(env, maker, makerLots);
  phase('PARTIAL_MATCH');
  await waitUntil('hub-maker-cleared', () =>
    crossJOutcomeReady(env, makerId, 'hubs', hubSrc.id, hubTgt.id, 'partial'), env, 180_000);
  await assertCrossJAccountHistory(env, takerId, 'hubs', hubTgt.id);
  await assertCrossJAccountHistory(env, makerId, 'hubs', hubSrc.id);
  phase('SETTLED', 'role=hubs');
  for (let i = 0; i < 40; i++) {
    await processRuntime(env);
    await sleep(100);
  }
};

const runUsers = async (): Promise<void> => {
  if (!stacksJson) throw new Error('CROSS_J_STACKS_ARG_MISSING');
  if (!seedRuntimeId) throw new Error('CROSS_J_SEED_RUNTIME_MISSING');
  const published = JSON.parse(stacksJson) as {
    source: StackPub;
    target: StackPub;
    hubSrc: Party;
    hubTgt: Party;
  };
  const { source, target, hubSrc, hubTgt } = published;
  console.log(`CROSS_J_NODE_CONFIG role=users relayUrl=${relayUrl} hubsRuntime=${seedRuntimeId}`);

  const env = await main(seed);
  env.scenarioMode = true;
  env.quietRuntimeLogs = process.env['XLN_CROSS_J_ACCOUNT_DEBUG'] !== '1';
  startRuntimeLoop(env);

  const sourceAdapter = await attachExistingStack(env, source);
  const targetAdapter = await attachExistingStack(env, target);

  const mm = await createEntity(env, 'mm', 'MM', jurisdictionFromStack(source), { x: -40, y: 0, z: 0 });
  const mmt = await createEntity(env, 'mmt', 'MMt', jurisdictionFromStack(target), { x: 40, y: 0, z: 0 });
  const seller = await createEntity(env, 'seller', 'Seller', jurisdictionFromStack(target), { x: 50, y: 0, z: 0 });
  const recipient = await createEntity(env, 'recipient', 'Recipient', jurisdictionFromStack(source), { x: -50, y: 0, z: 0 });
  const accounts = [
    [mm, hubSrc, USDC], [mmt, hubTgt, WETH], [seller, hubTgt, WETH], [recipient, hubSrc, USDC],
  ] as const;
  await fund(sourceAdapter, mm.id, USDC, usd(USDC, 2_000_000));
  await fund(targetAdapter, mmt.id, WETH, usd(WETH, 2_000_000));
  await processRuntime(env);

  const p2p = startP2P(env, {
    relayUrls: [relayUrl],
    seedRuntimeIds: [seedRuntimeId],
    advertiseEntityIds: accounts.map(([user]) => user.id),
  });
  if (!p2p) throw new Error('CROSS_J_P2P_START_FAILED:users');
  console.log(`P2P_NODE_READY role=users runtimeId=${env.runtimeId}`);

  // ── PHASE 1: open accounts (no orders, no rush) ────────────────────
  await sleep(1_000);
  await processRuntime(env);

  enqueueRuntimeInput(env, {
    runtimeTxs: [],
    entityInputs: accounts.map(([user, hub, tokenId]) => ({
      entityId: user.id,
      signerId: user.signer,
      entityTxs: [{
        type: 'openAccount' as const,
        data: {
          targetEntityId: hub.id,
          disputeConfig: defaultAccountDisputeConfig(),
          tokenId,
          creditAmount: usd(tokenId, 100_000),
        },
      }],
    })),
  });
  await processRuntime(env);

  const userPairs = () => [
    ...defaultCrossJCreditPairs(hubSrc.id, mm.id, hubTgt.id, mmt.id, USDC, WETH),
    ...defaultCrossJCreditPairs(hubSrc.id, recipient.id, hubTgt.id, seller.id, USDC, WETH),
  ];
  await waitUntil('user-accounts-open', () => accounts.every(([user, hub]) => {
    const account = getAccount(findReplica(env, user.id), hub.id);
    return !!account && accountFrameSettled(account, 1);
  }), env);
  assertAccountsOpenPhase(env, userPairs(), 'users');
  phase('ACCOUNTS_OPEN', 'role=users');

  // ── PHASE 2: wait until hub credit is fully committed to MM/MMt ─────
  // MM must not place any cross-j order until hub grant ≥ floor and
  // both account machines are idle (no pending/mempool).
  let userCreditLogs = 0;
  await waitUntil('user-hub-credit-ready', () => {
    userCreditLogs += 1;
    for (const [user, hub, tokenId] of accounts) {
      const account = getAccount(findReplica(env, user.id), hub.id);
      const settled = Boolean(account && accountFrameSettled(account, 2));
      const credit = account ? creditView(account, tokenId) : null;
      // Hub→user grant is ownCreditLimit (peer granted us).
      if (!settled || !credit || credit.ownCreditLimit < usd(tokenId, 500_000)) {
        if (userCreditLogs === 1 || userCreditLogs % 20 === 0) {
          console.log(
            `CROSS_J_USER_CREDIT_WAIT user=${user.name} hub=${hub.id.slice(-8)} ` +
            `h=${account?.currentHeight ?? 'none'} settled=${settled} ` +
            `own=${credit?.ownCreditLimit ?? 0n} peer=${credit?.peerCreditLimit ?? 0n} token=${tokenId} ` +
            `left=${account ? localIsLeft(account) : '?'} round=${userCreditLogs}`,
          );
        }
        return false;
      }
    }
    return true;
  }, env, 120_000);
  assertCreditReadyPhase(env, userPairs(), 'users');
  phase('CREDIT_READY', 'role=users');
  console.log('CROSS_J_USERS_READY');

  // Parent releases setup-ready only when hubs AND users are CREDIT_READY.
  await waitForBarrier('setup-ready', env);
  console.log('CROSS_J_SETUP_FINALIZED role=users');

  // ── PHASE 3: only now may MM set the cross-j order ─────────────────
  phase('ORDERS', `orderId=${orderId}`);
  const submit = async (id: string, reverse = false) => {
    const [from, srcHub, dstHub, to, sourceTokenId, targetTokenId] = reverse
      ? [seller, hubTgt, hubSrc, recipient, WETH, USDC] as const
      : [mm, hubSrc, hubTgt, mmt, USDC, WETH] as const;
    const sizeUsd = id === makerId ? 2_000 : 1_000;
    const { route } = buildCrossJurisdictionSwapSubmission(env, {
      orderId: id,
      sourceUserEntityId: from.id,
      sourceHubEntityId: srcHub.id,
      targetHubEntityId: dstHub.id,
      targetUserEntityId: to.id,
      sourceTokenId,
      sourceAmount: usd(sourceTokenId, sizeUsd),
      targetTokenId,
      targetAmount: usd(targetTokenId, sizeUsd),
      sourceUserSignerId: from.signer,
      sourceHubSignerId: srcHub.signer,
      targetHubSignerId: dstHub.signer,
      targetUserSignerId: to.signer,
    });
    enqueueRuntimeInput(env, {
      runtimeTxs: [],
      entityInputs: [to, from].map(user => ({
        entityId: user.id,
        signerId: user.signer,
        entityTxs: [{ type: 'prepareCrossJurisdictionSwap' as const, data: { route } }],
      })),
    });
    await processRuntime(env);
    console.log(`CROSS_J_INTENT_SUBMITTED orderId=${id}`);
  };
  const clear = (id: string) => processRuntime(env, [{
    entityId: mm.id,
    signerId: mm.signer,
    entityTxs: [{ type: 'requestCrossJurisdictionClear', data: { orderId: id, cancelRemainder: true } }],
  }]);
  await submit(orderId);
  await waitUntil('user-auth', () => {
    const mmAuth = findReplica(env, mm.id).state.crossJurisdictionAuthorizations?.has(orderId);
    const mmtAuth = findReplica(env, mmt.id).state.crossJurisdictionAuthorizations?.has(orderId);
    return Boolean(mmAuth && mmtAuth);
  }, env);

  // Observe Account-level materialization (pull/offer), not only Entity route metadata.
  await waitUntil('user-source-pull', () => {
    const src = getAccount(findReplica(env, mm.id), hubSrc.id);
    const tgt = getAccount(findReplica(env, mmt.id), hubTgt.id);
    const route = findReplica(env, mm.id).state.crossJurisdictionSwaps?.get(orderId);
    return !!route?.sourcePull && !!route.targetPull &&
      src?.state.pulls?.has(route.sourcePull.pullId) === true &&
      tgt?.state.pulls?.has(route.targetPull.pullId) === true;
  }, env, 60_000);

  phase('USER_PULLS');
  await waitForBarrier('cancel-ready', env);
  await clear(orderId);
  await waitUntil('user-cancelled', () =>
    crossJOutcomeReady(env, orderId, 'users', mm.id, mmt.id, 'cancelled'), env, 180_000);
  await assertCrossJAccountHistory(env, orderId, 'users', mm.id);
  phase('CANCELLED', 'role=users');
  await waitForBarrier('cancelled', env);
  await submit(makerId);
  await waitForBarrier('maker-resting', env);
  await submit(takerId, true);
  await waitUntil('user-taker-fully-paid', () =>
    crossJOutcomeReady(env, takerId, 'users', seller.id, recipient.id, 'full'), env, 180_000);
  await waitForBarrier('partial-match', env);
  const maker = findReplica(env, mm.id).state.crossJurisdictionSwaps?.get(makerId);
  if (maker?.status !== 'resting') throw new Error(`CROSS_J_USER_LIVE_MAKER_STATUS:${maker?.status}`);
  assertCrossJOpenHolds(env, maker, 'users');
  await clear(makerId);
  await waitUntil('user-maker-cleared', () =>
    crossJOutcomeReady(env, makerId, 'users', mm.id, mmt.id, 'partial'), env, 180_000);
  await assertCrossJAccountHistory(env, takerId, 'users', seller.id);
  await assertCrossJAccountHistory(env, makerId, 'users', mm.id);
  phase('SETTLED', 'role=users');
  while (true) {
    await processRuntime(env);
    await sleep(100);
  }
};

const run = async (): Promise<void> => {
  if (role === 'hubs') await runHubs();
  else if (role === 'users') await runUsers();
  else throw new Error(`CROSS_J_NODE_ROLE_UNKNOWN:${role}`);
};

run().catch(error => {
  console.error('CROSS_J_NODE_FATAL', error);
  process.exit(1);
});
