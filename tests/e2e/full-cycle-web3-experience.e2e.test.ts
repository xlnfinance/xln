import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer as createHttpServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { chromium, type Browser, type Page } from '@playwright/test';
import { ethers } from 'ethers';
import { defaultAccountDisputeConfig } from '../../core/account/config/dispute-config';
import { getSignerPrivateKey } from '../../core/account/crypto';
import { deriveDelta, isLeftEntity } from '../../core/account/utils';
import { createXlnJsonRpcProvider } from '../../core/jurisdiction/adapter';
import { processRuntime } from '../../core/runtime';
import { bootScenario, registerEntities, type RegisteredEntity } from '../../core/scenarios/harness/boot';
import { converge, findReplica, syncChain } from '../../core/scenarios/harness/helpers';
import { spawnChain } from '../../core/support/process/owned-chain';
import { reservePort } from '../../core/__tests__/helpers/process/free-port';
import type { EntityTx } from '../../core/types/entity-tx';
import { ERC20Mock__factory } from '../../jurisdictions/typechain-types';

const TOPUP_DIST = process.env['TOPUP_XLN_DIST'] || '/Users/ra/xln-improve/topup-xln/dist';
const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const BASE58_MAP = new Map(BASE58_ALPHABET.split('').map((ch, idx) => [ch, idx]));

const base58Encode = (bytes: Uint8Array): string => {
  let value = 0n;
  for (const b of bytes) value = (value << 8n) + BigInt(b);
  let out = '';
  while (value > 0n) {
    out = BASE58_ALPHABET[Number(value % 58n)] + out;
    value /= 58n;
  }
  for (const b of bytes) {
    if (b === 0) out = `1${out}`;
    else break;
  }
  return out;
};

const base58Decode = (input: string): Uint8Array => {
  let value = 0n;
  for (const ch of input.trim()) {
    const digit = BASE58_MAP.get(ch);
    if (digit === undefined) throw new Error(`INVALID_BASE58_CHAR:${ch}`);
    value = value * 58n + BigInt(digit);
  }
  const hex = value === 0n ? '' : value.toString(16);
  const raw = hex ? ethers.getBytes(`0x${hex.length % 2 === 0 ? hex : `0${hex}`}`) : new Uint8Array(0);
  let leadingZeros = 0;
  for (const ch of input.trim()) {
    if (ch === '1') leadingZeros += 1;
    else break;
  }
  return ethers.getBytes(ethers.concat([new Uint8Array(leadingZeros), raw]));
};

const hexToTronBase58 = (evmAddress: string): string => {
  const payload = ethers.getBytes(ethers.concat([new Uint8Array([0x41]), ethers.getBytes(evmAddress.toLowerCase())]));
  const checksum = ethers.getBytes(ethers.sha256(ethers.sha256(payload))).slice(0, 4);
  return base58Encode(ethers.getBytes(ethers.concat([payload, checksum])));
};

const tronAddressToEvmHex = (input: string): string => {
  const trimmed = input.trim();
  if (/^0x[0-9a-fA-F]{40}$/.test(trimmed)) return ethers.getAddress(trimmed);
  if (/^41[0-9a-fA-F]{40}$/.test(trimmed)) return ethers.getAddress(`0x${trimmed.slice(2)}`);
  const decoded = base58Decode(trimmed);
  if (decoded.length !== 25 || decoded[0] !== 0x41) throw new Error(`INVALID_TRON_ADDRESS:${trimmed}`);
  const payload = decoded.slice(0, 21);
  const expected = ethers.getBytes(ethers.sha256(ethers.sha256(payload))).slice(0, 4);
  for (let i = 0; i < 4; i += 1) {
    if (decoded[21 + i] !== expected[i]) throw new Error('TRON_ADDRESS_CHECKSUM_MISMATCH');
  }
  return ethers.getAddress(ethers.hexlify(payload.slice(1)));
};
const CACHED_SHELL =
  '/Users/ra/Library/Caches/ms-playwright/chromium_headless_shell-1248/chrome-headless-shell-mac-arm64/chrome-headless-shell';

// Standard ephemeral Anvil deterministic accounts (local Anvil only).
const RABBY_KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d'; // acct #1
const TRON_KEY = '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a'; // acct #2
const EVM_CHAIN_ID = 31_337;
// DEV_CHAIN_IDS (31338) lets local Anvil + RpcJAdapter run real Court/EntityRegistry/Depository
// without fabricating java-tron blockIDs/protobuf wire on top of Anvil. Setting `mode: 'tron'`
// in /api/jurisdictions activates topup-xln's full TronLink TVM flow (Base58Check, verifyTronNetwork,
// approve, processBatch, trx.sendTransaction, getUnconfirmedTransactionInfo). Native TRON Nile
// (3448148188) protobuf wire signing, TAPOS binding, and energy/fee checks are covered by
// core/__tests__/jurisdiction/adapter/tron-signer.test.ts.
const TRON_LOCAL_CHAIN_ID = 31_338;

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json',
  '.woff2': 'font/woff2',
};

type ManagedAnvil = {
  child: ChildProcessWithoutNullStreams;
  rpcUrl: string;
  root: string;
  stderr: string;
};

