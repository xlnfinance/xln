// Throwaway prototype runner. All broadcasts go to an isolated local Anvil.
import { strict as assert } from 'node:assert';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { JsonRpcProvider, NonceManager, Wallet, parseEther } from 'ethers';
import { chromium, type Page } from 'playwright';
import { createJAdapter } from '../../../core/jurisdiction/adapter';
import { ERC20Mock__factory } from '../../../jurisdictions/typechain-types';
import type { Cut, ProbeConfig, ProbeEvent } from './gateway';
import { confirmInMetaMask, prepareMetaMask } from './metamask';

const url = 'http://127.0.0.1:8080';
const chainId = 31337;
const root = await mkdtemp(join(tmpdir(), 'xln-approve-prototype-'));
const [mode, extensionPath] = process.argv.slice(2);
if ((mode && mode !== '--metamask') || (mode === '--metamask' && !extensionPath)) {
  throw Error('Usage: bun run.ts [--metamask <verified extension directory>]');
}
const fixture = Wallet.createRandom();
const payer = fixture.address.toLowerCase();
const portProbe = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() });
const rpcPort = portProbe.port!;
portProbe.stop(true);
const rpc = `http://127.0.0.1:${rpcPort}`;
const upstream = new JsonRpcProvider(rpc, chainId, { cacheTimeout: -1, batchMaxCount: 1 });
const trace: Array<Omit<ProbeEvent, 'raw'> & { cut: Cut }> = [];

const anvil = Bun.spawn(['anvil', '--host', '127.0.0.1', '--port', String(rpcPort), '--chain-id', String(chainId),
  '--block-gas-limit', '60000000', '--silent'], { stdout: 'ignore' });
const children: Array<ReturnType<typeof startGateway>> = [];

async function until<T>(label: string, read: () => T | Promise<T>): Promise<NonNullable<T>> {
  const end = Date.now() + 12_000;
  while (Date.now() < end) {
    const value = await read();
    if (value) return value;
    await Bun.sleep(50);
  }
  throw Error(`Timed out waiting for ${label}`);
}

