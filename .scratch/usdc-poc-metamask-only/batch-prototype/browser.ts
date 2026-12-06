import { strict as assert } from 'node:assert';
import { JsonRpcProvider, Transaction, verifyTypedData } from 'ethers';
import type { Page } from 'playwright';
import { confirmInMetaMask, prepareMetaMask } from '../approve-prototype/metamask';
import type { makeVector } from '../signature-prototype/vectors';
import { chainId } from './chain';

export const localOrigin = 'http://127.0.0.1:8080';
type Wallet = Awaited<ReturnType<typeof prepareMetaMask>>;
export type ExpectedCall = { to: string; data: string; gas: number };
type WalletCall = ExpectedCall & { publish: (raw: string) => Promise<string> };
type RpcCall = { id: string | number | null; method: string; params?: unknown[] };

const reads = new Set([
  'eth_chainId', 'net_version', 'eth_blockNumber', 'eth_call', 'eth_estimateGas', 'eth_getBalance',
  'eth_getCode', 'eth_getStorageAt', 'eth_getBlockByNumber', 'eth_getBlockByHash', 'eth_getTransactionCount',
  'eth_getTransactionByHash', 'eth_getTransactionReceipt', 'eth_gasPrice', 'eth_maxPriorityFeePerGas', 'eth_feeHistory',
  'eth_getLogs', 'eth_syncing', 'net_listening', 'web3_clientVersion',
]);

function readExpectedWire(raw: string, payer: string, calls: Map<number, WalletCall>) {
  const tx = Transaction.from(raw);
  const expected = calls.get(tx.nonce);
  assert.equal(tx.from?.toLowerCase(), payer.toLowerCase(), 'Unexpected local signer');
  assert.equal(tx.chainId, BigInt(chainId), 'Unexpected local chain');
  assert(expected && tx.to?.toLowerCase() === expected.to.toLowerCase() && tx.data === expected.data &&
    tx.value === 0n && tx.gasLimit <= BigInt(expected.gas), 'Unexpected local contract call');
  return { tx, expected };
}

export function serve(provider: JsonRpcProvider, payer: string, vectors: ReturnType<typeof makeVector>[]) {
  const expectedCalls = new Map<number, WalletCall>();
  const published: string[] = [];
  const answer = async (call: RpcCall) => {
    try {
      const params = call.params ?? [];
      if (call.method === 'eth_sendRawTransaction' && typeof params[0] === 'string') {
        const { tx, expected } = readExpectedWire(params[0], payer, expectedCalls);
        assert(tx.hash);
        const hash = await expected.publish(params[0]);
        assert.equal(hash, tx.hash);
        if (!published.includes(hash)) published.push(hash);
        return { jsonrpc: '2.0', id: call.id, result: hash };
      }
      if (!reads.has(call.method)) return { jsonrpc: '2.0', id: call.id, error: { code: -32601, message: 'Method outside local probe' } };
      return { jsonrpc: '2.0', id: call.id, result: await provider.send(call.method, params) };
    } catch (error) {
      return { jsonrpc: '2.0', id: call.id, error: { code: -32000, message: error instanceof Error ? error.message : String(error) } };
    }
  };
  const server = Bun.serve({ hostname: '127.0.0.1', port: 8080, routes: {
    '/': () => new Response(Bun.file(new URL('../signature-prototype/index.html', import.meta.url)),
      { headers: { 'content-type': 'text/html' } }),
    '/vectors': () => Response.json({ chainId, signer: payer, vectors: vectors.map(({ id, label, payload }) => ({ id, label, payload })) }),
    '/rpc': { POST: async request => {
      const body = await request.json() as RpcCall | RpcCall[];
      return Response.json(Array.isArray(body) ? await Promise.all(body.map(answer)) : await answer(body));
    } },
  } });
  return { server, expectedCalls, published };
}

export async function connect(wallet: Wallet) {
  const page = await wallet.context.newPage();
  await page.goto(localOrigin);
  await page.getByRole('button', { name: 'Connect local MetaMask account' }).click();
  try {
    await confirmInMetaMask(wallet, page.getByText('Local MetaMask account connected.').waitFor({ timeout: 15_000 }));
  } catch (error) {
    console.error('Browser status:', await page.getByRole('status').textContent());
    throw error;
  }
  return page;
}

export async function sign(wallet: Wallet, page: Page, vector: ReturnType<typeof makeVector>, payer: string) {
  await page.getByRole('button', { name: vector.label }).click();
  const output = await confirmInMetaMask(wallet, page.locator(`#${vector.id}[data-state="signed"], #${vector.id}[data-state="rejected"]`)
    .textContent({ timeout: 15_000 }));
  assert(output && /^0x[0-9a-f]{130}$/i.test(output), `${vector.label}: ${output}`);
  assert.equal(verifyTypedData(vector.domain, vector.types, vector.message, output), payer);
  return output;
}

export async function submit(wallet: Wallet, page: Page, call: ExpectedCall, nonce: number, payer: string) {
  const id = `send-${nonce}`;
  await page.evaluate(({ tx, id }) => {
    const button = document.createElement('button');
    button.id = id;
    button.textContent = 'Send local transaction';
    const output = document.createElement('output');
    output.id = `${id}-result`;
    button.onclick = async () => {
      button.disabled = true;
      try {
        const provider = (globalThis as typeof globalThis & { ethereum: { request(input: unknown): Promise<string> } }).ethereum;
        output.textContent = await provider.request({ method: 'eth_sendTransaction', params: [tx] });
      } catch (error) { output.textContent = String(error); }
      output.dataset['done'] = 'true';
    };
    document.querySelector('main')!.append(button, output);
  }, { id, tx: { from: payer, to: call.to, data: call.data, value: '0x0',
    gas: `0x${call.gas.toString(16)}`, nonce: `0x${nonce.toString(16)}` } });
  await page.locator(`#${id}`).click();
  const hash = await confirmInMetaMask(wallet, page.locator(`#${id}-result[data-done="true"]`).textContent({ timeout: 20_000 }));
  assert(hash && /^0x[0-9a-f]{64}$/i.test(hash), `MetaMask transaction: ${hash}`);
  return hash;
}
