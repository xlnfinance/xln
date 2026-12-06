// Local browser proof for the shared AccountFrameCertificate.
import { strict as assert } from 'node:assert';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JsonRpcProvider, Wallet } from 'ethers';
import type { JAdapter } from '../../../core/jurisdiction/adapter';

const [extension, mode] = process.argv.slice(2);
if (!extension || (mode !== undefined && mode !== '--wal')) {
  throw Error('Usage: bun run.ts <verified MetaMask extension directory> [--wal]');
}
const walRoot = mode === '--wal' ? await mkdtemp(join(tmpdir(), 'xln-ticket07-account-wal-')) : undefined;
if (walRoot) process.env['XLN_DB_PATH'] = join(walRoot, 'original');
const { createJAdapter } = await import('../../../core/jurisdiction/adapter');
const { prepareMetaMask } = await import('../approve-prototype/metamask');
const { connect, serve, sign } = await import('../batch-prototype/browser');
const { chainId } = await import('../batch-prototype/chain');
const { finishExchange, prepareExchange } = await import('./account');
const { prepareAccountWal } = await import('./wal');
const payer = Wallet.createRandom();
const profile = await mkdtemp(join(tmpdir(), 'xln-account-certificate-'));
const portProbe = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() });
const port = portProbe.port!;
portProbe.stop(true);
const rpc = `http://127.0.0.1:${port}`;
const provider = new JsonRpcProvider(rpc, chainId, { batchMaxCount: 1, cacheTimeout: -1 });
const anvil = Bun.spawn(['anvil', '--host', '127.0.0.1', '--port', String(port), '--chain-id', String(chainId),
  '--block-gas-limit', '60000000', '--silent'], { stdout: 'ignore' });

async function waitForAnvil() {
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      const reply = await fetch(rpc, { method: 'POST', headers: { 'content-type': 'application/json' },
        body: '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' });
      if (reply.ok && (await reply.json()).result === '0x7a69') return;
    } catch (error) { if (!(error instanceof TypeError)) throw error; }
    if (anvil.exitCode !== null) throw Error(`Local Anvil exited with ${anvil.exitCode}`);
    await Bun.sleep(50);
  }
  throw Error('Local Anvil did not start');
}

let adapter: JAdapter | undefined;
let wallet: Awaited<ReturnType<typeof prepareMetaMask>> | undefined;
let site: ReturnType<typeof serve> | undefined;
try {
  await waitForAnvil();
  const deployer = Wallet.fromPhrase('test test test test test test test test test test test junk');
  adapter = await createJAdapter({ mode: 'rpc', chainId, rpcUrl: rpc, privateKey: deployer.privateKey });
  await adapter.deployStack();
  const probe = walRoot ? await prepareAccountWal(adapter, payer, walRoot) : await prepareExchange(adapter, rpc, payer).then(exchange => ({
    vectors: exchange.vectors,
    finish: (signatures: [string, string]) => finishExchange(exchange, signatures, payer),
  }));
  site = serve(provider, payer.address, [...probe.vectors]);
  wallet = await prepareMetaMask(extension, profile, payer.mnemonic!.phrase);
  const page = await connect(wallet);
  const proposal = await sign(wallet, page, probe.vectors[0], payer.address);
  const ack = await sign(wallet, page, probe.vectors[1], payer.address);
  if (walRoot) await wallet.context.close();
  const result = await probe.finish([proposal, ack]);
  assert.equal(site.published.length, 0, 'Account signatures must not publish EVM transactions');
  console.log(JSON.stringify({ chainId, metaMask: wallet.version, walletAddress: payer.address,
    onChainPublications: site.published.length, walRoot, ...result }, null, 2));
} finally {
  try { await wallet?.context.close(); }
  finally {
    site?.server.stop(true);
    await adapter?.close();
    provider.destroy();
    anvil.kill();
    await anvil.exited;
    await rm(profile, { recursive: true, force: true });
  }
}