async function deploy(): Promise<Omit<ProbeConfig, 'cut'>> {
  await until('Anvil listening', async () => {
    try { return (await fetch(rpc, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' })).ok; }
    catch (error) { if (!(error instanceof TypeError)) throw error; return false; }
  });
  const genesis = Wallet.fromPhrase('test test test test test test test test test test test junk');
  const deployer = new NonceManager(genesis.connect(upstream));
  const adapter = await createJAdapter({ mode: 'rpc', chainId, rpcUrl: rpc, privateKey: genesis.privateKey });
  try {
    await adapter.deployStack();
    const registered = (await adapter.getTokenRegistry()).find(token => token.symbol === 'USDC' && token.decimals === 6);
    assert(registered, 'The local XLN stack must register six-decimal USDC.');
    const token = ERC20Mock__factory.connect(registered.address, deployer);
    await (await token.transfer(payer, 1_000_000n)).wait();
    await (await deployer.sendTransaction({ to: payer, value: parseEther('0.1') })).wait();
    return {
      jurisdiction: { name: 'XLN Approval Anvil', chainId, ticker: 'USDC', rpcs: [rpc], blockTimeMs: 1000,
        contracts: adapter.addresses, entityProviderDeploymentBlock: adapter.entityProviderDeploymentBlock },
      payer, token: registered.address.toLowerCase(), spender: adapter.addresses.depository.toLowerCase(), nonce: 0,
    };
  } finally {
    await adapter.close();
  }
}

function startGateway(config: Omit<ProbeConfig, 'cut'>, cut: Cut) {
  const events: ProbeEvent[] = [];
  const child = Bun.spawn([process.execPath, join(import.meta.dir, 'gateway.ts')], {
    env: { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR, XLN_DB_PATH: join(root, 'db'), XLN_RDB_ROOT: root,
      XLN_APPROVE_PROBE_CONFIG: JSON.stringify({ ...config, cut }) },
    stdout: 'ignore', stderr: 'inherit',
    ipc(message: ProbeEvent) {
      events.push(message);
      const { raw, ...display } = message;
      trace.push({ cut, ...display });
    },
  });
  return {
    async at(phase: string) {
      return await until(`${cut}:${phase}`, () => {
        if (child.exitCode !== null) throw Error(`Gateway ${cut} exited (${child.exitCode}).`);
        return events.find(event => event.phase === phase);
      });
    },
    async stop() { child.kill('SIGKILL'); await child.exited; },
  };
}

async function open(config: Omit<ProbeConfig, 'cut'>, cut: Cut) {
  const gateway = startGateway(config, cut);
  children.push(gateway);
  await gateway.at('listening');
  return gateway;
}

async function injectTestProvider(page: Page): Promise<void> {
  await page.addScriptTag({ path: join(import.meta.dir, '../../../node_modules/ethers/dist/ethers.umd.min.js') });
  await page.evaluate(({ key, chainId }) => {
    const wallet = new globalThis.ethers.Wallet(key);
    Object.defineProperty(window, 'ethereum', { value: {
      async request({ method, params }) {
        if (method === 'eth_requestAccounts') return [wallet.address];
        if (method === 'eth_chainId') return `0x${chainId.toString(16)}`;
        if (method !== 'eth_sendTransaction') throw Object.assign(Error(`Unsupported method ${method}`), { code: 4200 });
        const tx = params[0];
        if (tx.from.toLowerCase() !== wallet.address.toLowerCase()) throw Error('Wrong test wallet');
        const raw = await wallet.signTransaction({ chainId, type: 2, to: tx.to, data: tx.data,
          nonce: Number(BigInt(tx.nonce)), gasLimit: BigInt(tx.gas), value: BigInt(tx.value),
          maxFeePerGas: 3_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n });
        const reply = await fetch('/rpc', { method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_sendRawTransaction', params: [raw] }) });
        const result = await reply.json();
        if (result.error) throw Error(result.error.message);
        return result.result;
      },
    } });
  }, { key: fixture.privateKey, chainId });
}

const resubmit = (raw: string) => fetch(`${url}/rpc`, {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_sendRawTransaction', params: [raw] }),
}).then(reply => reply.json());

const accountNonce = () => upstream.getTransactionCount(payer, 'latest');
let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
let wallet: Awaited<ReturnType<typeof prepareMetaMask>> | undefined;
try {
  const config = await deploy();
  const first = await open(config, 'before-commit');
  const page = extensionPath
    ? await (wallet = await prepareMetaMask(extensionPath, join(root, 'chrome'), fixture.mnemonic!.phrase)).context.newPage()
    : await (browser = await chromium.launch({ channel: 'chromium', headless: true })).newPage();
  const faults: string[] = [];
  page.on('pageerror', error => faults.push(error.message));
  await page.goto(url);
  if (!wallet) await injectTestProvider(page);
  try {
    await page.getByRole('button', { name: 'Connect test wallet' }).click();
    const connected = page.getByText('Local test wallet connected.').waitFor({ timeout: 12_000 });
    if (wallet) await confirmInMetaMask(wallet, connected);
    else await connected;
    await page.getByRole('button', { name: 'Approve 1 test USDC' }).click();
    const beforeCommit = first.at('before-commit');
    if (wallet) await confirmInMetaMask(wallet, beforeCommit);
    else await beforeCommit;
  } catch (error) {
    console.error('Browser status:', await page.getByRole('status').textContent());
    throw error;
  }
  const { raw, hash } = await first.at('ingress');
  assert(raw && hash);
  await first.stop();
  assert.equal(await accountNonce(), 0);

  const second = await open(config, 'after-commit');
  const status = await (await fetch(`${url}/status`)).json() as { hash: string | null };
  assert.equal(status.hash, null);
  const afterCommit = resubmit(raw).catch(error => error);
  await second.at('after-commit');
  const committed = await second.at('committed');
  assert.equal(committed.hash, hash);
  await second.stop();
  assert(await afterCommit instanceof Error);
  assert.equal(await accountNonce(), 0);

  const third = await open(config, 'after-upstream');
  assert.equal((await third.at('restored')).raw, raw);
  assert.equal((await third.at('upstream-accepted')).hash, hash);
  await third.at('after-upstream');
  await third.stop();
  assert.equal(trace.some(event => event.cut === 'after-upstream' && event.phase === 'ingress'), false);

  const last = await open(config, 'none');
  assert.equal((await last.at('restored')).raw, raw);
  await last.at('known');
  assert.equal((await resubmit(raw) as { result: string }).result, hash);
  assert.equal((await upstream.getTransactionReceipt(hash))?.status, 1);
  assert.equal(await accountNonce(), 1);
  const token = ERC20Mock__factory.connect(config.token, upstream);
  assert.equal(await token.allowance(payer, config.spender), 1_000_000n);
  assert.equal(await token.balanceOf(payer), 1_000_000n);
  assert.equal(trace.filter(event => event.phase === 'upstream-send').length, 1);
  await page.reload();
  await page.getByText(hash, { exact: true }).waitFor({ timeout: 5000 });
  assert.deepEqual(faults, []);
  const browserSession = await page.context().newCDPSession(page);
  const browserVersion = (await browserSession.send('Browser.getVersion')).product;
  await browserSession.detach();
  console.log(JSON.stringify({ chainId, browser: browserVersion, metamask: wallet?.version ?? null, hash, committedHeight: committed.height,
    totalUpstreamSends: 1, upstreamSendsBeforeCommit: 0, successfulReceipts: 1,
    recoveredPublicationFromWal: true, allowanceAtomic: '1000000', payerTokenBalanceAtomic: '1000000', trace }, null, 2));
} finally {
  for (const gateway of children.reverse()) await gateway.stop();
  await wallet?.context.close();
  await browser?.close();
  upstream.destroy();
  anvil.kill();
  await anvil.exited;
  if (extensionPath) await rm(join(root, 'chrome'), { recursive: true, force: true });
}
