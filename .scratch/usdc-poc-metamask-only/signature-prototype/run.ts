// Throwaway runner. Only the fixture's browser talks to this isolated Anvil chain.
import { strict as assert } from 'node:assert';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { verifyTypedData, Wallet } from 'ethers';
import { createJAdapter, type JAdapter } from '../../../core/jurisdiction/adapter';
import { confirmInMetaMask, prepareMetaMask } from '../approve-prototype/metamask';
import { accountCases, checkAccountVector } from './account';
import { batchCase, checkBatch, makeVector } from './vectors';

const [extensionPath] = process.argv.slice(2);
if (!extensionPath) throw Error('Usage: bun run.ts <verified MetaMask extension directory>');
const chainId = 31337;
const host = '127.0.0.1';
const dapp = `http://${host}:8080`;
const fixture = Wallet.createRandom();
const profile = await mkdtemp(join(tmpdir(), 'xln-hanko-metamask-'));
const portProbe = Bun.serve({ hostname: host, port: 0, fetch: () => new Response() });
const port = portProbe.port!;
portProbe.stop(true);
const rpc = `http://${host}:${port}`;
const rpcMethods = new Set(['eth_chainId', 'eth_getBlockByNumber', 'net_version', 'eth_getBalance',
  'eth_getTransactionCount', 'eth_getCode', 'eth_blockNumber', 'eth_call', 'eth_feeHistory', 'eth_gasPrice']);
const anvil = Bun.spawn(['anvil', '--host', host, '--port', String(port), '--chain-id', String(chainId),
  '--block-gas-limit', '60000000', '--silent'], { stdout: 'ignore' });

async function forwardRead(request: Request) {
  const body = await request.json() as { id: unknown; method: string };
  if (!rpcMethods.has(body.method)) {
    return Response.json({ jsonrpc: '2.0', id: body.id, error: { code: -32601, message: 'Read outside local probe' } });
  }
  return fetch(rpc, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
}

function serve(vectors: ReturnType<typeof makeVector>[]) {
  return Bun.serve({ hostname: host, port: 8080, routes: {
    '/': () => new Response(Bun.file(new URL('./index.html', import.meta.url)), { headers: { 'content-type': 'text/html' } }),
    '/rpc': { POST: forwardRead },
    '/vectors': () => Response.json({ chainId, signer: fixture.address,
      vectors: vectors.map(({ id, label, payload }) => ({ id, label, payload })) }),
  } });
}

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

async function requestSignatures(wallet: Awaited<ReturnType<typeof prepareMetaMask>>, vectors: ReturnType<typeof makeVector>[]) {
  const page = await wallet.context.newPage();
  await page.goto(dapp);
  await page.getByRole('button', { name: 'Connect local MetaMask account' }).click();
  try {
    await confirmInMetaMask(wallet, page.getByText('Local MetaMask account connected.').waitFor({ timeout: 15_000 }));
  } catch (error) {
    console.error('Browser status:', await page.getByRole('status').textContent());
    throw error;
  }
  const signatures = new Map<string, string>();
  for (const vector of vectors) {
    await page.getByRole('button', { name: vector.label }).click();
    const output = await confirmInMetaMask(wallet, page.locator(`#${vector.id}[data-state="signed"], #${vector.id}[data-state="rejected"]`)
      .textContent({ timeout: 15_000 }));
    assert(output && /^0x[0-9a-f]{130}$/i.test(output), `${vector.label}: ${output}`);
    assert.equal(verifyTypedData(vector.domain, vector.types, vector.message, output), fixture.address);
    signatures.set(vector.id, output);
  }
  return signatures;
}

let adapter: JAdapter | undefined;
let server: ReturnType<typeof serve> | undefined;
let wallet: Awaited<ReturnType<typeof prepareMetaMask>> | undefined;
try {
  await waitForAnvil();
  const deployer = Wallet.fromPhrase('test test test test test test test test test test test junk');
  adapter = await createJAdapter({ mode: 'rpc', chainId, rpcUrl: rpc, privateKey: deployer.privateKey });
  await adapter.deployStack();
  const batch = batchCase(adapter, chainId, fixture.address);
  const accounts = await accountCases(adapter, chainId, rpc, fixture);
  const vectors = [batch.vector, ...accounts.map(({ vector }) => vector)];
  server = serve(vectors);
  wallet = await prepareMetaMask(extensionPath, profile, fixture.mnemonic!.phrase);
  const signatures = await requestSignatures(wallet, vectors);
  const batchResult = await checkBatch(adapter, batch, signatures.get('batch')!);
  const accountResults = [];
  for (const current of accounts) accountResults.push(await checkAccountVector(current, signatures.get(current.vector.id)!, fixture));
  console.log(JSON.stringify({ chainId, metaMask: wallet.version, walletAddress: fixture.address,
    batch: batchResult, account: accountResults }, null, 2));
} finally {
  await wallet?.context.close();
  server?.stop(true);
  await adapter?.close();
  anvil.kill();
  await anvil.exited;
  await rm(profile, { recursive: true, force: true });
}
