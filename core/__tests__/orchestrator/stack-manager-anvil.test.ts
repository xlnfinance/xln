import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { afterEach, describe, expect, test } from 'bun:test';
import { ContractFactory, JsonRpcProvider, Wallet, getBytes, keccak256 } from 'ethers';
import { copyFile, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildStackManagerChildEnv, deployJurisdictionStack } from '../../jurisdiction/adapter/stack-manager/deploy';
import { decodeDeployJurisdictionStackRequest } from '../../jurisdiction/adapter/stack-manager/validation';
import { validateJurisdictionsDataValue } from '../../jurisdiction/adapter/kernel/jurisdiction-loader';
import { readCompilerBytecodeEvidence } from '../../jurisdiction/adapter/stack-manager/compiler-bytecode';
import { safeStringify } from '../../protocol/serialization';
import { spawnChain } from '../../support/process/owned-chain';

const ANVIL_PRIVATE_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const anvilProcesses: ChildProcess[] = [];

const reservePort = async (): Promise<number> => {
  const reservation = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('reserved') });
  const port = reservation.port;
  await reservation.stop(true);
  if (port === undefined) throw new Error('ANVIL_TEST_PORT_MISSING');
  return port;
};

const waitForAnvil = async (rpcUrl: string): Promise<void> => {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      const response = await fetch(rpcUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}',
      });
      if (response.ok) return;
    } catch {
      // The isolated node has not opened its socket yet.
    }
    await Bun.sleep(25);
  }
  throw new Error('STACK_MANAGER_ANVIL_START_TIMEOUT');
};

const startAnvil = async () => {
  const port = await reservePort();
  const rpcUrl = `http://127.0.0.1:${port}`;
  const child = spawnChain([
    '--host', '127.0.0.1', '--port', String(port), '--chain-id', '31337',
    '--block-gas-limit', '60000000', '--silent',
  ], { stdio: 'ignore' });
  anvilProcesses.push(child);
  await waitForAnvil(rpcUrl);
  return { port, rpcUrl };
};

afterEach(async () => {
  for (const child of anvilProcesses.splice(0)) {
    const ended = once(child, 'exit');
    child.kill('SIGTERM');
    await ended;
  }
});

