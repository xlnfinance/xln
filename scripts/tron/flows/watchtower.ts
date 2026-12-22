import { strict as assert } from 'node:assert';
import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { Wallet, ZeroHash } from 'ethers';
import { TronWeb } from 'tronweb';

import { createJAdapter, createXlnJsonRpcProvider, type JAdapter } from '../../../core/jurisdiction/adapter';
import { computeAccountKey } from '../../../core/jurisdiction/adapter/events/contract-codec';
import { createEmptyBatch, type JBatch } from '../../../core/jurisdiction/machine/batch';
import { buildSingleSignerHanko, prepareSignedBatch } from '../../../core/hanko/batch';
import { safeStringify } from '../../../core/protocol/serialization';
import {
  startStandaloneWatchtowerServer,
  type StandaloneWatchtowerServer,
} from '../../../core/node/watchtower/standalone-server';
import {
  APPOINTMENT_SEQUENCE,
  buildDrillAppointment,
  deriveDrillParties,
  disputeProofHash,
  drillProofBody,
  DISPUTE_NONCE,
  FINAL_NONCE,
  LAST_RESORT_WINDOW_SECONDS,
  ownerAuthorizationHanko,
  proofBodyHash,
  proofBodyStruct,
  WATCH_SEED,
  type DrillParty,
} from './watchtower-appointment';
import { buildWatchtowerEvidence, NATIVE_WATCHTOWER_FILES, assertWatchtowerEvidence } from '../../../core/scripts/release/native-watchtower-evidence';
import { assertAccountNeverActivated, chainSeconds, normalizeTronTxid, readSolidifiedTransaction } from './watchtower-evidence';
import { assertSyntheticRecipient, loadVerifiedStand, STAND_KEY } from './watchtower-stand-guard';
import { fundWatchedReserve, RESERVE, TOKEN_ID } from './watchtower-funding';

// Native TVM watchtower drill: a stale dispute against an offline wallet on the real local java-tron
// ledger, countered by the production standalone tower (TronSigner, real clock, tower restart in the
// middle). Needs a fresh stand path that already ran `--deploy-graph`. `--restore` re-checks the
// persisted chain state and tower store after a node restart. The stand key is a public disposable
// fixture signer; the drill identities are synthetic and hold nothing outside this ledger.
const data = resolve(process.env['XLN_TRON_STAND_PATH'] ?? '');
assert(process.env['XLN_TRON_STAND_PATH'], 'NATIVE_WATCHTOWER_STAND_PATH_REQUIRED');
const restore = process.argv.includes('--restore');
const dir = `${data}/watchtower`;
const evidencePath = `${data}/${NATIVE_WATCHTOWER_FILES.drill}`;
const restorePath = `${data}/${NATIVE_WATCHTOWER_FILES.restore}`;
// The candidate under test; the gate cross-checks this against the SHA it certifies.
const gitHead = Bun.spawnSync(['git', 'rev-parse', 'HEAD'], { cwd: resolve(import.meta.dir, '../../..') }).stdout.toString().trim();
const towerDb = `${dir}/tower.level`;
const COLLATERAL = 300n;
const FINALIZED_NONCE = 1n << 40n;

// Proven before any funding, signing or file creation: see watchtower-stand-guard.ts.
const stand = await loadVerifiedStand(data);
const { rpc, fullHost, solidityHost } = stand;
const parties = deriveDrillParties();
const { watched, counterparty } = parties;
const accountKey = computeAccountKey(watched.entityId, counterparty.entityId);

const waitFor = async <T>(label: string, ms: number, read: () => Promise<T | null>): Promise<T> => {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (value !== null) return value;
    if (Date.now() >= deadline) throw new Error(`NATIVE_WATCHTOWER_TIMEOUT:${label}`);
    await Bun.sleep(250);
  }
};

const startTower = (): StandaloneWatchtowerServer =>
  startStandaloneWatchtowerServer({
    host: '127.0.0.1',
    port: 0,
    towerId: 'native-tvm-drill',
    dbPath: towerDb,
    towerPrivateKey: parties.towerKey,
    maxStoredBytesPerLookupKey: 64 * 1024,
    enableOperatorApi: true,
    enableLastResortAgent: true,
    sweepIntervalMs: 1_000,
    allowedRpcUrls: [rpc],
  });

