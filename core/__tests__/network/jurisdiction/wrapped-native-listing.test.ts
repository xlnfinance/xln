import { once } from 'node:events';
import { expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ContractFactory, HDNodeWallet, JsonRpcProvider, NonceManager, Wallet, toBeHex, zeroPadValue } from 'ethers';
import weth9 from '../../../../jurisdictions/external/weth9.json';
import { Depository__factory, EntityRegistry__factory, ERC20Mock__factory } from '../../../../jurisdictions/typechain-types';
import { requireBoundaryRecord } from '../../../protocol/boundary-validation';
import { safeStringify } from '../../../protocol/serialization';
import { acquireLocalTestPortLease } from '../../../scripts/e2e/harness/local-test-port-lease';
import { waitForRpcReady } from '../../../scripts/operations/settlement/rpc-settlement-anvil';
import { spawnChain } from '../../../support/process/owned-chain';

const requireString = (value: unknown, code: string): string => {
  if (typeof value !== 'string' || value.length === 0) throw new Error(code);
  return value;
};

type ListedToken = { symbol: string; decimals: number; address?: string; deployTestToken?: true };
const listed = (...tokens: ListedToken[]) => ({ XLN_LISTED_TOKENS: safeStringify(tokens) });

const deployStack = async (rpc: string, chainId: number, key: string, env: Record<string, string>) => {
  const child = Bun.spawn(['bunx', 'hardhat', 'run', 'scripts/deploy-stack.cjs', '--network', 'stack-manager', '--no-compile'], {
    cwd: join(process.cwd(), 'jurisdictions'),
    stdout: 'pipe',
    stderr: 'pipe',
    timeout: 50_000,
    env: {
      ...process.env,
      DEPLOYER_PRIVATE_KEY: key,
      XLN_STACK_MANAGER_RPC_URL: rpc,
      XLN_STACK_MANAGER_CHAIN_ID: String(chainId),
      XLN_FOUNDATION_ADDRESS: '',
      XLN_FOUNDATION_BOARD_JSON: '',
      XLN_FOUNDATION_SIGNER_KEYS: '',
      XLN_FOUNDATION_TOKEN_LISTING_HANKO_JSON: '',
      XLN_LISTED_TOKENS: '',
      XLN_DEPLOY_OUTPUT: '',
      ...env,
    },
  });
  const [code, stdout, stderr] = await Promise.all([
    child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
  ]);
  return { code, stdout, stderr };
};