const startAnvil = async (chainId: number): Promise<ManagedAnvil> => {
  const port = await reservePort();
  const root = await mkdtemp(join(tmpdir(), `xln-full-cycle-${chainId}-`));
  const managed: ManagedAnvil = {
    child: spawnChain([
      '--host', '127.0.0.1',
      '--port', String(port),
      '--chain-id', String(chainId),
      '--block-gas-limit', '60000000',
      '--prune-history', '256',
      '--silent',
      '--state', join(root, 'state.json'),
    ], { env: { ...process.env, TMPDIR: root } }),
    rpcUrl: `http://127.0.0.1:${port}`,
    root,
    stderr: '',
  };
  managed.child.stderr.on('data', chunk => { managed.stderr += chunk.toString(); });
  const provider = createXlnJsonRpcProvider(managed.rpcUrl);
  try {
    for (let attempt = 0; attempt < 120; attempt += 1) {
      try {
        if ((await provider.getNetwork()).chainId === BigInt(chainId)) return managed;
      } catch {
        // Still booting.
      }
      await Bun.sleep(50);
    }
    throw new Error(`ANVIL_NOT_READY(${chainId}):${managed.stderr}`);
  } finally {
    await provider.destroy();
  }
};

const stopAnvil = async (managed: ManagedAnvil | null): Promise<void> => {
  if (!managed) return;
  if (managed.child.exitCode === null && managed.child.signalCode === null) {
    managed.child.kill('SIGTERM');
    await Promise.race([
      new Promise<void>(resolve => managed.child.once('exit', () => resolve())),
      Bun.sleep(3_000).then(() => managed.child.kill('SIGKILL')),
    ]);
  }
  await rm(managed.root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
};

const listenLocal = (server: Server): Promise<string> =>
  new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number };
      resolve(`http://127.0.0.1:${addr.port}`);
    });
  });

const startStaticServer = async (): Promise<{ server: Server; url: string }> => {
  if (!existsSync(join(TOPUP_DIST, 'index.html'))) {
    throw new Error(`TOPUP_DIST_MISSING:${TOPUP_DIST}`);
  }
  const server = createHttpServer((req, res) => {
    const urlPath = (req.url ?? '/').split('?')[0] ?? '/';
    const filePath = join(TOPUP_DIST, urlPath === '/' ? 'index.html' : urlPath);
    const target = existsSync(filePath) && !filePath.endsWith('/') ? filePath : join(TOPUP_DIST, 'index.html');
    res.writeHead(200, { 'Content-Type': MIME[extname(target)] ?? 'application/octet-stream' });
    res.end(readFileSync(target));
  });
  return { server, url: await listenLocal(server) };
};

type DirectoryConfig = {
  evm: {
    chainId: number;
    rpcUrl: string;
    depositoryAddress: string;
    entityRegistryAddress: string;
    hubId: string;
    usdcAddress: string;
    usdcTokenId: number;
  };
  tron: {
    chainId: number;
    rpcUrl: string;
    depositoryAddress: string;
    entityRegistryAddress: string;
    hubId: string;
    usdcAddress: string;
    usdcTokenId: number;
  };
};

const startDirectoryApi = async (cfg: DirectoryConfig): Promise<{ server: Server; url: string }> => {
  const server = createHttpServer((req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'OPTIONS') {
      res.end();
      return;
    }
    const path = (req.url ?? '/').split('?')[0];
    if (path === '/tron-rpc' && req.method === 'POST') {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', async () => {
        try {
          const upstream = await fetch(cfg.tron.rpcUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body,
          });
          res.writeHead(upstream.status);
          res.end(await upstream.text());
        } catch (err) {
          res.writeHead(502);
          res.end(JSON.stringify({ error: String(err) }));
        }
      });
      return;
    }
    if (path === '/api/jurisdictions') {
      res.end(JSON.stringify({
        jurisdictions: {
          ethereum: {
            name: 'Ethereum testnet',
            chainId: cfg.evm.chainId,
            rpc: cfg.evm.rpcUrl,
            explorer: '',
            currency: 'ETH',
            status: 'active',
            description: 'Local Anvil with real Depository.sol + RpcJAdapter',
            contracts: {
              depository: cfg.evm.depositoryAddress,
              entityRegistry: cfg.evm.entityRegistryAddress,
            },
          },
          'tron-nile': {
            name: 'TRON local (TVM mode)',
            chainId: cfg.tron.chainId,
            rpc: '/tron-rpc',
            explorer: '',
            currency: 'TRX',
            mode: 'tron',
            status: 'active',
            description: 'Local Anvil (chainId 31338) with mode=tron backing real TronLink flow',
            contracts: {
              depository: cfg.tron.depositoryAddress,
              entityRegistry: cfg.tron.entityRegistryAddress,
            },
          },
        },
      }));
      return;
    }
    if (path === '/api/hubs') {
      res.end(JSON.stringify({
        hubs: [
          {
            entityId: cfg.evm.hubId,
            name: 'H1 · EVM Hub',
            online: true,
            roleSource: 'operator-config',
            metadata: { jurisdiction: { chainId: cfg.evm.chainId, depositoryAddress: cfg.evm.depositoryAddress } },
          },
          {
            entityId: cfg.tron.hubId,
            name: 'H1 · TRON Hub',
            online: true,
            roleSource: 'operator-config',
            metadata: { jurisdiction: { chainId: cfg.tron.chainId, depositoryAddress: cfg.tron.depositoryAddress } },
          },
        ],
      }));
      return;
    }
    if (path === '/api/tokens') {
      const entityIdParam = new URL(req.url ?? '/', 'http://127.0.0.1').searchParams.get('entityId')?.toLowerCase();
      const target = entityIdParam === cfg.tron.hubId.toLowerCase() ? cfg.tron : cfg.evm;
      res.end(JSON.stringify({
        tokens: [
          {
            tokenId: target.usdcTokenId,
            symbol: 'USDC',
            name: 'USD Coin',
            decimals: 6,
            address: target.usdcAddress,
            tokenType: 0,
          },
        ],
      }));
      return;
    }
    res.writeHead(404);
    res.end('{}');
  });
  return { server, url: await listenLocal(server) };
};