const relay = async (adapter: JAdapter, party: DrillParty, batch: JBatch): Promise<void> => {
  const nonce = await adapter.getEntityNonce(party.entityId);
  const signed = prepareSignedBatch(batch, party.entityId, party.privateKey, BigInt(adapter.chainId), adapter.addresses.depository, nonce);
  await adapter.processBatch(party.entityId, signed.encodedBatch, signed.hankoData, signed.nextNonce);
};

/** The tower answers disputes from one wallet and pays for reveals from another. The reveal flow runs later on this stand. */
const fundTower = async (): Promise<void> => {
  const tronWeb = new TronWeb({ fullHost, solidityNode: solidityHost, privateKey: STAND_KEY });
  const parameters = await tronWeb.trx.getChainParameters();
  const limit = parameters.find(item => item.key === 'getMaxFeeLimit')?.value;
  assert(Number.isSafeInteger(limit) && Number(limit) > 0, 'NATIVE_WATCHTOWER_FEE_LIMIT_MISSING');
  process.env['TRON_FEE_LIMIT'] = String(limit);
  for (const address of [parties.towerAddress, parties.revealWalletAddress]) {
    const base58 = TronWeb.address.fromHex(`41${address.slice(2)}`);
    assertSyntheticRecipient('tower-funding', `0x${TronWeb.address.toHex(base58).slice(2)}`, [address]);
    const sent = await tronWeb.trx.sendTransaction(base58, 2_000_000_000_000);
    assert(sent.result === true, 'NATIVE_WATCHTOWER_TOWER_FUNDING_FAILED');
    await waitFor('tower-funded', 30_000, async () => {
      const account = await fetch(`${solidityHost}/walletsolidity/getaccount`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: safeStringify({ address: `41${address.slice(2)}` }),
      }).then(response => response.json() as Promise<Record<string, unknown>>);
      return Object.keys(account).length > 0 ? true : null;
    });
  }
};

const openAdapter = (): Promise<JAdapter> =>
  createJAdapter({
    mode: 'tron',
    chainId: stand.chainId,
    rpcUrl: rpc,
    tronFullHost: fullHost,
    tronSolidityHost: solidityHost,
    privateKey: STAND_KEY,
    fromReplica: { contracts: stand.contracts, entityRegistryDeploymentBlock: stand.entityRegistryDeploymentBlock },
  });

const setupStaleDispute = async (adapter: JAdapter): Promise<{ finalBodyHash: string; ownerHanko: string; finalSig: string }> => {
  const depository = adapter.addresses.depository;
  await fundWatchedReserve(adapter, stand);
  const collateral = createEmptyBatch();
  collateral.reserveToCollateral.push({
    tokenId: TOKEN_ID,
    receivingEntity: watched.entityId,
    pairs: [{ entity: counterparty.entityId, amount: COLLATERAL }],
  });
  await relay(adapter, watched, collateral);
  // The stale state pays the attacker 200; the latest signed state restores the owner's full 300.
  const stale = drillProofBody([-200n], BigInt(TOKEN_ID));
  const staleHash = proofBodyHash(stale);
  const staleSig = buildSingleSignerHanko(
    watched.entityId,
    disputeProofHash({ chainId: adapter.chainId, depository, accountKey, nonce: DISPUTE_NONCE, proposerIsLeft: true, bodyHash: staleHash }),
    watched.privateKey,
  );
  const start = createEmptyBatch();
  start.disputeStarts.push({
    counterentity: watched.entityId,
    nonce: DISPUTE_NONCE,
    proposerIsLeft: true,
    proofbodyHash: staleHash,
    initialProofbody: proofBodyStruct(stale),
    watchSeed: WATCH_SEED,
    sig: staleSig,
    starterInitialArguments: '0x',
    starterCounterArguments: '0x',
    starterCounterProofCommitment: ZeroHash,
  });
  await relay(adapter, counterparty, start);
  const final = drillProofBody([0n], BigInt(TOKEN_ID));
  const finalBodyHash = proofBodyHash(final);
  const finalSig = buildSingleSignerHanko(
    counterparty.entityId,
    disputeProofHash({ chainId: adapter.chainId, depository, accountKey, nonce: FINAL_NONCE, proposerIsLeft: false, bodyHash: finalBodyHash }),
    counterparty.privateKey,
  );
  const authorization = await adapter.depository.computeWatchtowerCounterDisputeHash(
    new Wallet(parties.towerKey).address,
    watched.entityId,
    counterparty.entityId,
    BigInt(FINAL_NONCE),
    finalBodyHash,
    BigInt(LAST_RESORT_WINDOW_SECONDS),
    BigInt(APPOINTMENT_SEQUENCE),
  );
  return { finalBodyHash, ownerHanko: ownerAuthorizationHanko(parties, authorization), finalSig };
};

