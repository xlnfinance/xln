/**
 * The whole life of an own network, through the same commands a person types: start it with a new name
 * and four authorities, import what the command printed, open an Account, pay with money that is locked
 * on that network, add a fifth authority under the open wallet, stop, start again, and leave nothing behind.
 */
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomInt } from 'node:crypto';
import { hexlify, randomBytes, toBeHex } from 'ethers';
import { defaultAccountDisputeConfig } from '../../core/account/config/dispute-config';
import { deriveSignerAddressSync, deriveSignerKeySync, registerSignerKey } from '../../core/account/crypto';
import { deriveDelta } from '../../core/account/utils';
import { createLazyEntity, generateLazyEntityId } from '../../core/entity/factory';
import { getEntityReplicaById } from '../../core/entity/replica/replica-lookup';
import { prepareSignedBatch } from '../../core/hanko/batch';
import { createJAdapter } from '../../core/jurisdiction/adapter';
import { XLNC_NETWORK_IDS } from '../../core/jurisdiction/adapter/chain-ids';
import { getAvailableJurisdictions } from '../../core/jurisdiction/adapter/kernel/config';
import { drainJWatcherBacklog } from '../../core/jurisdiction/adapter/operations/backlog-drain';
import { batchAddReserveToCollateral, initJBatch } from '../../core/jurisdiction/machine/batch';
import { safeParse } from '../../core/protocol/serialization';
import { createEmptyEnv, enqueueRuntimeInput, processRuntime } from '../../core/runtime';
import { ensureLiveJAdapterForReplica } from '../../core/runtime/recovery/j-adapter-restore';
import { importEntity } from '../../core/runtime/registration/entity-creation';
import type { EntityTx } from '../../core/types/entity-tx';
import { readLocalSigner } from './network';
import { fields, requireFact } from './sync/catch-up-proof';

const FOUNDATION = toBeHex(1n, 32);
const USDC = 1;
const LOCKED = 200_000n;
const PAID = 150_000n;

const name = `proof-${hexlify(randomBytes(3)).slice(2)}`;
const chainId = randomInt(XLNC_NETWORK_IDS.first, XLNC_NETWORK_IDS.last + 1);
const home = await mkdtemp(join(tmpdir(), 'xln-network-proof-'));
const root = join(home, 'networks', name);
let printed = '';

