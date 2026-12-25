#!/usr/bin/env bun
/**
 * Run via stand:run with a fresh XLN_RSCORE_BINARY and Anvil on PATH.
 * Only the two xlnrs live processes own R/E/A state. Bun drives native
 * control and read APIs and deploys the real J stack on private loopback.
 */
import { strict as assert } from 'node:assert';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Wallet } from 'ethers';
import { defaultAccountDisputeConfig } from '../../core/account/config/dispute-config';
import { deriveSignerAddressSync } from '../../core/account/crypto';
import { DEFAULT_SPREAD_DISTRIBUTION } from '../../core/books/swap/types';
import { createJAdapter } from '../../core/jurisdiction/adapter';
import { encodeUsdReferenceTokensRecord } from '../../core/jurisdiction/adapter/kernel/jurisdiction-loader';
import { devCatalogUsdReferenceTokens } from '../../core/jurisdiction/machine/config/usd-reference-rate';
import { RemoteRuntimeAdapter } from '../../core/node/api/runtime-adapter/remote';
import { deriveRuntimeAdapterCapabilityToken } from '../../core/node/api/runtime-adapter/security/auth';
import { deriveManagedEntityIdentity } from '../../core/node/orchestrator/daemon-control';
import { assertRustHubBinaryFresh, buildRustNodeProcessPlan } from '../../core/node/orchestrator/process/hub-engine-plan';
import { buildRustNodeGenesisConfig } from '../../core/node/orchestrator/process/rust-hub-genesis';
import { safeStringify } from '../../core/protocol/serialization';
import { canonicalEntitySeed } from '../../core/runtime/registration/entity-creation';
import { deriveEntityEncryptionPrivateKey } from '../../core/runtime/registration/entity-creation/crypto';
import { endWithParent } from '../../core/support/process/owned-chain';

const host = '127.0.0.1';
const chainId = 31337;
const usdc = 10n ** 6n;
const credit = 10n * usdc;
const amount = usdc;
const hex32 = /^0x[0-9a-f]{64}$/;
const secret = () => randomBytes(32).toString('hex');
const children = new Set<ReturnType<typeof spawn>>();

// Reserve all ports together so the OS cannot return the same one twice.
async function ports() {
  const servers = Array.from({ length: 5 }, () => createServer());
  try {
    for (const server of servers) {
      await new Promise<void>((ok, fail) => server.once('error', fail).listen(0, host, ok));
    }
    return servers.map(server => {
      const address = server.address();
      assert(address && typeof address === 'object');
      return address.port;
    });
  } finally {
    await Promise.all(servers.filter(s => s.listening).map(s => new Promise<void>(ok => s.close(() => ok()))));
  }
}

function spawn(command: string[], cwd: string, credentials?: object) {
  const child = Bun.spawn(command, {
    cwd, stdout: 'ignore', stderr: 'inherit',
    env: { TMPDIR: cwd, ...(credentials ? { XLN_CHILD_SECRET_FD: '0' } : {}) },
    stdin: credentials ? new Blob([JSON.stringify(credentials)]) : 'ignore',
  });
  endWithParent(child);
  children.add(child);
  return child;
}

async function stop(child: ReturnType<typeof spawn>) {
  if (child.exitCode === null && !child.killed) child.kill('SIGKILL');
  await child.exited;
  children.delete(child);
}

async function wait(label: string, ready: () => Promise<boolean>) {
  const until = Date.now() + 30_000;
  do {
    for (const child of children) {
      assert(child.exitCode === null && !child.killed, `${label}: child ${child.pid} exited ${child.exitCode ?? 'killed'}`);
    }
    if (await ready()) return;
    await Bun.sleep(75);
  } while (Date.now() < until);
  throw new Error(`Timeout waiting for ${label}`);
}

