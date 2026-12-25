import { describe, expect, test } from 'bun:test';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { validateJurisdictionsDataValue } from '../../../jurisdiction/adapter/kernel/jurisdiction-loader';
import { validateRuntimeTx } from '../../../runtime/decode/runtime-tx';

const repoRoot = process.cwd();
const require = createRequire(import.meta.url);
type EvmToken = { symbol: string; decimals: number; address?: string; deployTestToken?: true };
const chainMatrix = require('../../../../jurisdictions/scripts/deploy-chain-matrix.cjs') as {
  jurisdictionEntry(result: Record<string, unknown>): Record<string, unknown>;
  evmTokensFor(chain: Record<string, unknown>, env?: Record<string, string | undefined>): EvmToken[];
  preflightEvmToken(
    chain: Record<string, unknown>,
    url: string,
    token: EvmToken,
    rpcCall: (url: string, method: string, params: unknown[]) => Promise<unknown>,
  ): Promise<void>;
  preflightTronToken(
    chain: Record<string, unknown>,
    tronWeb: { address: { toHex(value: string): string; fromHex(value: string): string } },
    token: { symbol: string; decimals: number; base58: string; hex41: string; evm: string },
    reader: {
      getContract(address: string): Promise<Record<string, unknown>>;
      readDecimals(address: string): Promise<Record<string, unknown>>;
    },
  ): Promise<void>;
  profiles: Record<'testnet' | 'mainnet', {
    ethereum: Record<string, unknown> & { tokens: EvmToken[] };
    tron: Record<string, unknown> & {
      id: string;
      tokens: [{ symbol: string; decimals: number; address: { base58: string; hex41: string; evm: string } }];
    };
  }>;
};
const readRpcAdapterSource = (): string =>
  [
    'chain-ids.ts',
    'rpc-public.ts',
    'rpc/rpc-adapter.ts',
    'rpc/rpc-lifecycle.ts',
    'rpc/rpc-chain-io.ts',
    'rpc/rpc-finality.ts',
    'rpc/rpc-reads.ts',
    'rpc/wallet/rpc-wallet-writes.ts',
  ]
    .map(file => readFileSync(join(repoRoot, 'core/jurisdiction/adapter', file), 'utf8'))
    .join('\n');

