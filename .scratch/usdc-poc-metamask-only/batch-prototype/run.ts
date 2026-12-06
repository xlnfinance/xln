// Verify the canonical Depository and MetaMask batch signature on Anvil.
import { strict as assert } from 'node:assert';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JsonRpcProvider, Transaction, Wallet, getBytes } from 'ethers';
import type { JAdapter } from '../../../core/jurisdiction/adapter';
import type { ExpectedCall } from './browser';

const [extensionPath] = process.argv.slice(2);
if (!extensionPath) throw Error('Usage: bun run.ts <verified MetaMask extension directory>');
const walRoot = await mkdtemp(join(tmpdir(), 'xln-ticket07-e2r-wal-'));
process.env['XLN_DB_PATH'] = join(walRoot, 'db');
const { createJAdapter } = await import('../../../core/jurisdiction/adapter');
const { verifyHankoForHash } = await import('../../../core/hanko/signing');
const { connect, localOrigin, serve, sign, submit } = await import('./browser');
const { buildE2R, chainId, depositAmount, encodeDeposit, entityNonce, provision, requireRevert, verifyDepositSignature } = await import('./chain');
const { prepareMetaMask } = await import('../approve-prototype/metamask');
const { wrapHanko } = await import('../signature-prototype/vectors');
const { sealE2RAttempt } = await import('./wal');
const { connectPreparedE2R, trackAnvilSends } = await import('./restart');
const payer = Wallet.createRandom();
const profile = await mkdtemp(`${tmpdir().replace(/\/$/, '')}/xln-batch-metamask-`);
const portProbe = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() });
const port = portProbe.port!;
portProbe.stop(true);
const anvilRpc = `http://127.0.0.1:${port}`;
const upstream = trackAnvilSends(anvilRpc);
const rpc = upstream.rpc;
const provider = new JsonRpcProvider(rpc, chainId, { batchMaxCount: 1, cacheTimeout: -1 });
const anvil = Bun.spawn(['anvil', '--host', '127.0.0.1', '--port', String(port), '--chain-id', String(chainId),
  '--block-gas-limit', '60000000', '--silent'], { stdout: 'ignore' });

async function waitForAnvil() {
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      const reply = await fetch(anvilRpc, { method: 'POST', headers: { 'content-type': 'application/json' },
        body: '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' });
      if (reply.ok && (await reply.json()).result === '0x7a69') return;
    } catch (error) { if (!(error instanceof TypeError)) throw error; }
    if (anvil.exitCode !== null) throw Error(`Local Anvil exited with ${anvil.exitCode}`);
    await Bun.sleep(50);
  }
  throw Error('Local Anvil did not start');
}

function verifyReceipt(config: Awaited<ReturnType<typeof provision>>, scenario: ReturnType<typeof buildE2R>, receipt: NonNullable<Awaited<ReturnType<typeof provider.waitForTransaction>>>) {
  assert.equal(receipt.status, 1);
  assert.equal(receipt.from, payer.address);
  assert.equal(receipt.to, config.depositoryAddress);
  const [event, duplicate] = receipt.logs.filter(log => log.address.toLowerCase() === config.depositoryAddress.toLowerCase())
    .map(log => config.depository.interface.parseLog(log)).filter(log => log?.name === 'HankoBatchProcessed');
  assert(event && !duplicate);
  assert.equal(event.args['entityId'], scenario.entity);
  assert.equal(event.args['batchHash'], scenario.digest);
  assert.equal(event.args['nonce'], entityNonce);
}