async function request<T>(url: string, body?: unknown): Promise<T> {
  const response = await fetch(url, {
    signal: AbortSignal.timeout(22_000), redirect: 'error',
    ...(body === undefined ? {} : {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: safeStringify(body),
    }),
  });
  const text = await response.text();
  assert(response.ok, `${url} ${response.status} ${text}`);
  return JSON.parse(text);
}

async function listening(probe: () => Promise<boolean>) {
  try { return await probe(); }
  catch (error) {
    if (error instanceof Error && 'code' in error && ['ConnectionRefused', 'ECONNREFUSED'].includes(String(error.code))) return false;
    throw error;
  }
}

async function deploy(root: string, port: number) {
  const rpcUrl = `http://${host}:${port}`;
  const anvil = Bun.which('anvil');
  assert(anvil, 'Anvil is required for the native J watcher');
  spawn([anvil, '--host', host, '--port', String(port), '--chain-id', String(chainId), '--accounts', '0',
    '--block-gas-limit', '60000000', '--disable-default-create2-deployer', '--quiet', '--cache-path', root], root);
  const rpc = async (method: string, params: unknown[] = []) => {
    const reply = await request<{ result?: unknown; error?: unknown }>(rpcUrl, { jsonrpc: '2.0', id: 1, method, params });
    assert(!reply.error, safeStringify(reply.error));
    return reply.result;
  };
  await wait('private Anvil', () => listening(async () => (await rpc('eth_chainId')) === '0x7a69'));
  assert.equal(await rpc('eth_blockNumber'), '0x0');
  assert.deepEqual(await rpc('eth_accounts'), []);
  const deployer = Wallet.createRandom();
  await rpc('anvil_setBalance', [deployer.address, '0x56bc75e2d63100000']);
  const adapter = await createJAdapter({ mode: 'rpc', chainId, rpcUrl, privateKey: deployer.privateKey });
  try {
    await adapter.deployStack();
    const tokens = await adapter.getTokenRegistry();
    const references = devCatalogUsdReferenceTokens({ chainId }, tokens);
    assert(references.some(row => row.asset === 'USDC' && row.tokenId === 1));
    assert.equal(tokens.find(token => token.tokenId === 1)?.decimals, 6);
    const jurisdictionsJson = JSON.stringify({ jurisdictions: { local: {
      name: 'Local', mode: 'rpc', primary: true, status: 'active', chainId, rpc: rpcUrl, blockTimeMs: 1000,
      contracts: adapter.addresses, entityRegistryDeploymentBlock: adapter.entityRegistryDeploymentBlock,
      tokens: encodeUsdReferenceTokensRecord(references),
      tokenRegistry: tokens.map(token => ({ ...token, externalTokenId: String(token.externalTokenId) })),
    } } });
    return { jurisdictionsJson, depository: adapter.addresses.depository.toLowerCase(),
      entityRegistry: adapter.addresses.entityRegistry.toLowerCase() };
  } finally {
    await adapter.close();
  }
}

type Info = {
  runtimeId: string; entityId: string; deliveryReady: boolean;
  hubEntities: Array<{ entityId: string; signerId: string; isHub: boolean; hubConfigured: boolean;
    chainId: number; depositoryAddress: string; entityRegistryAddress: string }>;
};
type Status = {
  status: string; runtime: { height: number };
  hasAccount: boolean; ready: boolean; currentHeight: number; pendingFrameHeight: number | null; mempool: number;
  tokens: Array<{ hubOutCapacity: string; delta: { offdelta: string } }>;
};
type Account = {
  currentHeight: number; mempoolCount: number; pendingFrame?: unknown;
  currentFrame: { height: number; stateHash: string; accountStateRoot: string };
  state: { leftEntity: string; rightEntity: string; disputeConfig: ReturnType<typeof defaultAccountDisputeConfig> };
};
type Frame = { height: number; postStateHash: string };