test('stack-manager CLI rejects invalid genesis inputs before consuming a nonce on chain ID 1', async () => {
  const lease = await acquireLocalTestPortLease({ requiredOffsets: [0] });
  const rpc = `http://127.0.0.1:${lease.basePort}`;
  const node = spawnChain(['--host', '127.0.0.1', '--port', String(lease.basePort), '--chain-id', '1'], {
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  const provider = new JsonRpcProvider(rpc);
  const work = await mkdtemp(join(tmpdir(), 'xln-deploy-preflight-'));
  try {
    await waitForRpcReady(rpc, 5_000);
    const wallet = HDNodeWallet.fromPhrase('test test test test test test test test test test test junk').connect(provider);
    const factory = new ERC20Mock__factory(new NonceManager(wallet));
    const usd = await factory.deploy('USD', 'USD', 6, 1);
    const otherUsd = await factory.deploy('Other', 'OTHER', 6, 1);
    const wrapped = await new ContractFactory(weth9.abi, weth9.bytecode, factory.runner).deploy();
    await Promise.all([usd.waitForDeployment(), otherUsd.waitForDeployment(), wrapped.waitForDeployment()]);
    const stablecoin = await usd.getAddress();
    const cosigner = Wallet.createRandom();
    const other = cosigner.address;
    const board = safeStringify({ entityIds: [wallet.address, other], votingPowers: [1, 1], votingThreshold: 2 });
    const quorum = {
      XLN_FOUNDATION_BOARD_JSON: board,
      XLN_FOUNDATION_SIGNER_KEYS: [wallet.privateKey, cosigner.privateKey].join(','),
    };
    const usdt = { symbol: 'USDT', decimals: 6, address: stablecoin };
    const weth = { symbol: 'WETH', decimals: 18, address: await wrapped.getAddress() };
    const cases: Array<[Record<string, string>, string]> = [
      [{ XLN_LISTED_TOKENS: '' }, 'LISTED_TOKENS_USDT_FIRST_REQUIRED'],
      [listed(weth, usdt), 'LISTED_TOKENS_USDT_FIRST_REQUIRED'],
      [listed({ symbol: 'USDT', decimals: 6, deployTestToken: true }), 'LISTED_TOKEN_ADDRESS_REQUIRED:USDT'],
      [listed({ ...usdt, address: other }), 'USDT_CODE_MISSING'],
      [listed({ ...usdt, address: weth.address }), 'USDT_DECIMALS_MISMATCH'],
      [listed(usdt, { ...weth, address: stablecoin }), 'LISTED_TOKEN_DUPLICATE:WETH'],
      [listed(usdt, { ...weth, address: other }), 'WETH_CODE_MISSING'],
      [listed(usdt, { ...weth, address: await otherUsd.getAddress() }), 'WETH_DECIMALS_MISMATCH'],
      [listed(usdt, weth, { symbol: 'USDC', decimals: 6, address: other }), 'USDC_CODE_MISSING'],
      [{ XLN_FOUNDATION_BOARD_JSON: '{}' }, 'FOUNDATION_BOARD_ENTITY_IDS_REQUIRED'],
      [{ XLN_FOUNDATION_ADDRESS: other }, 'FOUNDATION_BINDING_SIGNER_MISMATCH'],
      [{ ...quorum, XLN_FOUNDATION_ADDRESS: other }, 'FOUNDATION_BINDING_SIGNER_MISMATCH'],
      [{ XLN_FOUNDATION_BOARD_JSON: board }, 'FOUNDATION_SIGNER_KEYS_REQUIRED'],
      [{ XLN_FOUNDATION_BOARD_JSON: board, XLN_FOUNDATION_SIGNER_KEYS: wallet.privateKey }, 'FOUNDATION_SIGNER_QUORUM_NOT_MET'],
      [{ XLN_FOUNDATION_TOKEN_LISTING_HANKO_JSON: safeStringify({ [stablecoin.toLowerCase()]: '0x01' }) },
        'FOUNDATION_TOKEN_LISTING_HANKO_INVALID'],
    ];
    const nonce = await provider.send('eth_getTransactionCount', [wallet.address, 'pending']);
    const output = join(work, 'deployment.json');
    for (const [inputs, expected] of cases) {
      const { code, stderr } = await deployStack(rpc, 1, wallet.privateKey, {
        ...listed(usdt), XLN_DEPLOY_OUTPUT: output, ...inputs,
      });
      expect(code).not.toBe(0);
      expect(stderr).toContain(expected);
      expect(await provider.send('eth_getTransactionCount', [wallet.address, 'pending'])).toBe(nonce);
      expect(await Bun.file(output).exists()).toBe(false);
    }
    const valid = await deployStack(rpc, 1, wallet.privateKey, {
      ...listed(usdt),
      ...quorum,
      XLN_DEPLOY_OUTPUT: output,
    });
    if (valid.code !== 0) throw new Error(`CONFIGURED_STACK_DEPLOY_FAILED:${valid.stderr}`);
    const manifest = requireBoundaryRecord(await Bun.file(output).json(), 'CONFIGURED_STACK_MANIFEST_INVALID');
    const registered = requireBoundaryRecord(manifest['registeredTokens'], 'CONFIGURED_STACK_TOKENS_INVALID');
    expect(registered['USDT']).toEqual({ tokenId: 1, address: stablecoin, decimals: 6 });
    console.log(`STACK_PREFLIGHT: ${cases.length} rejected configurations, pending deployer nonce stayed ${Number(nonce)}`);
  } finally {
    provider.destroy();
    const ended = once(node, 'exit');
    node.kill('SIGTERM');
    await ended;
    lease.release();
    await rm(work, { recursive: true, force: true });
  }
}, 60_000);

test('real WETH backing and Foundation listings retain exact assets and sequential authority', async () => {
  const work = await mkdtemp(join(tmpdir(), 'xln-wrapped-listing-'));
  const lease = await acquireLocalTestPortLease({ requiredOffsets: [0] });
  const rpc = `http://127.0.0.1:${lease.basePort}`;
  const key = HDNodeWallet.fromPhrase('test test test test test test test test test test test junk').privateKey;
  const node = spawnChain(
    ['--host', '127.0.0.1', '--port', String(lease.basePort), '--chain-id', '31337', '--block-time', '1'],
    { stdio: ['ignore', 'ignore', 'inherit'] },
  );
  const provider = new JsonRpcProvider(rpc);
  try {
    await waitForRpcReady(rpc, 5_000);
    const signer = new NonceManager(new Wallet(key, provider));
    const owner = await signer.getAddress();
    const wrapped = await new ContractFactory(weth9.abi, weth9.bytecode, signer).deploy();
    await wrapped.waitForDeployment();
    const address = await wrapped.getAddress();
    expect(await provider.getCode(address)).toBe(weth9.deployedBytecode);
    const deposited = await (await wrapped.getFunction('deposit')({ value: 2n * 10n ** 18n })).wait();
    if (!deposited || deposited.status !== 1) throw new Error('WETH_DEPOSIT_FAILED');
    expect(await wrapped.getFunction('balanceOf')(owner)).toBe(2n * 10n ** 18n);
    expect(await wrapped.getFunction('totalSupply')()).toBe(2n * 10n ** 18n);
    expect(await provider.getBalance(address, deposited.blockNumber)).toBe(2n * 10n ** 18n);
    const nativeBefore = await provider.getBalance(owner, deposited.blockNumber);
    const withdrawn = await (await wrapped.getFunction('withdraw')(10n ** 18n)).wait();
    if (!withdrawn || withdrawn.status !== 1) throw new Error('WETH_WITHDRAWAL_FAILED');
    expect(await provider.getBalance(owner, withdrawn.blockNumber)).toBe(nativeBefore + 10n ** 18n - withdrawn.fee);
    expect(await provider.getBalance(address, withdrawn.blockNumber)).toBe(10n ** 18n);
    expect(await wrapped.getFunction('balanceOf')(owner)).toBe(10n ** 18n);
    expect(await wrapped.getFunction('totalSupply')()).toBe(10n ** 18n);

    const usdc = await new ERC20Mock__factory(signer).deploy('USD Coin', 'USDC', 6, 1);
    await usdc.waitForDeployment();
    const usdcAddress = await usdc.getAddress();

    const output = join(work, 'deployment.json');
    const { code, stdout, stderr } = await deployStack(rpc, 31337, key, {
      ...listed(
        { symbol: 'USDT', decimals: 6, deployTestToken: true },
        { symbol: 'WETH', decimals: 18, address },
        { symbol: 'USDC', decimals: 6, address: usdcAddress },
      ),
      XLN_DEPLOY_OUTPUT: output,
    });
    if (code !== 0) throw new Error(`WRAPPED_LISTING_DEPLOY_FAILED:${code}\n${stdout}\n${stderr}`);
    const deployment = requireBoundaryRecord(await Bun.file(output).json(), 'WRAPPED_DEPLOYMENT_INVALID');
    const registered = requireBoundaryRecord(deployment['registeredTokens'], 'WRAPPED_REGISTRY_MISSING');
    expect(registered['WETH']).toEqual({ address, tokenId: 2, decimals: 18 });
    expect(registered['USDC']).toEqual({ address: usdcAddress, tokenId: 3, decimals: 6 });
    const contracts = requireBoundaryRecord(deployment['contracts'], 'WRAPPED_CONTRACTS_MISSING');
    const ep = EntityRegistry__factory.connect(requireString(contracts['entityRegistry'], 'WRAPPED_EP'), provider);
    const dep = Depository__factory.connect(requireString(contracts['depository'], 'WRAPPED_DEP'), provider);
    expect(await ep.shareDepository()).toBe(await dep.getAddress());
    // Genesis authority lists USDT, WETH and USDC in this order. A stale/replayed
    // Foundation Hanko cannot authorize another asset or consume a fourth nonce.
    expect(await ep.entityActionNonces(zeroPadValue(toBeHex(1), 32))).toBe(3n);
    expect(await dep.getTokensLength()).toBe(4n);
    for (const [symbol, tokenId] of [
      ['USDT', 1],
      ['WETH', 2],
      ['USDC', 3],
    ] as const) {
      const metadata = requireBoundaryRecord(registered[symbol], `WRAPPED_${symbol}_MISSING`);
      const token = await dep._tokens(tokenId);
      expect(metadata['tokenId']).toBe(tokenId);
      expect(token.contractAddress).toBe(metadata['address']);
      expect(token.tokenType).toBe(0n);
      expect(token.externalTokenId).toBe(0n);
    }
    const evidence = requireBoundaryRecord(deployment['evmContracts'], 'WRAPPED_RECEIPTS_MISSING');
    const later = evidence['laterRegistrations'];
    if (!Array.isArray(later)) throw new Error('WRAPPED_LATER_REGISTRATIONS_MISSING');
    expect(later).toHaveLength(2);
    for (const [index, value] of [evidence['stablecoinRegistration'], ...later].entries()) {
      const entry = requireBoundaryRecord(value, `WRAPPED_REGISTRATION_${index + 1}_MISSING`);
      const receipt = await provider.getTransactionReceipt(requireString(entry['transactionHash'], 'WRAPPED_TX'));
      if (!receipt) throw new Error(`WRAPPED_RECEIPT_MISSING:${index + 1}`);
      expect(receipt.status).toBe(1);
      expect(receipt.blockNumber).toBe(entry['blockNumber']);
    }
    console.log(
      'WRAPPED_NATIVE_LISTING:' +
        safeStringify({
          address,
          deposited: deposited.hash,
          withdrawn: withdrawn.hash,
          retainedSupply: 10n ** 18n,
          registeredTokens: registered,
          foundationNonce: 3,
          evidence,
        }),
    );
  } finally {
    provider.destroy();
    const ended = once(node, 'exit');
    node.kill('SIGTERM');
    await ended;
    lease.release();
    await rm(work, { recursive: true, force: true });
  }
}, 60_000);