async function command(script: string, ...args: string[]): Promise<{ code: number; text: string }> {
  const child = Bun.spawn([process.execPath, 'run', script, ...args], {
    env: { ...process.env, XLN_HOME: home },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  printed += out + err;
  console.log(`$ bun run ${[script, ...args].join(' ')}\n${out}${code === 0 ? '' : err}`);
  return { code, text: out + err };
}
async function run(script: string, ...args: string[]): Promise<string> {
  const { code, text } = await command(script, ...args);
  requireFact(code === 0, `PROOF_COMMAND: ${script} ${args.join(' ')}`);
  return text;
}

const liveNodes = (): number[] =>
  Bun.spawnSync(['ps', '-axww', '-o', 'pid=,command='])
    .stdout.toString()
    .split('\n')
    .filter(row => row.includes(`--data-path=${home}`))
    .map(row => Number(row.trim().split(/\s+/)[0]));
// The nodes outlive the command that starts them, so a proof that is cut short must stop them itself.
for (const signal of ['SIGTERM', 'SIGINT'] as const)
  process.on(signal, () => {
    for (const pid of liveNodes()) process.kill(pid, 'SIGTERM');
    process.exit(1);
  });

/** No key may be readable by others or appear in anything a command printed. */
async function assertKeysPrivate(authorities: number): Promise<void> {
  const files = [join(root, 'wallet.key')];
  for (let i = 1; i <= authorities; i++) files.push(join(root, `validator-${i}`, 'key'));
  for (const file of files) {
    requireFact(((await stat(file)).mode & 0o777) === 0o600, `PROOF_KEY_MODE: ${file}`);
    const key = (await Bun.file(file).text()).trim().replace(/^0x/, '');
    requireFact(key.length === 64 && !printed.toLowerCase().includes(key.toLowerCase()), 'PROOF_KEY_PRINTED');
  }
}

async function wallet() {
  process.env['XLN_JURISDICTIONS_PATH'] = join(root, 'jurisdictions.json');
  const [network, extra] = await getAvailableJurisdictions();
  requireFact(network && !extra && network.chainId === chainId, 'PROOF_CONFIGURATION');
  const file = fields(fields(safeParse(await Bun.file(join(root, 'jurisdictions.json')).text()))['jurisdictions']);
  const entry = fields(file[name]);
  const contracts = fields(entry['contracts']) as Record<
    'account' | 'depository' | 'entityRegistry' | 'clauseEvaluator',
    string
  >;
  const entityRegistryDeploymentBlock = Number(entry['entityRegistryDeploymentBlock']);
  const seed = hexlify(randomBytes(32));
  const env = createEmptyEnv(seed, 2);
  env.quietRuntimeLogs = true;
  env.runtimeConfig.storage = { enabled: false };
  enqueueRuntimeInput(env, {
    entityInputs: [],
    runtimeTxs: [
      {
        type: 'importJ',
        data: {
          name,
          ticker: String(entry['currency']),
          chainId,
          rpcs: [network.address],
          contracts,
          blockTimeMs: Number(entry['blockTimeMs']),
          entityRegistryDeploymentBlock,
        },
      },
    ],
  });
  // importJ, its local completion and reconciliation are independent runtime frames.
  for (let frame = 0; frame < 3; frame++) await processRuntime(env);
  const adapter = await ensureLiveJAdapterForReplica(env, name);
  requireFact(adapter, 'PROOF_IMPORT');

  const jurisdiction = { ...network, entityRegistryDeploymentBlock };
  const party = (index: string) => {
    const signerId = deriveSignerAddressSync(seed, index).toLowerCase();
    registerSignerKey(env, signerId, deriveSignerKeySync(seed, index));
    return { signerId, entityId: generateLazyEntityId([signerId], 1n).toLowerCase() };
  };
  const alice = party('1');
  const bob = party('2');
  enqueueRuntimeInput(env, {
    entityInputs: [],
    runtimeTxs: [alice, bob].map(({ signerId, entityId }, i) =>
      importEntity({
        entityId,
        signerId,
        entitySeed: seed,
        data: {
          config: createLazyEntity(`Party ${i}`, [signerId], 1n, jurisdiction, env).config,
          isProposer: true,
          profileName: `Party ${i}`,
        },
      }),
    ),
  });
  await processRuntime(env);
  if (!adapter.isWatching()) adapter.startWatching(env);

  const balance = (owner: typeof alice, peer: typeof alice) => {
    const account = getEntityReplicaById(env, owner.entityId)?.state.accounts.get(peer.entityId);
    const delta = account?.state.deltas.get(USDC);
    return account && delta && !account.pendingFrame && account.mempool.length === 0
      ? { ...deriveDelta(delta, account.state.leftEntity === owner.entityId), locked: delta.collateral }
      : undefined;
  };
  const until = async (done: () => boolean, label: string) => {
    const deadline = performance.now() + 60_000;
    while (!done()) {
      requireFact(performance.now() < deadline, `PROOF_TIMEOUT: ${label}`);
      await drainJWatcherBacklog(env, processRuntime);
      await processRuntime(env);
      await Bun.sleep(200);
    }
  };
  const send = (from: typeof alice, tx: EntityTx) =>
    enqueueRuntimeInput(env, {
      runtimeTxs: [],
      entityInputs: [{ entityId: from.entityId, signerId: from.signerId, entityTxs: [tx] }],
    });
  const observed = () => Number(env.state.jReplicas.get(name)?.blockNumber ?? 0n);
  const close = async () => {
    await adapter.close();
    await adapter.provider.destroy();
  };
  return {
    alice,
    bob,
    balance,
    until,
    send,
    observed,
    close,
    contracts,
    entityRegistryDeploymentBlock,
    rpc: network.address,
  };
}

type Wallet = Awaited<ReturnType<typeof wallet>>;

/** The operator of the network locks its own test money in the Account of its first customer. */
async function lockMoney({ alice, bob, contracts, entityRegistryDeploymentBlock, rpc }: Wallet): Promise<void> {
  const signer = await readLocalSigner(root);
  const adapter = await createJAdapter({
    mode: 'rpc',
    chainId,
    rpcUrl: rpc,
    privateKey: signer.privateKey,
    fromReplica: { chainId, contracts, entityRegistryDeploymentBlock },
  });
  try {
    const state = initJBatch();
    batchAddReserveToCollateral(state, alice.entityId, bob.entityId, USDC, LOCKED);
    const nonce = await adapter.depository.entityNonces(FOUNDATION);
    const batch = prepareSignedBatch(
      state.batch,
      FOUNDATION,
      signer.privateKey,
      BigInt(chainId),
      contracts.depository,
      nonce,
    );
    await adapter.processBatch(FOUNDATION, batch.encodedBatch, batch.hankoData, batch.nextNonce);
  } finally {
    await adapter.close();
    await adapter.provider.destroy();
  }
}

try {
  await run('jurisdiction:new', name, '--chain-id', String(chainId), '--validators', '4', '--block-seconds', '1');
  const again = await command('jurisdiction:new', `${name}-2`, '--chain-id', String(chainId));
  requireFact(again.code === 1 && again.text.includes('XLNC_CHAIN_ID_TAKEN'), 'PROOF_DUPLICATE_ID');
  requireFact((await readdir(join(home, 'networks'))).join() === name, 'PROOF_DUPLICATE_FILES');
  await run('jurisdiction', 'test-tokens', name);

  const w = await wallet();
  const { alice, bob, balance, until, send } = w;
  try {
    send(alice, {
      type: 'openAccount',
      data: {
        targetEntityId: bob.entityId,
        tokenId: USDC,
        creditAmount: 0n,
        disputeConfig: defaultAccountDisputeConfig(),
      },
    });
    await until(() => Boolean(balance(alice, bob) && balance(bob, alice)), 'open the Account');
    console.log('PROOF_ACCOUNT_OPEN');
    await lockMoney(w);
    await until(
      () => balance(alice, bob)?.locked === LOCKED && balance(bob, alice)?.locked === LOCKED,
      'see the locked money',
    );
    requireFact(balance(alice, bob)?.outCapacity === LOCKED, 'PROOF_CAPACITY');
    console.log(`PROOF_MONEY_LOCKED: ${LOCKED}`);
    const pay = (amount: bigint) =>
      send(alice, {
        type: 'directPayment',
        data: {
          targetEntityId: bob.entityId,
          tokenId: USDC,
          amount,
          route: [alice.entityId, bob.entityId],
          deliveryMode: 'direct',
        },
      });
    const paid = (total: bigint) => () =>
      balance(alice, bob)?.outCapacity === LOCKED - total && balance(bob, alice)?.outCapacity === total;
    pay(PAID);
    await until(paid(PAID), 'pay');
    console.log(`PROOF_PAID: ${PAID}`);

    // The wallet stays open while the vote changes the headers it checks.
    const five = await run('jurisdiction', 'add-authority', name);
    requireFact(five.includes('5 authorities sign, 4 are enough'), 'PROOF_FIVE');
    const voted = Number(/^authority 5 .* block (\d+)$/m.exec(five)?.[1]);
    requireFact(voted > 0, 'PROOF_FIFTH_HEIGHT');
    await until(() => w.observed() > voted, 'follow the five authorities');
    pay(LOCKED - PAID);
    await until(paid(LOCKED), 'pay after the vote');
    console.log(`PROOF_PAID_AFTER_VOTE: wallet at block ${w.observed()}`);
  } finally {
    await w.close();
  }

  await run('jurisdiction', 'stop', name);
  requireFact(liveNodes().length === 0, 'PROOF_STILL_RUNNING');
  await run('jurisdiction', 'start', name);
  requireFact((await run('jurisdiction', 'show', name)).includes('5 authorities sign'), 'PROOF_RESTART');
  await assertKeysPrivate(5);
  console.log('PROOF_KEYS_PRIVATE');
} finally {
  if (liveNodes().length) await command('jurisdiction', 'stop', name);
  requireFact(liveNodes().length === 0, `PROOF_LEFT_RUNNING: ${home}`);
}
// A failed run keeps its files: the logs of the authorities say why.
await rm(home, { recursive: true });
console.log('PROOF_OK: nothing is left running');
process.exit(0);