describe('mainnet chain deployment wiring', () => {
  test('the deployed Sepolia graph produces a loadable Runtime configuration without losing library evidence', () => {
    const deployment = JSON.parse(
      readFileSync(join(repoRoot, 'jurisdictions/deployments/ethereum-sepolia.json'), 'utf8'),
    );
    const configured = JSON.parse(readFileSync(join(repoRoot, 'jurisdictions/jurisdictions.json'), 'utf8'));
    const chain = configured.jurisdictions['ethereum-sepolia'];
    const entry = chainMatrix.jurisdictionEntry({ ...deployment, chain, preflight: { url: chain.rpc } });
    const output = {
      version: '1',
      lastUpdated: configured.lastUpdated,
      jurisdictions: { 'ethereum-sepolia': entry },
      defaults: configured.defaults,
    };
    expect(() => validateJurisdictionsDataValue(output)).not.toThrow();
    expect(() =>
      validateRuntimeTx(
        {
          type: 'importJ',
          data: {
            name: entry.name,
            chainId: entry.chainId,
            ticker: 'XLN',
            rpcs: [entry.rpc],
            blockTimeMs: entry.blockTimeMs,
            entityRegistryDeploymentBlock: entry.entityRegistryDeploymentBlock,
            contracts: entry.contracts,
          },
        },
        'DEPLOYED_J_IMPORT',
      ),
    ).not.toThrow();
    expect(entry.evmContracts).toEqual(deployment.evmContracts);
    expect(entry.contracts).toEqual({
      account: deployment.contracts.account,
      entityRegistry: deployment.contracts.entityRegistry,
      depository: deployment.contracts.depository,
      clauseEvaluator: deployment.contracts.clauseEvaluator,
    });
  });

  test('deployment configuration preserves every confirmed token listing and rejects absent registry evidence', () => {
    const deployment = JSON.parse(
      readFileSync(join(repoRoot, 'jurisdictions/deployments/ethereum-sepolia.json'), 'utf8'),
    );
    const chain = chainMatrix.profiles.mainnet.ethereum;
    const registeredTokens = Object.fromEntries(chain.tokens.map(({ symbol, ...token }, index) =>
      [symbol, { ...token, tokenId: index + 1 }]));
    const result = { ...deployment, chain, preflight: { url: 'https://rpc.invalid' }, registeredTokens };
    const entry = chainMatrix.jurisdictionEntry(result);
    expect(entry.tokens).toEqual(
      Object.fromEntries(
        Object.entries(registeredTokens).map(([symbol, token]) => [
          symbol,
          { symbol, ...(token as Record<string, unknown>) },
        ]),
      ),
    );
    expect(entry.status).toBe('pending');
    expect(() => chainMatrix.jurisdictionEntry({ ...result, registeredTokens: undefined })).toThrow(
      'DEPLOYED_TOKEN_REGISTRY_MISSING',
    );
  });

  test('lists USDT, WETH and USDC in this order on Ethereum and USDT alone on TRON', () => {
    const { mainnet, testnet } = chainMatrix.profiles;
    expect(chainMatrix.evmTokensFor(mainnet.ethereum, {})).toEqual([
      { symbol: 'USDT', decimals: 6, address: '0xdAC17F958D2ee523a2206206994597C13D831ec7' },
      { symbol: 'WETH', decimals: 18, address: '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2' },
      { symbol: 'USDC', decimals: 6, address: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48' },
    ]);
    expect(chainMatrix.evmTokensFor(testnet.ethereum, {})).toEqual([
      { symbol: 'USDT', decimals: 6, deployTestToken: true },
      { symbol: 'WETH', decimals: 18, address: '0xfFf9976782d46CC05630D1f6eBAb18b2324d6B14' },
      { symbol: 'USDC', decimals: 6, address: '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238' },
    ]);
    const configured = '0x1000000000000000000000000000000000000001';
    expect(chainMatrix.evmTokensFor(testnet.ethereum, { ETH_SEPOLIA_USDT: configured })[0]).toEqual(
      { symbol: 'USDT', decimals: 6, address: configured },
    );
    expect([mainnet.tron, testnet.tron].map(chain => chain.tokens.map(token => [token.symbol, token.decimals])))
      .toEqual([[['USDT', 6]], [['USDT', 6]]]);
  });

  test('root scripts expose the chain matrix and alias', () => {
    const pkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')) as {
      scripts: Record<string, string>;
    };
    expect(pkg.scripts['contracts:tron:compile']).toContain('bun scripts/compile-tron.cjs --all');
    expect(pkg.scripts['deploy:chains:testnet']).toContain('deploy-chain-matrix.cjs --profile=testnet');
    expect(pkg.scripts['deploy:chains:mainnet']).toContain('deploy-chain-matrix.cjs --profile=mainnet');
    expect(pkg.scripts['deploy:mainnets']).toBe('bun run deploy:chains:mainnet');
  });

  // Each CLI invocation owns its own deadline. A slow entry point must not consume another's budget.
  for (const [directory, script] of [
    ['.', 'deploy:mainnets'],
    ['.', 'deploy:chains:mainnet'],
    ['jurisdictions', 'deploy:chains:mainnet'],
  ] as const) {
    for (const flag of ['', '--dry-run', '--yes']) {
      test(`mainnet confirmation guard for ${directory}/${script} ${flag || 'without flags'}`, () => {
        const root = mkdtempSync(join(tmpdir(), 'xln-matrix-confirm-'));
        const contracts = join(root, 'jurisdictions');
        try {
          mkdirSync(contracts);
          for (const dir of ['.', 'jurisdictions']) {
            copyFileSync(join(repoRoot, dir, 'package.json'), join(root, dir, 'package.json'));
          }
          symlinkSync(join(repoRoot, 'jurisdictions/scripts'), join(contracts, 'scripts'), 'dir');
          // Stop at chain selection before any RPC, credential read or deployment.
          const args = [process.execPath, 'run', script, '--chain=confirmation-test'];
          if (flag) args.push(flag);
          const result = Bun.spawnSync(args, {
            cwd: join(root, directory),
            env: { PATH: dirname(process.execPath) },
            timeout: 4_000,
          });
          expect(result.exitCode).toBe(1);
          expect(result.stderr.toString()).toContain(
            flag ? 'Error: Unknown --chain=confirmation-test' : 'Error: Mainnet deployment requires --yes',
          );
        } finally {
          rmSync(root, { recursive: true, force: true });
        }
      });
    }
  }

  test('canonical EVM deploy pins the configured stablecoin to tokenId 1 before publishing', () => {
    const script = readFileSync(join(repoRoot, 'jurisdictions/scripts/deploy-stack.cjs'), 'utf8');
    expect(script).not.toContain('ID will be assigned on first use');
    expect(script).toMatch(/getTokensLength\s*\(/);
    expect(script).toMatch(/tokenId\s*!==\s*index \+ 1/);
  });

  test('every mainnet token is validated before the first deployment command', async () => {
    const script = readFileSync(join(repoRoot, 'jurisdictions/scripts/deploy-chain-matrix.cjs'), 'utf8');
    const chain = chainMatrix.profiles.mainnet.ethereum;
    const usdt = chainMatrix.evmTokensFor(chain, {})[0]!;

    const calls: Array<{ method: string; params: unknown[] }> = [];
    await chainMatrix.preflightEvmToken(chain, 'https://rpc.invalid', usdt, async (_url, method, params) => {
      calls.push({ method, params });
      if (method === 'eth_getCode') return '0x6000';
      if (method === 'eth_call') return `0x${'6'.padStart(64, '0')}`;
      throw new Error(`unexpected method ${method}`);
    });
    expect(calls).toEqual([
      { method: 'eth_getCode', params: [usdt.address, 'latest'] },
      { method: 'eth_call', params: [{ to: usdt.address, data: '0x313ce567' }, 'latest'] },
    ]);
    expect(script.indexOf('await preflightEvmToken(chain, preflight.url, token);')).toBeLessThan(
      script.indexOf("run('bunx', ['hardhat', 'compile'])"),
    );
    expect(script).toContain('await preflightEvmToken(chain, preflight.url, token);');
    expect(script).toContain('XLN_LISTED_TOKENS: JSON.stringify(tokens)');

    const missingCodeCalls: string[] = [];
    await expect(
      chainMatrix.preflightEvmToken(chain, 'https://rpc.invalid', usdt, async (_url, method) => {
        missingCodeCalls.push(method);
        return '0x';
      }),
    ).rejects.toThrow(`EVM_USDT_CODE_MISSING:ethereum-mainnet:${usdt.address}`);
    expect(missingCodeCalls).toEqual(['eth_getCode']);

    const [, weth, usdc] = chain.tokens;
    for (const [tokens, refusal] of [
      [[{ ...usdt, address: 'not-an-address' }, weth, usdc], 'LISTED_TOKEN_ADDRESS_INVALID:USDT'],
      [[{ symbol: 'USDT', decimals: 6 }, weth, usdc], 'LISTED_TOKEN_ADDRESS_REQUIRED:USDT'],
      [[usdt, weth, { ...usdc, address: usdt.address }], 'LISTED_TOKEN_DUPLICATE:USDC'],
      [[usdc, weth, usdt], 'LISTED_TOKENS_USDT_FIRST_REQUIRED'],
    ] as const) {
      expect(() => chainMatrix.evmTokensFor({ ...chain, tokens }, {})).toThrow(refusal);
    }
  });

  test('EVM deployment evidence retains every linked contract receipt and watcher start block', () => {
    const stack = readFileSync(join(repoRoot, 'jurisdictions/scripts/deploy-stack.cjs'), 'utf8');
    const matrix = readFileSync(join(repoRoot, 'jurisdictions/scripts/deploy-chain-matrix.cjs'), 'utf8');
    expect(stack).toContain('deploymentEvidence');
    expect(stack).toContain('hankoVerifier: hankoVerifierAddr');
    expect(stack).toContain('entityRegistryDeploymentBlock: entityRegistryDeployment.deploymentBlock');
    expect(stack).toContain('evmContracts:');
    expect(stack).toContain('transactionHash: transaction.hash');
    expect(stack).toContain('LISTED_TOKEN_ID_MISMATCH');
    expect(stack).toMatch(/\bregisteredTokens\s*[:,]/);
    expect(matrix).toContain('result.evmContracts ? { evmContracts: result.evmContracts }');
    expect(matrix).toContain('...existingDeployments');
    expect(matrix).toContain("run('bunx', ['hardhat', 'compile'])");
    expect(matrix).toContain("run('bunx', ['hardhat', 'run'");
  });

  test('hardhat has explicit Ethereum testnet and mainnet networks', () => {
    const config = readFileSync(join(repoRoot, 'jurisdictions/hardhat.config.ts'), 'utf8');
    expect(config).toContain("'ethereum-sepolia'");
    expect(config).toContain("requiredRpcPlaceholder('ETH_SEPOLIA_RPC')");
    expect(config).toContain('chainId: 11155111');
    expect(config).toContain("'ethereum-mainnet'");
    expect(config).toContain("requiredRpcPlaceholder('ETH_MAINNET_RPC')");
    expect(config).toContain('chainId: 1');
    expect(config).toContain('DEPLOYER_PRIVATE_KEY');
    expect(config).toContain('key.startsWith("0x") ? key : `0x${key}`');
  });

  test('hardhat 3 TypeScript tests use the ESM loader', () => {
    const pkg = JSON.parse(readFileSync(join(repoRoot, 'jurisdictions/package.json'), 'utf8')) as {
      type?: string;
    };
    const tsconfig = JSON.parse(readFileSync(join(repoRoot, 'jurisdictions/tsconfig.json'), 'utf8')) as {
      compilerOptions: { module: string; moduleResolution: string };
    };
    expect(pkg.type).toBe('module');
    expect(tsconfig.compilerOptions.module).toBe('esnext');
    expect(tsconfig.compilerOptions.moduleResolution).toBe('bundler');
  });

  test('chain matrix deploys real TRON profile through TronWeb and public TRON chain IDs', () => {
    const script = readFileSync(join(repoRoot, 'jurisdictions/scripts/deploy-chain-matrix.cjs'), 'utf8');
    expect(script).toContain("const { TronWeb } = require('tronweb');");
    expect(script).toContain('chainId: 728126428');
    expect(script).toContain('chainId: 3448148188');
    expect(script).toContain('TRON_MAINNET_RPC');
    expect(script).toContain('TRON_NILE_RPC');
    expect(script).toContain('TRONGRID_API_KEY');
    expect(script).toContain('TRON_MAINNET_USDT');
    expect(script).toContain("base58: 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t'");
    expect(script).toContain("base58: 'TXYZopYRdj2D9XRtbG411XZZ3kM5VkAeBf'");
    expect(script).toContain("'ClauseEvaluator', 'HankoVerifier', 'EntityRegistryOps']");
    expect(script).toContain('{ HankoVerifier: hankoVerifier, EntityRegistryOps: entityRegistryOps }');
    expect(script).toContain('hankoVerifier: hankoVerifier.evm');
    expect(script).toContain('hankoVerifier,');
    expect(script).toContain('[entityRegistry.base58, clauseEvaluator.base58]');
    expect(script).not.toContain('disputeDelayBlocks');
    expect(script).not.toContain('TRON_DISPUTE_DELAY_MISMATCH');
    // USDT is listed through the Foundation lane; the deployer key holds no Depository listing power.
    expect(script).not.toMatch(/depositoryContract\s*\.registerExternalToken\(/);
    expect(script).toMatch(/entityRegistryContract\s*\.foundationRegisterExternalToken\(/);
    expect(script).toContain("require('./foundation-hanko.cjs')");
    expect(script).toContain('TRON_TOKEN_REGISTRATION_MISMATCH');
    expect(script).toContain('Mainnet deployment requires --yes');
    expect(script).toContain('DEPLOYMENT_ALREADY_EXISTS');
    expect(script).toContain('without explicit --replace');
    expect(script).toContain('patchLinkReferences');
    expect(script).toContain('TRON bytecode still contains unresolved library link placeholders');
  });

  test('TRON stablecoin is read-only validated before dry-run, key access, compile, or broadcast', async () => {
    const script = readFileSync(join(repoRoot, 'jurisdictions/scripts/deploy-chain-matrix.cjs'), 'utf8');
    const chain = chainMatrix.profiles.mainnet.tron;
    const { address, ...token } = chain.tokens[0];
    const stablecoin = { ...token, ...address };
    const tronWeb = {
      address: {
        toHex: (value: string) => (value === stablecoin.base58 ? stablecoin.hex41.slice(2) : value.replace(/^0x/, '')),
        fromHex: (value: string) =>
          value.toLowerCase() === stablecoin.hex41.slice(2).toLowerCase() ? stablecoin.base58 : `T-${value}`,
      },
    };
    const calls: string[] = [];
    const reader = {
      getContract: async (address: string) => {
        calls.push(`contract:${address}`);
        return { contract_address: stablecoin.hex41.slice(2), bytecode: '6000' };
      },
      readDecimals: async (address: string) => {
        calls.push(`decimals:${address}`);
        return {
          result: { result: true },
          constant_result: ['6'.padStart(64, '0')],
        };
      },
    };

    await chainMatrix.preflightTronToken(chain, tronWeb, stablecoin, reader);
    expect(calls).toEqual([`contract:${stablecoin.base58}`, `decimals:${stablecoin.base58}`]);
    await expect(
      chainMatrix.preflightTronToken(chain, tronWeb, stablecoin, {
        ...reader,
        getContract: async () => ({ contract_address: stablecoin.hex41.slice(2), bytecode: '' }),
      }),
    ).rejects.toThrow(`TRON_USDT_CODE_MISSING:${chain.id}:${stablecoin.base58}`);
    await expect(
      chainMatrix.preflightTronToken(chain, tronWeb, stablecoin, {
        ...reader,
        getContract: async () => ({ contract_address: `41${'00'.repeat(20)}`, bytecode: '6000' }),
      }),
    ).rejects.toThrow(`TRON_USDT_CONTRACT_IDENTITY_MISMATCH:${chain.id}`);
    await expect(
      chainMatrix.preflightTronToken(chain, tronWeb, stablecoin, {
        ...reader,
        readDecimals: async () => ({
          result: { result: true },
          constant_result: ['12'.padStart(64, '0')],
        }),
      }),
    ).rejects.toThrow(`TRON_USDT_DECIMALS_MISMATCH:${chain.id}:expected=6:actual=18`);
    await expect(
      chainMatrix.preflightTronToken(chain, tronWeb, stablecoin, {
        ...reader,
        readDecimals: async () => ({
          result: { result: false },
          constant_result: [],
        }),
      }),
    ).rejects.toThrow(`TRON_USDT_DECIMALS_CALL_FAILED:${chain.id}:${stablecoin.base58}`);
    await expect(
      chainMatrix.preflightTronToken(chain, tronWeb, stablecoin, {
        ...reader,
        readDecimals: async () => ({
          result: { result: true },
          constant_result: ['06'],
        }),
      }),
    ).rejects.toThrow(`TRON_USDT_DECIMALS_RESPONSE_INVALID:${chain.id}:${stablecoin.base58}`);

    const preflightIndex = script.indexOf("await preflightTronToken(chain, readOnlyTronWeb, token);");
    expect(preflightIndex).toBeGreaterThan(-1);
    expect(preflightIndex).toBeLessThan(script.indexOf('if (options.dryRun)', preflightIndex));
    expect(preflightIndex).toBeLessThan(script.indexOf('const privateKey = requireHexPrivateKey()', preflightIndex));
    expect(preflightIndex).toBeLessThan(script.indexOf("run('bun', ['scripts/compile-tron.cjs'", preflightIndex));
    const authorization = script.indexOf('preflightFoundationListingAuth(', preflightIndex);
    expect(authorization).toBeGreaterThan(preflightIndex);
    expect(script.indexOf('await createTronStack(deploy,', authorization)).toBeGreaterThan(authorization);
  });

  test('TRON compiler uses pinned standard-json solc artifacts outside git', () => {
    const compile = readFileSync(join(repoRoot, 'jurisdictions/scripts/compile-tron.cjs'), 'utf8');
    const ignore = readFileSync(join(repoRoot, 'jurisdictions/.gitignore'), 'utf8');
    const manifest = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'));
    expect(manifest.devDependencies.solc).toMatch(/^\d+\.\d+\.\d+$/);
    expect(compile).toMatch(
      /readFileSync\(path\.join\(workspaceRoot, 'package\.json'\), 'utf8'\)\)\.devDependencies\s*\.solc/,
    );
    expect(compile).toContain('TRON_SOLC_PIN_INVALID');
    expect(compile).toContain("[solcCli, '--standard-json']");
    expect(compile).toContain('TRON_SOLC_VERSION_MISMATCH');
    expect(compile).toContain('viaIR: true');
    expect(compile).toContain("evmVersion: 'cancun'");
    expect(ignore).toContain('/build-tron');
  });

  test('Hardhat, Foundry and the TRON build name one EVM target', () => {
    const configured = (file: string, pattern: RegExp): string[] =>
      [...readFileSync(join(repoRoot, 'jurisdictions', file), 'utf8').matchAll(pattern)].map(match => String(match[1]));
    expect({
      hardhat: configured('hardhat.config.ts', /evmVersion: '(\w+)'/g),
      foundry: configured('foundry.toml', /^evm_version = "(\w+)"/gm),
      tron: configured('scripts/compile-tron.cjs', /evmVersion: '(\w+)'/g),
    }).toEqual({ hardhat: ['cancun'], foundry: ['cancun'], tron: ['cancun'] });
  });

  test('TRON RPC watcher reads the SolidityNode solidified head instead of guessing a depth', () => {
    const rpc = readRpcAdapterSource();
    expect(rpc).toContain('const TRON_CHAIN_IDS = new Set<number>([728126428, 3448148188])');
    expect(rpc).toContain('/walletsolidity/getnowblock');
    expect(rpc).toContain('TRON_CONFIRMATION_DEPTH_FORBIDDEN');
    expect(rpc).toContain(
      "config.mode === 'tron' ? readTronSolidifiedBlockNumber(config, provider) : readCurrentBlockNumber()",
    );
    expect(rpc).toContain("provider.send('eth_getBlockByNumber', [ethers.toQuantity(header.blockNumber), false])");
    expect(rpc).toContain('parseNativeTronHeader(rawPayload)');
    expect(rpc).toContain('assertTronRpcHeaderBinding(header, rpcBlock)');
    expect(rpc).not.toContain('TRON_FINALITY_DEPTH');
  });

  test('TRON Nile read smoke is watch-only and requires a key only for writes', () => {
    const smoke = readFileSync(join(repoRoot, 'core/scripts/operations/production/tron-nile-smoke.ts'), 'utf8');
    expect(smoke).toContain('!privateKey ? { watchOnly: true }');
    expect(smoke).toContain('TRON_NILE_PRIVATE_KEY_REQUIRED_FOR_WRITE');
    expect(smoke).not.toContain('DEFAULT_PRIVATE_KEY');
    expect(smoke).not.toContain('--use-public-dev-key');
  });
});