async function verifyGatewayRetry(txHash: string) {
  const published = await provider.getTransaction(txHash);
  assert(published);
  const raw = Transaction.from(published).serialized;
  const reply = await fetch(`${localOrigin}/rpc`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_sendRawTransaction', params: [raw] }) });
  assert(reply.ok);
  assert.deepEqual(await reply.json(), { jsonrpc: '2.0', id: 1, result: txHash });
}

let site: ReturnType<typeof serve> | undefined;
let wallet: Awaited<ReturnType<typeof prepareMetaMask>> | undefined;
let adapter: JAdapter | undefined;
try {
  await waitForAnvil();
  const deployer = Wallet.fromPhrase('test test test test test test test test test test test junk');
  adapter = await createJAdapter({ mode: 'rpc', chainId, rpcUrl: rpc, privateKey: deployer.privateKey, evmFeeCeilingWei: '0' });
  await adapter.deployStack();
  const config = await provision(adapter, payer.address);
  const standard = buildE2R(config, payer.address, 1n);
  const weighted = buildE2R(config, payer.address, 2n);
  assert.notEqual(standard.entity, weighted.entity);
  site = serve(provider, payer.address, [standard.vector, weighted.vector]);
  wallet = await prepareMetaMask(extensionPath, profile, payer.mnemonic!.phrase);
  const page = await connect(wallet);
  const approve: ExpectedCall = { to: config.usdc.address, gas: 100_000,
    data: config.token.interface.encodeFunctionData('approve', [config.depositoryAddress, depositAmount]) };
  site.expectedCalls.set(0, { ...approve, publish: raw => provider.send('eth_sendRawTransaction', [raw]) });
  const approveHash = await submit(wallet, page, approve, 0, payer.address);
  assert.equal((await provider.waitForTransaction(approveHash, 1, 5000))?.status, 1);
  assert.equal(await config.token.allowance(payer.address, config.depositoryAddress), depositAmount);
  const standardSignature = await sign(wallet, page, standard.vector, payer.address);
  const weightedSignature = await sign(wallet, page, weighted.vector, payer.address);
  const standardProof = await verifyDepositSignature(standard, standardSignature);
  const weightedProof = await verifyDepositSignature(weighted, weightedSignature);

  const depositoryReader = config.depository.connect(provider);
  const callBatch = (encoded: string, proof: string, nonce = entityNonce) =>
    depositoryReader.processBatch.staticCall(encoded, proof, nonce, { from: payer.address });
  await callBatch(weighted.encoded, weightedProof);
  // Both Entities share one EOA. A valid Hanko over the exact digest is insufficient
  // when its certified Entity differs from the Entity encoded in the batch.
  const wrongEntityProof = wrapHanko(standard.entity, weightedSignature);
  assert((await verifyHankoForHash(wrongEntityProof, weighted.digest, standard.entity)).valid);
  await requireRevert(callBatch(weighted.encoded, wrongEntityProof), 'E4');
  await requireRevert(callBatch(weighted.encoded, wrapHanko(weighted.entity, standardSignature, 2n)), 'E4');
  await requireRevert(callBatch(encodeDeposit(standard.entity, config.usdc, depositAmount - 1n), standardProof), 'E4');
  await requireRevert(callBatch(standard.encoded, standardProof, 2n), 'E4');
  assert.equal(await adapter.getReserves(standard.entity, config.usdc.tokenId), 0n);
  assert.equal(await adapter.getReserves(weighted.entity, config.usdc.tokenId), 0n);
  assert.equal(await adapter.getEntityNonce(standard.entity), 0n);

  const batchCall: ExpectedCall = { to: config.depositoryAddress, gas: 600_000,
    data: config.depository.interface.encodeFunctionData('processBatch', [standard.encoded, standardProof, entityNonce]) };
  assert.equal(batchCall.data.slice(0, 10), '0x7a4ef025');
  const upstreamWires = upstream.rawTransactions;
  upstreamWires.length = 0;
  const sealed = await sealE2RAttempt(adapter, payer, rpc, config.usdc);
  const e2r = connectPreparedE2R(walRoot, provider, {
    payer: payer.address, nonce: 1, chainId, call: batchCall, checkpoint: sealed.height, attemptId: sealed.attemptId,
  }, upstreamWires);
  site.expectedCalls.set(1, { ...batchCall, publish: e2r.publish });
  const txHash = await submit(wallet, page, batchCall, 1, payer.address);
  const receipt = await provider.waitForTransaction(txHash, 1, 5000);
  assert(receipt);
  verifyReceipt(config, standard, receipt);
  await verifyGatewayRetry(txHash);
  assert.equal(upstreamWires.length, 1);
  await requireRevert(callBatch(standard.encoded, standardProof), 'E2');
  const confirmedNonce = await adapter.getEntityNonce(standard.entity);
  const confirmedReserve = await adapter.getReserves(standard.entity, config.usdc.tokenId);
  assert.equal(confirmedNonce, entityNonce);
  assert.equal(confirmedReserve, depositAmount);
  assert.equal(await adapter.getEntityNonce(weighted.entity), 0n);
  assert.equal(await adapter.getReserves(weighted.entity, config.usdc.tokenId), 0n);
  assert.equal(await config.token.balanceOf(payer.address), 0n);
  assert.equal(await provider.getTransactionCount(payer.address), 2);
  assert.deepEqual(site.published, [approveHash, txHash]);
  const restart = e2r.evidence();
  assert(restart && restart.committed.prepared.hash === txHash);
  console.log(JSON.stringify({ chainId, metaMask: wallet.version, depositoryAddress: config.depositoryAddress,
    selector: batchCall.data.slice(0, 10), ...config.review, token: { address: config.usdc.address, id: config.usdc.tokenId },
    approveHash, walRoot, restart, upstreamE2RSends: upstreamWires.length, exactWireRetry: true,
    deposit: { txHash, blockNumber: receipt.blockNumber, digest: standard.digest,
      reserveAtomic: confirmedReserve.toString(), entityNonce: confirmedNonce.toString(), hankoBytes: getBytes(standardProof).length,
      gasUsed: receipt.gasUsed.toString() }, weightedEntityStaticAccepted: true, weightedDigest: weighted.digest,
    rejected: { wrongEntityProof: 'E4', changedEntity: 'E4', changedBatch: 'E4', changedNonce: 'E4', consumedNonce: 'E2' } }, null, 2));
} finally {
  try { await wallet?.context.close(); }
  finally {
    site?.server.stop(true);
    try { await adapter?.close(); }
    finally {
      provider.destroy();
      upstream.server.stop(true);
      anvil.kill();
      await anvil.exited;
      await rm(profile, { recursive: true, force: true });
    }
  }
}