const injectRabbyProvider = async (
  page: Page,
  provider: ethers.JsonRpcProvider,
  privateKey: string,
  chainId: number,
) => {
  const wallet = new ethers.Wallet(privateKey, provider);
  await page.exposeFunction('__rabbySendTx', async (tx: { to: string; data?: string; value?: string }) => {
    const nonce = await provider.getTransactionCount(wallet.address, 'pending');
    const sent = await wallet.sendTransaction({
      to: tx.to,
      data: tx.data ?? '0x',
      value: tx.value ? BigInt(tx.value) : 0n,
      nonce,
    });
    const receipt = await sent.wait();
    return receipt!.hash;
  });
  await page.exposeFunction('__rabbyGetReceipt', async (hash: string) => {
    const r = await provider.getTransactionReceipt(hash);
    return r ? { status: r.status === 1 ? '0x1' : '0x0', transactionHash: r.hash } : null;
  });
  await page.addInitScript(cfg => {
    const bundles = new Map<string, string[]>();
    const calls: string[] = [];
    (window as unknown as { __rabbyCalls: string[] }).__rabbyCalls = calls;
    const chainHex = `0x${cfg.chainId.toString(16)}`;
    const injected = {
      isRabby: true,
      isMetaMask: false,
      request: async ({ method, params }: { method: string; params?: unknown[] }) => {
        if (method === 'eth_requestAccounts' || method === 'eth_accounts') {
          calls.push(method);
          return [cfg.address];
        }
        if (method === 'eth_chainId') return chainHex;
        if (method === 'wallet_switchEthereumChain' || method === 'wallet_addEthereumChain') {
          calls.push(method);
          return null;
        }
        if (method === 'wallet_getCapabilities') {
          calls.push(method);
          return { [chainHex]: { atomic: { status: 'supported' } } };
        }
        if (method === 'wallet_sendCalls') {
          const req = (params?.[0] ?? {}) as { calls: Array<{ to: string; data?: string; value?: string }> };
          calls.push(`wallet_sendCalls:${req.calls.length}`);
          const hashes: string[] = [];
          for (const call of req.calls) {
            hashes.push(await (window as unknown as { __rabbySendTx: (c: unknown) => Promise<string> }).__rabbySendTx(call));
          }
          const id = `rabby-bundle-${Date.now()}`;
          bundles.set(id, hashes);
          return { id };
        }
        if (method === 'wallet_getCallsStatus') {
          const id = String(params?.[0] ?? '');
          const hashes = bundles.get(id) ?? [];
          return { status: 200, atomic: true, receipts: hashes.map(h => ({ transactionHash: h, status: '0x1' })) };
        }
        if (method === 'eth_sendTransaction') {
          calls.push(method);
          return await (window as unknown as { __rabbySendTx: (c: unknown) => Promise<string> }).__rabbySendTx(params?.[0]);
        }
        if (method === 'eth_getTransactionReceipt') {
          return await (window as unknown as { __rabbyGetReceipt: (h: string) => Promise<unknown> }).__rabbyGetReceipt(String(params?.[0] ?? ''));
        }
        throw new Error(`UNSUPPORTED_RABBY_METHOD:${method}`);
      },
      on: () => {},
      removeListener: () => {},
    };
    const announce = () => {
      window.dispatchEvent(new CustomEvent('eip6963:announceProvider', {
        detail: {
          info: { uuid: 'rabby-full-cycle-uuid', name: 'Rabby Wallet', rdns: 'io.rabby', icon: '' },
          provider: injected,
        },
      }));
    };
    window.addEventListener('eip6963:requestProvider', announce);
    (window as unknown as { ethereum: unknown }).ethereum = injected;
  }, { address: wallet.address, chainId });
};

/**
 * Injects a real TronLink-shaped provider that relays every TRC-20 approve, Depository.processBatch,
 * and native gas transfer directly onto the local Anvil running chainId 31338 (TRON local TVM mode).
 */