function node(root: string, binary: string, registry: Awaited<ReturnType<typeof deploy>>, seed: string, isHub: boolean, api: number, direct: number) {
  const name = isHub ? 'H1' : 'U1';
  const signerLabel = 'node';
  const { entityId, signerId } = deriveManagedEntityIdentity({ name, seed, signerLabel });
  const runtimeId = deriveSignerAddressSync(seed, '1').toLowerCase();
  const dir = join(root, name);
  mkdirSync(dir);
  const { jurisdictionsJson } = registry;
  const genesis = buildRustNodeGenesisConfig({
    name, runtimeId, seed, signerLabel, jurisdictionsJson, rpcUrls: {}, minFrameDelayMs: 0, role: isHub ? 'hub' : 'user',
  });
  const genesisFile = join(dir, 'genesis.json');
  const routesFile = join(dir, 'routes.json');
  const jurisdictionsPath = join(dir, 'jurisdictions.json');
  writeFileSync(genesisFile, safeStringify(genesis));
  writeFileSync(jurisdictionsPath, jurisdictionsJson);
  const plan = buildRustNodeProcessPlan({
    name, dbPath: dir, apiHost: host, apiPort: api, directHost: host, directPort: direct, managedStdin: true,
    runtimeSignerLabel: '1', entitySignerLabel: signerLabel, primaryEntityId: entityId, workers: 1, metricsMs: 100,
    routesFile, genesisFile, jurisdictionsPath, binary,
  });
  const apiUrl = `http://${host}:${api}`;
  const websocketUrl = `ws://${host}:${direct}/ws`;
  const radapterAuthSeed = secret();
  const entityEncryptionPrivateKey = deriveEntityEncryptionPrivateKey(Buffer.from(canonicalEntitySeed(seed).slice(2), 'hex'), entityId);
  const inspector = new RemoteRuntimeAdapter();
  const info = () => request<Info>(apiUrl + '/api/info');
  const start = (peer: { entityId: string; runtimeId: string; signerId: string; websocketUrl: string }) => {
    writeFileSync(routesFile, JSON.stringify([{
      targetEntityId: peer.entityId, targetRuntimeId: peer.runtimeId,
      targetSignerId: peer.signerId, websocketUrl: peer.websocketUrl,
    }]));
    return spawn([plan.executable, ...plan.args], dir, { runtimeSeed: seed, radapterAuthSeed, entityEncryptionPrivateKey });
  };
  const connect = async () => {
    await wait(name + ' delivery', () => listening(async () => {
      const state = await info();
      assert.equal(state.runtimeId, runtimeId);
      assert.equal(state.entityId, entityId);
      assert.equal(state.hubEntities.length, 1);
      const owner = state.hubEntities[0]!;
      assert.equal(owner.entityId, entityId);
      assert.equal(owner.signerId, signerId);
      assert.equal(owner.isHub, isHub);
      assert.equal(owner.chainId, chainId);
      assert.equal(owner.depositoryAddress, registry.depository);
      assert.equal(owner.entityRegistryAddress, registry.entityRegistry);
      return state.deliveryReady === true;
    }));
    const authKey = deriveRuntimeAdapterCapabilityToken(radapterAuthSeed, 'inspect', Date.now() + 300_000, { audience: runtimeId });
    await inspector.connect({ mode: 'remote', wsUrl: `ws://${host}:${api}/rpc`, authKey, requestTimeoutMs: 15_000 });
  };
  const send = async (commandId: string, ...entityTxs: unknown[]) => {
    const result = await request<{ ok: boolean; commandId: string }>(apiUrl + '/api/control/runtime/entity-inputs',
      { commandId, entityInputs: [{ entityId, signerId, entityTxs }] });
    assert.equal(result.ok, true);
    assert.equal(result.commandId, commandId);
  };
  const status = (peer: string) => request<Status>(`${apiUrl}/api/account/status?hubEntityId=${entityId}&counterpartyEntityId=${peer}&tokenIds=1`);
  const account = (peer: string) => inspector.read<Account>(`entity/${entityId}/account/${peer}`);
  const progress = async (status: Status) => {
    const metrics = await request<Record<string, number>>(apiUrl + '/api/metrics');
    return {
      runtime: status.runtime.height, status: status.status, height: status.currentHeight,
      pending: status.pendingFrameHeight, queued: status.mempool, ready: status.ready,
      sent: metrics['totalOutputsPublished'], received: metrics['acceptedEntityInputs'],
      publishing: metrics['outboxRowsPending'], failed: metrics['outboxFailures'],
      sessions: metrics['openSessions'], rejected: metrics['rejectedSessions'],
    };
  };
  const drained = async () => (await request<{ quiescence: { pendingNetworkOutputs: number } }>(apiUrl + '/api/health')).quiescence.pendingNetworkOutputs === 0;
  return { entityId, runtimeId, signerId, websocketUrl, info, start, connect, send, status, account, drained, progress, inspector };
}