const readChainState = async (adapter: JAdapter) => {
  const account = await adapter.depository._accounts(accountKey);
  return {
    nonce: BigInt(account.nonce),
    disputeHash: String(account.disputeHash),
    watchedReserve: await adapter.getReserves(watched.entityId, TOKEN_ID),
    counterpartyReserve: await adapter.getReserves(counterparty.entityId, TOKEN_ID),
    collateral: await adapter.getCollateral(watched.entityId, counterparty.entityId, TOKEN_ID),
  };
};

const assertFinalized = (state: Awaited<ReturnType<typeof readChainState>>): void => {
  assert.equal(state.nonce, FINALIZED_NONCE, 'NATIVE_WATCHTOWER_ACCOUNT_NOT_FINALIZED');
  assert.equal(state.disputeHash, ZeroHash, 'NATIVE_WATCHTOWER_DISPUTE_STILL_OPEN');
  assert.equal(state.collateral, 0n, 'NATIVE_WATCHTOWER_COLLATERAL_REMAINS');
  assert.equal(state.watchedReserve, RESERVE, 'NATIVE_WATCHTOWER_OWNER_NOT_MADE_WHOLE');
  assert.equal(state.counterpartyReserve, 0n, 'NATIVE_WATCHTOWER_ATTACKER_PAID');
};

const submittedHashes = async (server: StandaloneWatchtowerServer, lookupKey: string, count: number): Promise<string[]> =>
  waitFor(`tower-submissions:${count}`, 90_000, async () => {
    const receipts = await server.store.listActionReceipts(lookupKey);
    const errors = receipts.filter(receipt => receipt.status === 'error');
    assert.deepEqual(errors, [], `NATIVE_WATCHTOWER_TOWER_ERROR:${safeStringify(errors)}`);
    const sent = receipts.filter(receipt => receipt.status === 'submitted');
    return sent.length >= count ? sent.map(receipt => String(receipt.txHash)) : null;
  });

const verifyAll = (hashes: readonly string[]) => Promise.all(hashes.map(hash =>
  waitFor(`solidified:${hash}`, 60_000, () => readSolidifiedTransaction(solidityHost, hash).catch((error: unknown) => {
    // Only solidification lag is retried; a FAILED or malformed receipt must surface immediately.
    if (String(error).includes('NATIVE_WATCHTOWER_RECEIPT_MISSING')) return null;
    throw error;
  }))));