const injectRealTronLinkProvider = async (
  page: Page,
  provider: ethers.JsonRpcProvider,
  privateKey: string,
  chainId: number,
) => {
  const wallet = new ethers.Wallet(privateKey, provider);
  const senderBase58 = hexToTronBase58(wallet.address);

  await page.exposeFunction(
    '__tronRelayContractCall',
    async (
      contractBase58: string,
      selector: string,
      parameters: Array<{ type: string; value: unknown }>,
    ) => {
      const to = tronAddressToEvmHex(contractBase58);
      const fnName = selector.split('(')[0]!;
      const iface = new ethers.Interface([`function ${selector}`]);
      const values = parameters.map(param =>
        param.type === 'address' ? tronAddressToEvmHex(String(param.value)) : param.value,
      );
      const data = iface.encodeFunctionData(fnName, values);
      const nonce = await provider.getTransactionCount(wallet.address, 'pending');
      const sent = await wallet.sendTransaction({ to, data, nonce });
      const receipt = await sent.wait();
      return { result: receipt!.status === 1, txid: receipt!.hash };
    },
  );
  await page.exposeFunction('__tronRelayGas', async (toBase58: string, amountSun: number) => {
    const to = tronAddressToEvmHex(toBase58);
    // 1 TRX (1e6 SUN) maps to 1e12 wei (1e-6 ETH) on our local Nile-chainId Anvil for deterministic gas accounting.
    const valueWei = BigInt(amountSun) * 1_000_000_000_000n;
    const nonce = await provider.getTransactionCount(wallet.address, 'pending');
    const sent = await wallet.sendTransaction({ to, value: valueWei, nonce });
    const receipt = await sent.wait();
    return { result: receipt!.status === 1, txid: receipt!.hash };
  });
  await page.exposeFunction('__tronGetReceipt', async (txid: string) => {
    const r = await provider.getTransactionReceipt(txid);
    if (!r) return {};
    return { id: r.hash, blockNumber: r.blockNumber, receipt: { result: r.status === 1 ? 'SUCCESS' : 'FAILED' } };
  });

  await page.addInitScript(cfg => {
    const genesisBlockId = `${'0'.repeat(56)}${BigInt(cfg.chainId).toString(16).padStart(8, '0')}`;
    const calls: string[] = [];
    (window as unknown as { __tronCalls: string[] }).__tronCalls = calls;
    const tronWeb = {
      defaultAddress: { base58: cfg.senderBase58 },
      fullNode: { host: 'https://nile.trongrid.io' },
      transactionBuilder: {
        triggerSmartContract: async (
          contractAddress: string,
          functionSelector: string,
          _options: Record<string, unknown>,
          parameters: Array<{ type: string; value: unknown }>,
        ) => {
          calls.push(`trigger:${functionSelector}`);
          return { transaction: { contractAddress, functionSelector, parameters } };
        },
      },
      trx: {
        getBlock: async () => ({ blockID: genesisBlockId }),
        sign: async (tx: unknown) => tx,
        sendRawTransaction: async (tx: {
          contractAddress: string;
          functionSelector: string;
          parameters: Array<{ type: string; value: unknown }>;
        }) => {
          calls.push(`send:${tx.functionSelector}`);
          return await (
            window as unknown as {
              __tronRelayContractCall: (c: string, s: string, p: unknown[]) => Promise<{ result: boolean; txid: string }>;
            }
          ).__tronRelayContractCall(tx.contractAddress, tx.functionSelector, tx.parameters);
        },
        sendTransaction: async (to: string, amountSun: number) => {
          calls.push(`gas:${to}:${String(amountSun)}`);
          return await (
            window as unknown as { __tronRelayGas: (to: string, sun: number) => Promise<{ result: boolean; txid: string }> }
          ).__tronRelayGas(to, amountSun);
        },
        getUnconfirmedTransactionInfo: async (txid: string) =>
          await (window as unknown as { __tronGetReceipt: (id: string) => Promise<unknown> }).__tronGetReceipt(txid),
        getTransactionInfo: async (txid: string) =>
          await (window as unknown as { __tronGetReceipt: (id: string) => Promise<unknown> }).__tronGetReceipt(txid),
      },
    };
    (window as unknown as { tronLink: unknown; tronWeb: unknown }).tronLink = {
      ready: true,
      tronWeb,
      request: async () => ({ code: 200 }),
    };
    (window as unknown as { tronWeb: unknown }).tronWeb = tronWeb;
  }, { senderBase58, chainId });
};

let browser: Browser | null = null;
let staticServer: Server | null = null;
let apiServer: Server | null = null;
let evmAnvil: ManagedAnvil | null = null;
let tronAnvil: ManagedAnvil | null = null;
let evmClose: (() => Promise<void>) | null = null;
let tronClose: (() => Promise<void>) | null = null;