async function exercise(user: ReturnType<typeof node>, hub: ReturnType<typeof node>) {
  assert.notEqual(user.runtimeId, hub.runtimeId);
  assert.notEqual(user.entityId, hub.entityId);
  const disputeConfig = defaultAccountDisputeConfig();
  const [leftEntity, rightEntity] = [user.entityId, hub.entityId].sort();
  const owners = [user, hub] as const;
  const running: ReturnType<typeof spawn>[] = [];
  const start = async () => {
    running.push(hub.start(user));
    running.push(user.start(hub));
    assert.notEqual(running[0]!.pid, running[1]!.pid);
    await Promise.all(owners.map(party => party.connect()));
  };
  const stopBoth = async () => {
    for (const owner of owners) owner.inspector.disconnect();
    await Promise.all(running.splice(0).map(stop));
  };
  const statuses = () => Promise.all([user.status(hub.entityId), hub.status(user.entityId)]);
  const verify = async (label: string, after: number, spent: bigint, userCapacity: bigint) => {
    let nextReport = 0;
    let lastReport = '';
    await wait(label, async () => {
      const [a, b] = await statuses();
      if (a.ready && b.ready && a.currentHeight > after && a.currentHeight === b.currentHeight
          && await user.drained() && await hub.drained()) return true;
      if (Date.now() >= nextReport) {
        const [U1, H1] = await Promise.all([user.progress(a), hub.progress(b)]);
        const report = JSON.stringify({ label, U1, H1 });
        if (report !== lastReport) console.log(report);
        lastReport = report;
        nextReport = Date.now() + 1000;
      }
      return false;
    });
    const [a, b] = await statuses();
    const [u, h] = await Promise.all([user.account(hub.entityId), hub.account(user.entityId)]);
    assert.deepEqual(u.currentFrame, h.currentFrame);
    for (const [view, account] of [[a, u], [b, h]] as const) {
      assert(view.ready && view.hasAccount);
      assert.equal(view.pendingFrameHeight, null);
      assert.equal(view.mempool, 0);
      assert.equal(account.pendingFrame, undefined);
      assert.equal(account.mempoolCount, 0);
      assert.equal(account.currentHeight, view.currentHeight);
      assert.equal(account.currentFrame.height, view.currentHeight);
      assert.equal(account.state.leftEntity, leftEntity);
      assert.equal(account.state.rightEntity, rightEntity);
      assert.deepEqual(account.state.disputeConfig, disputeConfig);
      assert.match(account.currentFrame.accountStateRoot, hex32);
      assert.match(account.currentFrame.stateHash, hex32);
    }
    const fromUser = a.tokens[0]!;
    const fromHub = b.tokens[0]!;
    assert.deepEqual(fromUser.delta, fromHub.delta);
    assert.equal(BigInt(fromUser.delta.offdelta), user.entityId === leftEntity ? -spent : spent);
    assert.equal(BigInt(fromUser.hubOutCapacity), userCapacity);
    assert.equal(BigInt(fromHub.hubOutCapacity), credit + spent);
    const { height, accountStateRoot, stateHash } = u.currentFrame;
    console.log(JSON.stringify({ label, height, accountStateRoot, stateHash, user: user.entityId, hub: hub.entityId }));
    return { height, accountStateRoot, stateHash };
  };
  const pay = (sender: typeof user, target: typeof user) => sender.send('pay-' + sender.entityId, {
    type: 'directPayment', data: { targetEntityId: target.entityId, tokenId: 1, amount,
      route: [sender.entityId, target.entityId], deliveryMode: 'direct', description: 'local live smoke' },
  });
  try {
    await start();
    for (const status of await statuses()) assert.equal(status.hasAccount, false);
    await hub.send('configure-hub',
      { type: 'setHubConfig', data: { matchingStrategy: 'amount', policyVersion: 1, routingFeePPM: 0, baseFee: 0n,
        swapTakerFeeBps: 0, rebalanceLiquidityFeeBps: 0n, rebalanceTimeoutMs: 60_000 } },
      { type: 'initOrderbookExt', data: { name: 'Local', spreadDistribution: DEFAULT_SPREAD_DISTRIBUTION,
        referenceTokenId: 1, usdQuoteAuthorityEntityId: hub.entityId, minTradeSize: 10n ** 18n } });
    await wait('hub configuration', async () => (await hub.info()).hubEntities[0]!.hubConfigured);
    await user.send('open', { type: 'openAccount', data: {
      targetEntityId: hub.entityId, tokenId: 1, creditAmount: credit, disputeConfig,
    } });
    const opened = await verify('opened', 0, 0n, 0n);
    await hub.send('credit', { type: 'extendCredit', data: { counterpartyEntityId: user.entityId, tokenId: 1, amount: credit } });
    const credited = await verify('credited', opened.height, 0n, credit);
    await pay(user, hub);
    const paid = await verify('paid', credited.height, amount, credit - amount);
    assert.notEqual(paid.accountStateRoot, credited.accountStateRoot);
    const frames = await Promise.all(owners.map(party => party.inspector.read<Frame>('frame/latest')));
    await stopBoth();
    await start();
    for (const [index, owner] of owners.entries()) {
      const frame = frames[index]!;
      assert.match(frame.postStateHash, hex32);
      assert.deepEqual(await owner.inspector.read(`frame/${frame.height}`), frame);
    }
    assert.equal((await hub.info()).hubEntities[0]!.hubConfigured, true);
    assert.deepEqual(await verify('restored', credited.height, amount, credit - amount), paid);
    await pay(hub, user);
    await verify('paid-back', paid.height, 0n, credit);
  } finally {
    await stopBoth();
  }
}

assert(process.env['XLN_STAND_LOCK_TOKEN'], 'Run via bun run stand:run');
const binary = assertRustHubBinaryFresh(resolve(import.meta.dir, '../..'), process.env['XLN_RSCORE_BINARY']);
const root = mkdtempSync(join(tmpdir(), 'xlnrs-live-'));
const cleanup = async () => {
  await Promise.all([...children].map(stop));
  rmSync(root, { recursive: true, force: true });
};
process.once('SIGINT', () => void cleanup().finally(() => process.exit(130)));
process.once('SIGTERM', () => void cleanup().finally(() => process.exit(143)));
try {
  const [rpc, apiA, wsA, apiB, wsB] = await ports();
  assert(rpc && apiA && wsA && apiB && wsB);
  const registry = await deploy(root, rpc);
  const user = node(root, binary, registry, secret(), false, apiA, wsA);
  const hub = node(root, binary, registry, secret(), true, apiB, wsB);
  await exercise(user, hub);
  console.log('XLNRS_LIVE_USER_HUB_VERIFIED');
} finally {
  await cleanup();
}