const runDrill = async (adapter: JAdapter): Promise<void> => {
  assert.equal(await Bun.file(evidencePath).exists(), false, 'NATIVE_WATCHTOWER_ALREADY_RAN:use_a_fresh_stand_path');
  process.env['XLN_WATCHTOWER_TRON_CHAIN_IDS'] = String(stand.chainId);
  process.env['XLN_WATCHTOWER_TRON_FULL_HOST'] = fullHost;
  process.env['XLN_WATCHTOWER_TRON_SOLIDITY_HOST'] = solidityHost;
  const setup = await setupStaleDispute(adapter);
  await fundTower();
  const { appointment, lookupKey } = await buildDrillAppointment({
    chainId: stand.chainId,
    rpcUrl: rpc,
    depository: adapter.addresses.depository,
    parties,
    finalBody: drillProofBody([0n], BigInt(TOKEN_ID)),
    finalSignature: setup.finalSig,
    ownerAuthorizationHanko: setup.ownerHanko,
    runtimeSeed: 'native-tvm-watchtower-drill',
  });
  let tower = startTower();
  const upload = await fetch(`http://127.0.0.1:${tower.server.port}/api/tower/appointment`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: safeStringify(appointment),
  });
  assert(upload.ok, `NATIVE_WATCHTOWER_APPOINTMENT_REJECTED:${upload.status}`);
  const provider = createXlnJsonRpcProvider(rpc, stand.chainId);
  const latest = async (): Promise<bigint> =>
    chainSeconds(((await provider.send('eth_getBlockByNumber', ['latest', false])) as { timestamp: string }).timestamp);
  const timeout = (await adapter.getAccountInfo(watched.entityId, counterparty.entityId)).disputeTimeout;
  assert(timeout > 0n, 'NATIVE_WATCHTOWER_DISPUTE_NOT_OPEN');
  const until = (target: bigint) => waitFor(`clock:${target}`, 120_000, async () => ((await latest()) >= target ? true : null));
  await until(timeout - BigInt(LAST_RESORT_WINDOW_SECONDS));
  await submittedHashes(tower, lookupKey, 1);
  // Kill the tower between the lock and the execution: the reopened store must finish the defence.
  await tower.close();
  tower = startTower();
  await until(timeout);
  const hashes = await submittedHashes(tower, lookupKey, 2);
  const state = await waitFor('finalized', 60_000, async () => {
    const read = await readChainState(adapter);
    return read.nonce === FINALIZED_NONCE ? read : null;
  });
  assertFinalized(state);
  const receipts = await verifyAll(hashes);
  await assertAccountNeverActivated(solidityHost, `41${watched.address.slice(2)}`);
  const evidence = buildWatchtowerEvidence({ phase: 'drill', gitHead, chainId: stand.chainId, accountKey, lookupKey, receipts, state });
  assertWatchtowerEvidence(evidence, { phase: 'drill', gitHead });
  await Bun.write(evidencePath, safeStringify(evidence, 2));
  console.log('NATIVE_WATCHTOWER_VERIFIED', safeStringify({ chainId: stand.chainId, hashes, receipts, state }));
  await tower.close();
  await provider.destroy();
};

const runRestore = async (adapter: JAdapter): Promise<void> => {
  assert.equal(await Bun.file(restorePath).exists(), false, 'NATIVE_WATCHTOWER_RESTORE_ALREADY_RAN');
  const saved = assertWatchtowerEvidence(await Bun.file(evidencePath).json(), { phase: 'drill', gitHead });
  assert.equal(saved.chainId, stand.chainId, 'NATIVE_WATCHTOWER_RESTORE_CHAIN_MISMATCH');
  assertFinalized(await readChainState(adapter));
  const tower = startTower();
  try {
    const submitted = async () =>
      (await tower.store.listActionReceipts(saved.lookupKey)).filter(receipt => receipt.status === 'submitted').map(receipt => normalizeTronTxid(String(receipt.txHash)));
    const before = await submitted();
    assert.deepEqual(before, saved.submitted.map(receipt => receipt.txid), 'NATIVE_WATCHTOWER_RECEIPTS_NOT_RECOVERED');
    await Bun.sleep(4_000); // several production sweeps: a finalized account must not be defended again
    assert.deepEqual(await submitted(), before, 'NATIVE_WATCHTOWER_RESUBMITTED_AFTER_RESTORE');
    const receipts = await verifyAll(before);
    const state = await readChainState(adapter);
    assertFinalized(state);
    const evidence = buildWatchtowerEvidence({ phase: 'restore', gitHead, chainId: stand.chainId, accountKey, lookupKey: saved.lookupKey, receipts, state });
    assertWatchtowerEvidence(evidence, { phase: 'restore', gitHead });
    await Bun.write(restorePath, safeStringify(evidence, 2));
    console.log('NATIVE_WATCHTOWER_RESTORED', safeStringify({ hashes: before, receipts }));
  } finally {
    await tower.close();
  }
};

await mkdir(dir, { recursive: true });
const adapter = await openAdapter();
try {
  await (restore ? runRestore(adapter) : runDrill(adapter));
} finally {
  await adapter.close();
}