describe('Full-cycle browser Web3 experience (Owner Ruling #3)', () => {
  let staticUrl = '';
  let apiUrl = '';
  let evmEnv: Awaited<ReturnType<typeof bootScenario>>['env'];
  let evmAdapter: Awaited<ReturnType<typeof bootScenario>>['jadapter'];
  let evmHub: RegisteredEntity;
  let evmAlice: RegisteredEntity;
  let evmBob: RegisteredEntity;
  let evmUsdcAddress = '';
  let evmUsdcTokenId = 1;
  let evmUsdc: ReturnType<typeof ERC20Mock__factory.connect>;

  let tronEnv: Awaited<ReturnType<typeof bootScenario>>['env'];
  let tronAdapter: Awaited<ReturnType<typeof bootScenario>>['jadapter'];
  let tronHub: RegisteredEntity;
  let tronUser: RegisteredEntity;
  let tronBob: RegisteredEntity;
  let tronUsdcAddress = '';
  let tronUsdcTokenId = 1;
  let tronUsdc: ReturnType<typeof ERC20Mock__factory.connect>;

  beforeAll(async () => {
    [evmAnvil, tronAnvil] = await Promise.all([
      startAnvil(EVM_CHAIN_ID),
      startAnvil(TRON_LOCAL_CHAIN_ID),
    ]);

    // Boot real EVM RpcJAdapter + XLN Runtime (USDC auto-deployed as tokenId 1).
    const evmBoot = await bootScenario({
      name: 'Full-cycle EVM',
      mode: 'rpc',
      rpcUrl: evmAnvil.rpcUrl,
      chainId: EVM_CHAIN_ID,
      signerIds: ['2', '3', '4'],
      storageEnabled: false,
    });
    evmEnv = evmBoot.env;
    evmAdapter = evmBoot.jadapter;
    evmClose = () => evmAdapter.close();
    evmEnv.quietRuntimeLogs = true;

    const evmTokens = await evmAdapter.getTokenRegistry();
    const evmUsdcMeta = evmTokens.find(t => t.symbol === 'USDC' && t.tokenType === 0);
    if (!evmUsdcMeta) throw new Error('EVM_USDC_MISSING');
    evmUsdcAddress = evmUsdcMeta.address;
    evmUsdcTokenId = evmUsdcMeta.tokenId;
    evmUsdc = ERC20Mock__factory.connect(evmUsdcAddress, evmAdapter.signer);

    const [hubE, aliceE, bobE] = await registerEntities(
      evmEnv,
      evmAdapter,
      [
        { name: 'EvmHub', signer: '2', position: { x: 0, y: 0, z: 0 } },
        { name: 'Alice', signer: '3', position: { x: 1, y: 0, z: 0 } },
        { name: 'Bob', signer: '4', position: { x: 2, y: 0, z: 0 } },
      ],
      evmBoot.jurisdiction,
    );
    if (!hubE || !aliceE || !bobE) throw new Error('EVM_ENTITIES_MISSING');
    evmHub = hubE;
    evmAlice = aliceE;
    evmBob = bobE;

    // Mint 1,000 USDC to Rabby wallet EOA on real Anvil.
    const rabbyAddr = new ethers.Wallet(RABBY_KEY).address;
    await (await evmUsdc.mint(rabbyAddr, 1_000_000_000n)).wait();

    // Open Accounts & credit lines for Alice-Hub and Hub-Bob.
    const sendEvm = async (actor: RegisteredEntity, ...entityTxs: EntityTx[]) => {
      await processRuntime(evmEnv, [{ entityId: actor.id, signerId: actor.signer, entityTxs }]);
      await converge(evmEnv);
    };
    for (const actor of [evmAlice, evmBob]) {
      await sendEvm(actor, {
        type: 'openAccount',
        data: { targetEntityId: evmHub.id, disputeConfig: defaultAccountDisputeConfig() },
      });
      await sendEvm(actor, {
        type: 'extendCredit',
        data: { counterpartyEntityId: evmHub.id, tokenId: evmUsdcTokenId, amount: 500_000_000n },
      });
    }
    await sendEvm(evmHub, {
      type: 'extendCredit',
      data: { counterpartyEntityId: evmAlice.id, tokenId: evmUsdcTokenId, amount: 500_000_000n },
    });
    await sendEvm(evmHub, {
      type: 'extendCredit',
      data: { counterpartyEntityId: evmBob.id, tokenId: evmUsdcTokenId, amount: 500_000_000n },
    });

    // Boot real TRON-side local Anvil (chainId 31338 in DEV_CHAIN_IDS) + RpcJAdapter + XLN Runtime.
    // USDC is auto-deployed as tokenId 1. The directory API marks it `mode: 'tron'` so topup-xln
    // executes the full TronLink TVM path while real Depository.sol + watcher run on Anvil.
    const tronBoot = await bootScenario({
      name: 'Full-cycle TRON',
      mode: 'rpc',
      rpcUrl: tronAnvil.rpcUrl,
      chainId: TRON_LOCAL_CHAIN_ID,
      signerIds: ['5', '6', '7'],
      storageEnabled: false,
    });
    tronEnv = tronBoot.env;
    tronAdapter = tronBoot.jadapter;
    tronClose = () => tronAdapter.close();
    tronEnv.quietRuntimeLogs = true;

    const tronTokens = await tronAdapter.getTokenRegistry();
    const tronUsdcMeta = tronTokens.find(t => t.symbol === 'USDC' && t.tokenType === 0);
    if (!tronUsdcMeta) throw new Error('TRON_USDC_MISSING');
    tronUsdcAddress = tronUsdcMeta.address;
    tronUsdcTokenId = tronUsdcMeta.tokenId;
    tronUsdc = ERC20Mock__factory.connect(tronUsdcAddress, tronAdapter.signer);

    // Mint 1,000 USDC to TronLink wallet EOA on local Anvil.
    const tronWalletAddr = new ethers.Wallet(TRON_KEY).address;
    await (await tronUsdc.mint(tronWalletAddr, 1_000_000_000n)).wait();

    // Register TRON entities in reverse order so TronHub (#4) has a distinct entityId from EvmHub (#2).
    const [bobT, userT, hubT] = await registerEntities(
      tronEnv,
      tronAdapter,
      [
        { name: 'TronBob', signer: '7', position: { x: 2, y: 0, z: 0 } },
        { name: 'TronUser', signer: '6', position: { x: 1, y: 0, z: 0 } },
        { name: 'TronHub', signer: '5', position: { x: 0, y: 0, z: 0 } },
      ],
      tronBoot.jurisdiction,
    );
    if (!hubT || !userT || !bobT) throw new Error('TRON_ENTITIES_MISSING');
    if (hubT.id.toLowerCase() === evmHub.id.toLowerCase()) {
      throw new Error(`EXPECTED_DISTINCT_HUB_IDS:${hubT.id}`);
    }
    tronHub = hubT;
    tronUser = userT;
    tronBob = bobT;

    const sendTron = async (actor: RegisteredEntity, ...entityTxs: EntityTx[]) => {
      await processRuntime(tronEnv, [{ entityId: actor.id, signerId: actor.signer, entityTxs }]);
      await converge(tronEnv);
    };
    for (const actor of [tronUser, tronBob]) {
      await sendTron(actor, {
        type: 'openAccount',
        data: { targetEntityId: tronHub.id, disputeConfig: defaultAccountDisputeConfig() },
      });
      await sendTron(actor, {
        type: 'extendCredit',
        data: { counterpartyEntityId: tronHub.id, tokenId: tronUsdcTokenId, amount: 500_000_000n },
      });
    }
    await sendTron(tronHub, {
      type: 'extendCredit',
      data: { counterpartyEntityId: tronUser.id, tokenId: tronUsdcTokenId, amount: 500_000_000n },
    });
    await sendTron(tronHub, {
      type: 'extendCredit',
      data: { counterpartyEntityId: tronBob.id, tokenId: tronUsdcTokenId, amount: 500_000_000n },
    });

    const staticSrv = await startStaticServer();
    staticServer = staticSrv.server;
    staticUrl = staticSrv.url;

    const apiSrv = await startDirectoryApi({
      evm: {
        chainId: EVM_CHAIN_ID,
        rpcUrl: evmAnvil.rpcUrl,
        depositoryAddress: evmAdapter.addresses.depository,
        entityRegistryAddress: evmAdapter.addresses.entityRegistry,
        hubId: evmHub.id,
        usdcAddress: evmUsdcAddress,
        usdcTokenId: evmUsdcTokenId,
      },
      tron: {
        chainId: TRON_LOCAL_CHAIN_ID,
        rpcUrl: tronAnvil.rpcUrl,
        depositoryAddress: tronAdapter.addresses.depository,
        entityRegistryAddress: tronAdapter.addresses.entityRegistry,
        hubId: tronHub.id,
        usdcAddress: tronUsdcAddress,
        usdcTokenId: tronUsdcTokenId,
      },
    });
    apiServer = apiSrv.server;
    apiUrl = apiSrv.url;

    browser = await chromium.launch(existsSync(CACHED_SHELL) ? { executablePath: CACHED_SHELL } : {});
  }, 60_000);

  afterAll(async () => {
    await Promise.allSettled([
      browser?.close() ?? Promise.resolve(),
      Promise.resolve(staticServer?.close()),
      Promise.resolve(apiServer?.close()),
      evmClose?.() ?? Promise.resolve(),
      tronClose?.() ?? Promise.resolve(),
    ]);
    await Promise.allSettled([stopAnvil(evmAnvil), stopAnvil(tronAnvil)]);
  });

  test('Cycle A: Rabby EIP-6963 deposits 250 USDC + 0.05 ETH gas, pays 100 USDC in XLN, withdraws 150 USDC back to Rabby', async () => {
    const rabbyWallet = new ethers.Wallet(RABBY_KEY, evmAdapter.provider);
    const aliceSignerAddr = new ethers.Wallet(ethers.hexlify(getSignerPrivateKey(evmEnv, evmAlice.signer))).address;
    const gasBefore = await evmAdapter.provider.getBalance(aliceSignerAddr);
    expect(await evmUsdc.balanceOf(rabbyWallet.address)).toBe(1_000_000_000n);

    const context = await browser!.newContext({ viewport: { width: 1280, height: 860 } });
    const page = await context.newPage();
    let rabbyCalls: string[] = [];
    try {
      await injectRabbyProvider(page, evmAdapter.provider, RABBY_KEY, EVM_CHAIN_ID);
      const url =
        `${staticUrl}/?to=${evmAlice.id}&hub=${evmHub.id}&chain=${EVM_CHAIN_ID}` +
        `&signer=${aliceSignerAddr}&token=USDC&amount=250&gas=0.05&opened=1&api=${encodeURIComponent(apiUrl)}`;
      await page.goto(url, { waitUntil: 'networkidle' });
      await page.getByTestId('connect-wallet-btn').click();
      await page.getByTestId('wallet-modal').waitFor({ state: 'visible' });
      await page.getByTestId('wallet-option-rabby').click();
      await page.getByTestId('wallet-chip').waitFor({ state: 'visible' });
      await page.getByText('1,000 USDC').waitFor({ state: 'visible', timeout: 10_000 });
      await page.getByTestId('submit-topup-btn').click();
      await page.getByTestId('receipt-card').waitFor({ state: 'visible', timeout: 25_000 });
      rabbyCalls = await page.evaluate(() => (window as unknown as { __rabbyCalls: string[] }).__rabbyCalls);
    } finally {
      await context.close();
    }

    // Prove EIP-5792 atomic single-bundle execution (approve + processBatch + gas transfer).
    expect(rabbyCalls).toContain('wallet_sendCalls:3');

    // Confirm on-chain deposit + gas landed on real Anvil.
    expect(await evmUsdc.balanceOf(rabbyWallet.address)).toBe(750_000_000n);
    expect((await evmAdapter.provider.getBalance(aliceSignerAddr)) - gasBefore).toBe(ethers.parseEther('0.05'));

    // Sync real XLN Runtime watcher & assert Alice's Account holds exact 250 USDC collateral.
    await syncChain(evmEnv);
    const position = (actor: RegisteredEntity) => {
      const delta = findReplica(evmEnv, actor.id)[1].state.accounts.get(evmHub.id)?.state.deltas.get(evmUsdcTokenId);
      if (!delta) throw new Error(`EVM_DELTA_MISSING:${actor.name}`);
      return deriveDelta(delta, isLeftEntity(actor.id, evmHub.id));
    };
    expect(position(evmAlice).outCollateral).toBe(250_000_000n);

    // Off-chain XLN payment: 100 USDC from Alice -> Hub -> Bob.
    const send = async (actor: RegisteredEntity, ...entityTxs: EntityTx[]) => {
      await processRuntime(evmEnv, [{ entityId: actor.id, signerId: actor.signer, entityTxs }]);
      await converge(evmEnv);
    };
    await send(evmAlice, {
      type: 'directPayment',
      data: {
        targetEntityId: evmHub.id,
        tokenId: evmUsdcTokenId,
        amount: 100_000_000n,
        route: [evmAlice.id, evmHub.id],
        deliveryMode: 'direct',
      },
    });
    await send(evmHub, {
      type: 'directPayment',
      data: {
        targetEntityId: evmBob.id,
        tokenId: evmUsdcTokenId,
        amount: 100_000_000n,
        route: [evmHub.id, evmBob.id],
        deliveryMode: 'direct',
      },
    });
    expect(position(evmAlice).outCapacity).toBe(150_000_000n + 500_000_000n);
    expect(position(evmBob).outPeerCredit).toBe(100_000_000n);

    // Withdraw 150 USDC via c2r + r2e directly back to Rabby EOA address.
    await send(evmAlice, {
      type: 'settle_propose',
      data: { counterpartyEntityId: evmHub.id, ops: [{ type: 'c2r', tokenId: evmUsdcTokenId, amount: 150_000_000n }] },
    });
    await send(evmAlice, { type: 'settle_execute', data: { counterpartyEntityId: evmHub.id } });
    await send(evmAlice, { type: 'j_broadcast', data: {} });
    await syncChain(evmEnv);
    expect(await evmAdapter.getReserves(evmAlice.id, evmUsdcTokenId)).toBe(150_000_000n);

    await send(evmAlice, {
      type: 'r2e',
      data: {
        receivingEntity: ethers.zeroPadValue(rabbyWallet.address, 32),
        tokenId: evmUsdcTokenId,
        amount: 150_000_000n,
      },
    });
    await send(evmAlice, { type: 'j_broadcast', data: {} });
    await syncChain(evmEnv);

    expect(await evmUsdc.balanceOf(rabbyWallet.address)).toBe(900_000_000n);
    expect(await evmAdapter.getReserves(evmAlice.id, evmUsdcTokenId)).toBe(0n);
    expect(position(evmBob).outPeerCredit).toBe(100_000_000n);
  }, 60_000);

  test('Cycle B: TronLink deposits 200 USDC in mode=tron (chainId 31338), pays 50 USDC in XLN, withdraws 150 USDC back to TronLink', async () => {
    const tronWallet = new ethers.Wallet(TRON_KEY, tronAdapter.provider);
    const tronSignerAddr = new ethers.Wallet(ethers.hexlify(getSignerPrivateKey(tronEnv, tronUser.signer))).address;
    const tronSignerBase58 = hexToTronBase58(tronSignerAddr);
    const gasBefore = await tronAdapter.provider.getBalance(tronSignerAddr);
    expect(await tronUsdc.balanceOf(tronWallet.address)).toBe(1_000_000_000n);

    const context = await browser!.newContext({ viewport: { width: 1280, height: 860 } });
    const page = await context.newPage();
    const pageErrors: string[] = [];
    page.on('pageerror', err => pageErrors.push(err.message));
    let tronCalls: string[] = [];
    try {
      await injectRealTronLinkProvider(page, tronAdapter.provider, TRON_KEY, TRON_LOCAL_CHAIN_ID);
      const url =
        `${staticUrl}/?to=${tronUser.id}&hub=${tronHub.id}&chain=${TRON_LOCAL_CHAIN_ID}` +
        `&signer=${tronSignerBase58}&token=USDC&amount=200&gas=25&opened=1&api=${encodeURIComponent(apiUrl)}`;
      await page.goto(url, { waitUntil: 'networkidle' });
      await page.getByTestId('connect-wallet-btn').click();
      await page.getByTestId('wallet-option-tronlink').click();
      await page.getByTestId('wallet-chip').waitFor({ state: 'visible' });
      await page.getByText('1,000 USDC').waitFor({ state: 'visible', timeout: 10_000 });
      await page.getByTestId('submit-topup-btn').click();
      try {
        await page.getByTestId('receipt-card').waitFor({ state: 'visible', timeout: 25_000 });
      } catch (err) {
        const errorText = await page.getByTestId('error-banner').textContent().catch(() => null);
        const snapError = await page.getByTestId('snapshot-error-banner').textContent().catch(() => null);
        const calls = await page.evaluate(() => (window as unknown as { __tronCalls: string[] }).__tronCalls).catch(() => []);
        throw new Error(
          `CYCLE_B_RECEIPT_TIMEOUT: error=${errorText ?? 'none'} snap=${snapError ?? 'none'} calls=${JSON.stringify(calls)} pageErrors=${JSON.stringify(pageErrors)}`,
          { cause: err },
        );
      }
      tronCalls = await page.evaluate(() => (window as unknown as { __tronCalls: string[] }).__tronCalls);
    } finally {
      await context.close();
    }

    expect(tronCalls).toContain('send:approve(address,uint256)');
    expect(tronCalls).toContain('send:processBatch(bytes32,bytes,bytes,uint256)');
    expect(tronCalls.some(call => call.startsWith('gas:'))).toBe(true);
    expect(await tronUsdc.balanceOf(tronWallet.address)).toBe(800_000_000n);
    expect((await tronAdapter.provider.getBalance(tronSignerAddr)) - gasBefore).toBe(25_000_000n * 1_000_000_000_000n);

    // Sync real XLN Runtime watcher & assert TronUser holds exact 200 USDC collateral.
    await syncChain(tronEnv);
    const position = (actor: RegisteredEntity) => {
      const delta = findReplica(tronEnv, actor.id)[1].state.accounts.get(tronHub.id)?.state.deltas.get(tronUsdcTokenId);
      if (!delta) throw new Error(`TRON_DELTA_MISSING:${actor.name}`);
      return deriveDelta(delta, isLeftEntity(actor.id, tronHub.id));
    };
    expect(position(tronUser).outCollateral).toBe(200_000_000n);

    const send = async (actor: RegisteredEntity, ...entityTxs: EntityTx[]) => {
      await processRuntime(tronEnv, [{ entityId: actor.id, signerId: actor.signer, entityTxs }]);
      await converge(tronEnv);
    };
    await send(tronUser, {
      type: 'directPayment',
      data: {
        targetEntityId: tronHub.id,
        tokenId: tronUsdcTokenId,
        amount: 50_000_000n,
        route: [tronUser.id, tronHub.id],
        deliveryMode: 'direct',
      },
    });
    await send(tronHub, {
      type: 'directPayment',
      data: {
        targetEntityId: tronBob.id,
        tokenId: tronUsdcTokenId,
        amount: 50_000_000n,
        route: [tronHub.id, tronBob.id],
        deliveryMode: 'direct',
      },
    });
    expect(position(tronBob).outPeerCredit).toBe(50_000_000n);

    // Withdraw 150 USDC via c2r + r2e directly back to the TronLink wallet address.
    await send(tronUser, {
      type: 'settle_propose',
      data: { counterpartyEntityId: tronHub.id, ops: [{ type: 'c2r', tokenId: tronUsdcTokenId, amount: 150_000_000n }] },
    });
    await send(tronUser, { type: 'settle_execute', data: { counterpartyEntityId: tronHub.id } });
    await send(tronUser, { type: 'j_broadcast', data: {} });
    await syncChain(tronEnv);
    expect(await tronAdapter.getReserves(tronUser.id, tronUsdcTokenId)).toBe(150_000_000n);

    await send(tronUser, {
      type: 'r2e',
      data: {
        receivingEntity: ethers.zeroPadValue(tronWallet.address, 32),
        tokenId: tronUsdcTokenId,
        amount: 150_000_000n,
      },
    });
    await send(tronUser, { type: 'j_broadcast', data: {} });
    await syncChain(tronEnv);

    expect(await tronUsdc.balanceOf(tronWallet.address)).toBe(950_000_000n);
    expect(await tronAdapter.getReserves(tronUser.id, tronUsdcTokenId)).toBe(0n);
    expect(position(tronBob).outPeerCredit).toBe(50_000_000n);
  }, 60_000);
});
