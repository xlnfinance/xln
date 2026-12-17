/** Read-only XLNC observer. Exercises real runtime finality and an isolated, restartable custody journal. */
import { lstat, mkdtemp, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { hexlify, isHexString, randomBytes, toBeHex, toQuantity } from 'ethers';
import { deriveSignerAddressSync, deriveSignerKeySync, registerSignerKey } from '../../../core/account/crypto';
import { createLazyEntity } from '../../../core/entity/factory';
import { getEntityReplicaById } from '../../../core/entity/replica/replica-lookup';
import { buildSingleSignerHanko } from '../../../core/hanko/batch';
import { drainJWatcherBacklog } from '../../../core/jurisdiction/adapter/operations/backlog-drain';
import { readAuthenticatedReceiptRange } from '../../../core/jurisdiction/adapter/receipt/reader';
import { safeParse, safeStringify } from '../../../core/protocol/serialization';
import { createEmptyEnv, enqueueRuntimeInput, processRuntime } from '../../../core/runtime';
import { ensureLiveJAdapterForReplica } from '../../../core/runtime/recovery/j-adapter-restore';
import { importEntity } from '../../../core/runtime/registration/entity-creation';
import { isRecord } from '../../../core/support/boundary-guards';
import { decodeVerifiedReserveTransfer, reserveAttributionDigest } from '../../../custody/onchain/attribution';
import { receiveReservePayment } from '../../../custody/onchain/ledger';
import { localAnchor, verifyHankoBatchReceipt } from '../../../custody/onchain/receipt';
import { CustodyStore } from '../../../custody/store';
import { validatorProviders } from '../deploy';
import { agreedBlock } from '../deployment-evidence';
import { BLOCK_PERIOD_SECONDS, CHAIN_ID, GAS_LIMIT, RPC_PORTS, readLocalSigner } from '../network';
import { participants, verifyListing } from './reserve-payments';

type Validators = ReturnType<typeof validatorProviders>;
type Stack = Awaited<ReturnType<typeof verifyListing>>['stack'];
const rpc = `http://127.0.0.1:${RPC_PORTS[0]}`;
const name = 'XLNC';
const blockTimeMs = BLOCK_PERIOD_SECONDS * 1000;
const issuer = toBeHex(1n, 32);

function payment(raw: unknown, stage: 'r2r' | 'r2c') {
  if (!isRecord(raw) || raw['stage'] !== stage) throw new Error('XLNC_CREDIT_STAGE');
  const { blockNumber, hash, txHash, encodedBatch, batchHash, receiptLogIndex, transactionIndex } = raw;
  if (
    typeof blockNumber !== 'number' ||
    !Number.isSafeInteger(blockNumber) ||
    blockNumber < 1 ||
    !isHexString(hash, 32) ||
    !isHexString(txHash, 32) ||
    !isHexString(encodedBatch, true) ||
    !isHexString(batchHash, 32) ||
    !Number.isSafeInteger(receiptLogIndex) ||
    !Number.isSafeInteger(transactionIndex)
  )
    throw new Error('XLNC_CREDIT_SOURCE');
  return { stage, blockNumber, hash, txHash, encodedBatch, batchHash, receiptLogIndex, transactionIndex };
}

async function observer(seed: string, stack: Stack, custody: string) {
  const { contracts, entityRegistryDeploymentBlock } = stack;
  const env = createEmptyEnv(seed, 2);
  env.runtimeConfig.storage = { enabled: false };
  enqueueRuntimeInput(env, {
    entityInputs: [],
    runtimeTxs: [
      {
        type: 'importJ',
        data: {
          name,
          ticker: 'XLN',
          chainId: CHAIN_ID,
          rpcs: [rpc],
          contracts,
          blockTimeMs,
          entityRegistryDeploymentBlock,
        },
      },
    ],
  });
  // importJ, its local completion and reconciliation are independent runtime frames.
  for (let frame = 0; frame < 3; frame++) await processRuntime(env);
  const adapter = await ensureLiveJAdapterForReplica(env, name);
  if (!adapter) throw new Error('XLNC_CREDIT_WATCHER');
  try {
    if (env.scenarioMode || adapter.getFinalityDepth?.() !== 12) throw new Error('XLNC_CREDIT_FINALITY_POLICY');
    const signerId = deriveSignerAddressSync(seed, '1').toLowerCase();
    registerSignerKey(env, signerId, deriveSignerKeySync(seed, '1'));
    const { config } = createLazyEntity(
      'Custody',
      [signerId],
      1n,
      {
        name,
        address: rpc,
        chainId: CHAIN_ID,
        blockTimeMs,
        depositoryAddress: contracts.depository,
        entityRegistryAddress: contracts.entityRegistry,
        entityRegistryDeploymentBlock,
      },
      env,
    );
    enqueueRuntimeInput(env, {
      entityInputs: [],
      runtimeTxs: [
        importEntity({
          entityId: custody,
          signerId,
          entitySeed: seed,
          data: { config, isProposer: true, profileName: 'Custody' },
        }),
      ],
    });
    await processRuntime(env);
    if (!adapter.isWatching()) adapter.startWatching(env);
    await drainJWatcherBacklog(env, processRuntime);
    const observerState = getEntityReplicaById(env, custody)?.state;
    if (!observerState) throw new Error('XLNC_CREDIT_OBSERVER');
    return { env, observerState, custodyEntityId: custody };
  } finally {
    await adapter.close();
    await adapter.provider.destroy();
  }
}

async function run(root: string, nodes: Validators) {
  const { stack, usdc } = await verifyListing(root, nodes);
  const { depository } = stack.contracts;
  const seedFile = join(root, 'reserve-observer.seed');
  const stat = await lstat(seedFile);
  if (!stat.isFile() || (stat.mode & 0o077) !== 0) throw new Error('XLNC_CREDIT_PRIVATE_OBSERVER');
  const seed = await Bun.file(seedFile).text();
  if (!isHexString(seed, 32)) throw new Error('XLNC_CREDIT_SEED');
  const { custody, hub } = participants(seed);
  const raw = safeParse(await Bun.file(join(root, 'reserve-payments.json')).text());
  if (
    !isRecord(raw) ||
    raw['network'] !== 'xlnc-local-devnet' ||
    raw['chainId'] !== CHAIN_ID ||
    raw['genesisHash'] !== stack.genesisHash ||
    raw['issuer'] !== issuer ||
    raw['depository'] !== depository ||
    raw['custody'] !== custody ||
    raw['hub'] !== hub ||
    raw['usdc'] !== usdc ||
    raw['capitalAuthorized'] !== 0
  )
    throw new Error('XLNC_CREDIT_REPORT');
  const r2r = payment(raw['r2r'], 'r2r');
  const r2c = payment(raw['r2c'], 'r2c');
  const provider = nodes[0];
  const head = await provider.getBlockNumber();
  if (head < r2c.blockNumber + 12) throw new Error(`XLNC_CREDIT_WAIT_FOR_HEIGHT:${r2c.blockNumber + 12}`);
  // Give the standard transport loader only the verified local test deployment.
  const dir = await mkdtemp(join(root, 'reserve-credit-'));
  const config = join(dir, 'jurisdictions.json');
  const { entityRegistry, account, clauseEvaluator, hankoVerifier } = stack.contracts;
  await writeFile(
    config,
    safeStringify({
      version: stack.genesisHash,
      lastUpdated: new Date().toISOString(),
      defaults: { timeout: 30000, retryAttempts: 3, gasLimit: GAS_LIMIT },
      jurisdictions: {
        [name]: {
          name,
          chainId: CHAIN_ID,
          blockTimeMs,
          rpc,
          mode: 'rpc',
          primary: true,
          currency: 'XLN',
          explorer: rpc,
          status: 'active',
          entityRegistryDeploymentBlock: stack.entityRegistryDeploymentBlock,
          contracts: { entityRegistry, depository, account, clauseEvaluator, hankoVerifier },
        },
      },
    }),
    { mode: 0o600, flag: 'wx' },
  );
  process.env['XLN_JURISDICTIONS_PATH'] = config;
  const context = { ...(await observer(seed, stack, custody)), hubEntityId: hub };
  const anchor = localAnchor(context.observerState);
  if (
    anchor.height < r2c.blockNumber ||
    anchor.height - r2r.blockNumber > 256 ||
    (await agreedBlock(nodes, anchor.height)).hash !== anchor.blockHash
  )
    throw new Error('XLNC_CREDIT_TIP');
  const signer = await readLocalSigner(root);
  if (signer.address !== stack.deployer) throw new Error('XLNC_CREDIT_DEPLOYER');
  const file = join(dir, 'ledger.db');
  let ledger = new CustodyStore(file);
  try {
    const userId = ledger.openWalletSession(deriveSignerAddressSync(seed, '3'), hexlify(randomBytes(32))).userId;
    const description = `uid:${userId}`;
    const credits = [];
    let expected = 0n;
    let cursor = 0;
    for (const p of [r2r, r2c]) {
      const { logs } = await readAuthenticatedReceiptRange(
        (method, args) => provider.send(method, args),
        p.blockNumber,
        p.blockNumber,
        [depository],
        { chainId: CHAIN_ID },
      );
      const proof = logs.find(
        log =>
          log.transactionHash === p.txHash &&
          log.blockHash === p.hash &&
          log.transactionIndex === p.transactionIndex &&
          log.receiptProof?.receiptLogIndex === p.receiptLogIndex,
      )?.receiptProof;
      if (!proof) throw new Error('XLNC_CREDIT_MISSING_PROOF');
      const headers = await Promise.all(
        Array.from({ length: 1 + anchor.height - p.blockNumber }, async (_, index) => {
          const header: unknown = await provider.send('eth_getBlockByNumber', [
            toQuantity(p.blockNumber + index),
            false,
          ]);
          if (!isRecord(header)) throw new Error('XLNC_CREDIT_HEADER');
          return header;
        }),
      );
      const [header, ...descendants] = headers;
      if (!header) throw new Error('XLNC_CREDIT_HEADER');
      const evidence = { header, descendants, proof };
      const receipt = await verifyHankoBatchReceipt(context.observerState, evidence);
      const transfer = decodeVerifiedReserveTransfer(receipt, p.encodedBatch, context);
      if (
        receipt.issuer !== issuer ||
        receipt.batchHash !== p.batchHash ||
        transfer.kind !== p.stage ||
        transfer.tokenId !== 1 ||
        transfer.amountMinor !== (p.stage === 'r2r' ? 100_000n : 200_000n) ||
        receipt.nonce !== (p.stage === 'r2r' ? 2n : 3n)
      )
        throw new Error('XLNC_CREDIT_OPERATION');
      const eventKey = await receiveReservePayment(ledger, context, evidence, p.encodedBatch);
      ledger.close();
      ledger = new CustodyStore(file);
      if (
        ledger.unassignedDeposits().length !== 1 ||
        ledger.getBalanceAmount(userId, 1) !== expected ||
        ledger.incoming(userId, cursor).length !== 0
      )
        throw new Error('XLNC_CREDIT_PENDING');
      const digest = reserveAttributionDigest(receipt, description);
      const tag = { description, hanko: buildSingleSignerHanko(issuer, digest, signer.privateKey) };
      expected += transfer.amountMinor;
      for (let attempt = 0; attempt < 2; attempt++) {
        if (
          (await receiveReservePayment(ledger, context, evidence, p.encodedBatch, tag)) !== eventKey ||
          ledger.getBalanceAmount(userId, 1) !== expected ||
          ledger.unassignedDeposits().length !== 0
        )
          throw new Error('XLNC_CREDIT_REPLAY');
      }
      const incoming = ledger.incoming(userId, cursor);
      const row = incoming[0];
      if (
        incoming.length !== 1 ||
        !row?.credited ||
        row.eventKey !== eventKey ||
        row.rail !== p.stage ||
        row.amountMinor !== transfer.amountMinor ||
        row.tokenId !== 1 ||
        row.fromEntityId !== issuer ||
        row.creditSeq === null ||
        row.creditSeq <= cursor ||
        ledger.incoming(userId, row.creditSeq).length !== 0
      )
        throw new Error('XLNC_CREDIT_STREAM');
      cursor = row.creditSeq;
      credits.push({
        eventKey,
        rail: row.rail,
        creditSeq: cursor,
        txHash: p.txHash,
        amountMinor: row.amountMinor.toString(),
      });
    }
    const output = join(dir, 'credit.json');
    await writeFile(
      output,
      safeStringify({ chainId: CHAIN_ID, anchor, credits, balanceMinor: expected.toString(), capitalAuthorized: 0 }, 2),
      { mode: 0o600, flag: 'wx' },
    );
    console.log(`XLNC_RESERVE_CREDIT_VERIFIED:${output}`);
  } finally {
    ledger.close();
  }
}

if (import.meta.main) {
  const root = Bun.argv[2];
  if (Bun.argv.length !== 3 || !root)
    throw new Error('Usage: bun --no-env-file tools/xlnc/reserve-payments/credit.ts <dir>');
  const nodes = validatorProviders();
  try {
    await run(resolve(root), nodes);
  } finally {
    await Promise.all(nodes.map(provider => provider.destroy()));
  }
}