describe('Stack Manager real Anvil deployment', () => {
  test('enforces EIP-170 for the local production deployment', async () => {
    const { rpcUrl } = await startAnvil();
    // Read the native error because ethers normalizes CREATE size failures to CALL_EXCEPTION.
    const create = async (length: number) => {
      const data = '0x61' + length.toString(16) + '6000f3';
      const response = await fetch(rpcUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: safeStringify({ jsonrpc: '2.0', id: 1, method: 'eth_call', params: [{ data }, 'latest'] }),
      });
      return await response.json() as { result?: string; error?: { message: string } };
    };
    expect((await create(24_576)).result).toHaveLength(24_576 * 2 + 2);
    expect((await create(24_577)).error?.message).toMatch(/code size|contractsize|contractlimit/i);
  });

  test('binds Hardhat compiler output to its input before trusting immutable slots', async () => {
    const source = new URL('../../../jurisdictions/artifacts/build-info/', import.meta.url);
    const directory = await mkdtemp(join(tmpdir(), 'xln-compiler-binding-'));
    const target = pathToFileURL(`${directory}/`);
    try {
      for (const file of await readdir(source)) {
        if (file.endsWith('.json')) await copyFile(new URL(file, source), new URL(file, target));
      }
      const evidence = await readCompilerBytecodeEvidence(target, 'solidity/Depository.sol', 'Depository');
      expect(Object.keys(evidence.immutableReferences).sort()).toEqual(['admin', 'clauseEvaluator', 'entityRegistry']);
      for (const file of await readdir(target)) {
        if (!file.endsWith('.output.json')) continue;
        const output: unknown = JSON.parse(await readFile(new URL(file, target), 'utf8'));
        if (!output || typeof output !== 'object' || Array.isArray(output)) throw new Error('TEST_BUILD_OUTPUT_INVALID');
        await writeFile(new URL(file, target), safeStringify({ ...output, id: 'different-compiler-input' }));
      }
      await expect(readCompilerBytecodeEvidence(target, 'solidity/Depository.sol', 'Depository'))
        .rejects.toThrow('STACK_MANAGER_BUILD_OUTPUT_BINDING_INVALID');
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test('release CLI matches all protocol bytes with two pre-existing external token contracts', async () => {
    const { rpcUrl } = await startAnvil();
    const directory = await mkdtemp(join(tmpdir(), 'xln-release-bytecode-'));
    const path = join(directory, 'deployment.json');
    const provider = new JsonRpcProvider(rpcUrl);
    try {
      const signer = await provider.getSigner();
      // Two independent external EVM deployments. Their token bytecode is outside the protocol proof.
      const stableArtifact = JSON.parse(await readFile(new URL(
        '../../../jurisdictions/artifacts/solidity/ERC20Mock.sol/ERC20Mock.json', import.meta.url,
      ), 'utf8'));
      const stable = await new ContractFactory(stableArtifact.abi, stableArtifact.bytecode, signer)
        .deploy('Existing test USDT', 'USDT', 6, 1000n);
      await stable.waitForDeployment();
      const stablecoinAddress = await stable.getAddress();
      const wrappedArtifact = JSON.parse(await readFile(new URL('../../../jurisdictions/external/weth9.json', import.meta.url), 'utf8'));
      const wrapped = await new ContractFactory(wrappedArtifact.abi, wrappedArtifact.bytecode, signer).deploy();
      await wrapped.waitForDeployment();
      const wrappedAddress = await wrapped.getAddress();
      await (await signer.sendTransaction({ to: wrappedAddress, value: 1n })).wait();
      const deploy = Bun.spawn(['bunx', 'hardhat', 'run', '--no-compile', 'scripts/deploy-stack.cjs', '--network', 'stack-manager'], {
        cwd: new URL('../../../jurisdictions', import.meta.url).pathname,
        env: {
          ...buildStackManagerChildEnv({
            rpcUrl, chainId: 31337, signerPrivateKeyHex: ANVIL_PRIVATE_KEY,
            foundationRecipient: signer.address, stablecoin: { kind: 'existing', address: stablecoinAddress }, outputPath: path,
          }),
          XLN_LISTED_TOKENS: safeStringify([
            { symbol: 'USDT', decimals: 6, address: stablecoinAddress },
            { symbol: 'WETH', decimals: 18, address: wrappedAddress },
          ]),
        },
        stdout: 'ignore', stderr: 'inherit',
      });
      expect(await deploy.exited).toBe(0);
      const manifest = JSON.parse(await readFile(path, 'utf8'));
      expect(manifest.evmContracts.stablecoin).toBeUndefined();
      expect(manifest.registeredTokens.WETH.address).toBe(wrappedAddress);
      const verify = async () => {
        const child = Bun.spawn([process.execPath, 'jurisdictions/scripts/verify/verify-public-stack.ts',
          '--bytecode-only', '--confirmations=1', `--deployment=${path}`, `--rpc=${rpcUrl}`], {
          cwd: new URL('../../../', import.meta.url).pathname, stdout: 'pipe', stderr: 'pipe',
        });
        const [code, stdout, stderr] = await Promise.all([
          child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
        ]);
        return { code, stdout, stderr };
      };
      const success = await verify();
      expect(success.stderr).toBe('');
      expect(success.code).toBe(0);
      const proof = JSON.parse(success.stdout);
      expect(proof.kind).toBe('EVM_PROTOCOL_DEPLOYMENT_BYTECODE');
      expect(proof.contracts).toHaveLength(7);
      for (const contract of proof.contracts) {
        expect(contract.runtimeCodeHash).toBe(keccak256(await provider.getCode(contract.address, contract.deploymentBlock)));
      }
      expect(proof.observedBlock.hash).toBe((await provider.getBlock(proof.observedBlock.number))?.hash);
      const originalManifest = safeStringify(manifest);
      const originalRecipient = manifest.foundationRecipient;
      // A wrong Foundation recipient changes only a constructor immutable.
      manifest.foundationRecipient = wrappedAddress;
      await writeFile(path, safeStringify(manifest));
      const bad = await verify();
      expect(bad.code).not.toBe(0);
      expect(bad.stderr).toContain('STACK_MANAGER_BYTECODE_MISMATCH:entityRegistry:');
      // An authentic second copy passes its own bytecode check. The Registry still links the original HankoVerifier.
      manifest.foundationRecipient = originalRecipient;
      const library = JSON.parse(await readFile(new URL(
        '../../../jurisdictions/artifacts/solidity/HankoVerifier.sol/HankoVerifier.json', import.meta.url,
      ), 'utf8'));
      const replacement = await new ContractFactory(library.abi, library.bytecode, signer).deploy();
      const receipt = await replacement.deploymentTransaction()!.wait();
      manifest.contracts.hankoVerifier = await replacement.getAddress();
      manifest.evmContracts.hankoVerifier = {
        address: manifest.contracts.hankoVerifier, deploymentBlock: receipt!.blockNumber, transactionHash: receipt!.hash,
      };
      await writeFile(path, safeStringify(manifest));
      const mislinked = await verify();
      expect(mislinked.code).not.toBe(0);
      expect(mislinked.stderr).toContain('STACK_MANAGER_BYTECODE_MISMATCH:entityRegistry:');

      // The deployment block still matches if bytes change later on this isolated test node.
      await writeFile(path, originalManifest);
      await provider.send('anvil_setCode', [manifest.contracts.depository, '0x00']);
      await provider.send('evm_mine', []);
      const changed = await verify();
      expect(changed.code).not.toBe(0);
      expect(changed.stderr).toContain('VERIFY_OBSERVED_BYTECODE_MISMATCH:depository');
    } finally {
      provider.destroy();
      await rm(directory, { recursive: true, force: true });
    }
  }, 180_000);

  test('deploys, verifies, and persists the canonical V1 stack', async () => {
    const { port, rpcUrl } = await startAnvil();

    const directory = await mkdtemp(join(tmpdir(), 'xln-stack-manager-anvil-'));
    const path = join(directory, 'jurisdictions.json');
    const previous = process.env['XLN_JURISDICTIONS_PATH'];
    process.env['XLN_JURISDICTIONS_PATH'] = path;
    const wallet = new Wallet(ANVIL_PRIVATE_KEY);
    const phases: string[] = [];
    try {
      const request = decodeDeployJurisdictionStackRequest({
        stackVersion: 'V1',
        name: 'Local Anvil V1',
        key: `anvil-${port}`,
        rpcUrl,
        expectedChainId: 31337,
        blockTimeMs: 250,
        currency: 'ETH',
        explorer: '',
        description: 'Isolated Stack Manager integration proof',
        signerId: wallet.address,
        foundationRecipient: wallet.address,
        stablecoin: { kind: 'test' },
        publication: 'community',
        confirmations: 1,
      });
      const result = await deployJurisdictionStack(request, {
        signerPrivateKey: getBytes(ANVIL_PRIVATE_KEY),
        onPhase: phase => phases.push(phase),
      });
      expect(phases).toEqual(['preflight', 'deploying', 'verifying', 'persisting', 'complete']);
      expect(result.publication.status).toBe('queued');
      expect(result.publication.scope).toBe('community');
      const persisted = validateJurisdictionsDataValue(JSON.parse(await readFile(path, 'utf8')));
      const jurisdictions = persisted['jurisdictions'];
      expect(jurisdictions && typeof jurisdictions === 'object').toBeTrue();
      expect(persisted['jurisdictionAnnouncements']).toHaveLength(1);

      const provider = new JsonRpcProvider(rpcUrl);
      try {
        for (const address of Object.values(result.manifest.contracts)) {
          expect(await provider.getCode(address)).not.toBe('0x');
        }
      } finally {
        provider.destroy();
      }
    } finally {
      if (previous === undefined) delete process.env['XLN_JURISDICTIONS_PATH'];
      else process.env['XLN_JURISDICTIONS_PATH'] = previous;
      await rm(directory, { recursive: true, force: true });
    }
  }, 180_000);
});
