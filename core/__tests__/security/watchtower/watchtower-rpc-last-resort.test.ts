import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Contract, ContractFactory, HDNodeWallet, JsonRpcProvider, Wallet, ethers } from 'ethers';

import { buildSingleSignerHanko } from '../../../hanko/batch';
import { encodeSingleSignerFoundationBoardPayload } from '../../../hanko/onchain-domain';
import { decodeInt512, encodeInt512 } from '../../../protocol/crypto/abi-money';
import { safeStringify } from '../../../protocol/serialization';
import { computeBatchHankoHash, createEmptyBatch, encodeJBatch, type JBatch } from '../../../jurisdiction/machine/batch';
import { createXlnJsonRpcProvider } from '../../../jurisdiction/adapter';
import { linkArtifactBytecode } from '../../../jurisdiction/adapter/rpc-utils';
import { computeAccountKey } from '../../../jurisdiction/adapter/events/contract-codec';
import {
  buildTowerAppointmentOwnerMessage,
  deriveRuntimeRecoveryActionLookupKey,
  encryptTowerPayloadForWatchSeed,
} from '../../../node/storage/recovery/bundle/crypto';
import type { TowerLastResortPayloadV1, TowerAppointmentV1, TowerCounterDisputeRemedy } from '../../../node/storage/recovery/bundle/types';
import { generateLazyEntityId } from '../../../entity/factory';
import { BATCH_ABI } from '../../../protocol/dispute/proof-body';
import { hashHtlcSecret } from '../../../protocol/htlc/utils';
import { encodeTowerCounterDisputeRemedy, runWatchtowerSweep } from '../../../node/watchtower/action';
import { startStandaloneWatchtowerServer, type StandaloneWatchtowerServer } from '../../../node/watchtower/standalone-server';
import type { StoredTowerActionReceipt } from '../../../node/watchtower/store';
import { reservePort } from '../../helpers/process/free-port';
import { spawnChain } from '../../../support/process/owned-chain';

const DEFAULT_HARDHAT_MNEMONIC = 'test test test test test test test test test test test junk';
const DISPUTE_PROOF = 1;
const PROOF_BODY_ABI =
  'tuple(bytes32 watchSeed,uint32 leftResponseSeconds,uint32 rightResponseSeconds,tuple(int256 high,uint256 low)[] offdeltas,uint256[] tokenIds,tuple(address transformerAddress,bytes encodedBatch,tuple(uint256 deltaIndex,uint256 rightAllowance,uint256 leftAllowance)[] allowances)[] transformers)';

const tempRoots: string[] = [];
const servers: StandaloneWatchtowerServer[] = [];
const anvilChildren: ChildProcessWithoutNullStreams[] = [];

const waitForAnvilExit = async (child: ChildProcessWithoutNullStreams, timeoutMs: number): Promise<boolean> => {
  if (child.exitCode !== null || child.signalCode !== null) return true;
  return await Promise.race([
    new Promise<boolean>((resolve) => child.once('exit', () => resolve(true))),
    Bun.sleep(timeoutMs).then(() => false),
  ]);
};

afterEach(async () => {
  while (servers.length > 0) {
    const server = servers.pop();
    if (server) await server.close();
  }
  while (anvilChildren.length > 0) {
    const child = anvilChildren.pop();
    if (!child || child.exitCode !== null || child.signalCode !== null) continue;
    child.kill('SIGTERM');
    const exited = await waitForAnvilExit(child, 3_000);
    if (!exited && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
      await waitForAnvilExit(child, 3_000);
    }
  }
  while (tempRoots.length > 0) {
    const root = tempRoots.pop();
    if (!root) continue;
    await rm(root, { recursive: true, force: true });
  }
});

const abiCoder = ethers.AbiCoder.defaultAbiCoder();

const derivePrivateKey = (index: number): string =>
  HDNodeWallet.fromPhrase(DEFAULT_HARDHAT_MNEMONIC, undefined, `m/44'/60'/0'/0/${index}`).privateKey;

const proofBodyForAbi = (proofbody: Record<string, unknown>) => ({
  ...proofbody,
  offdeltas: (proofbody['offdeltas'] as bigint[]).map(encodeInt512),
});
const proofBodyHash = (proofbody: Record<string, unknown>): string =>
  ethers.keccak256(abiCoder.encode([PROOF_BODY_ABI], [proofBodyForAbi(proofbody)]));

const proofBody = (watchSeed: string, offdeltas: bigint[], tokenIds: bigint[], transformers: unknown[] = []): Record<string, unknown> => ({
  watchSeed,
  leftResponseSeconds: 50n,
  rightResponseSeconds: 50n,
  offdeltas,
  tokenIds,
  transformers,
});

const signEntityHash = (entityId: string, hash: string, privateKey: string): string =>
  buildSingleSignerHanko(entityId, hash, privateKey);

const createNonceManager = (provider: JsonRpcProvider) => {
  const nextByAddress = new Map<string, number>();
  return async (wallet: Wallet): Promise<number> => {
    const address = wallet.address.toLowerCase();
    const current = nextByAddress.get(address);
    if (current !== undefined) {
      nextByAddress.set(address, current + 1);
      return current;
    }
    const nonce = await provider.getTransactionCount(address, 'pending');
    nextByAddress.set(address, nonce + 1);
    return nonce;
  };
};

const waitForRpcReady = async (rpcUrl: string): Promise<void> => {
  const provider = createXlnJsonRpcProvider(rpcUrl);
  let lastError = 'unknown';
  try {
    const deadline = Date.now() + 12_000;
    while (Date.now() < deadline) {
      try {
        await provider.getBlockNumber();
        return;
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error);
        await Bun.sleep(200);
      }
    }
  } finally {
    await provider.destroy();
  }
  throw new Error(`RPC not ready at ${rpcUrl}: ${lastError}`);
};

const startAnvil = async (port: number, blockTimeSeconds = 0): Promise<{ child: ChildProcessWithoutNullStreams; rpcUrl: string }> => {
  const rpcUrl = `http://127.0.0.1:${port}`;
  const anvilTmpRoot = await mkdtemp(join(tmpdir(), 'xln-watchtower-anvil-'));
  tempRoots.push(anvilTmpRoot);
  const child = spawnChain([
    '--host', '127.0.0.1',
    '--port', String(port),
    '--chain-id', '31337',
    ...(blockTimeSeconds > 0 ? ['--block-time', String(blockTimeSeconds)] : []),
    '--block-gas-limit', '60000000',
    '--prune-history', '256',
    '--state', join(anvilTmpRoot, 'state.json'),
  ], {
    stdio: ['ignore', 'ignore', 'pipe'],
    env: { ...process.env, TMPDIR: anvilTmpRoot },
  });
  anvilChildren.push(child);
  child.stderr.on('data', chunk => process.stderr.write(`[anvil] ${chunk.toString()}`));
  await waitForRpcReady(rpcUrl);
  return { child, rpcUrl };
};

const loadArtifact = async (artifactPath: string): Promise<{
  abi: unknown[];
  bytecode: string;
}> => JSON.parse(await readFile(artifactPath, 'utf8')) as { abi: unknown[]; bytecode: string };

const deployWatchtowerContracts = async (
  deployer: Wallet,
  nextNonce: (wallet: Wallet) => Promise<number>,
): Promise<Contract> => {
  const artifact = async (contractPath: string): Promise<{ abi: unknown[]; bytecode: string }> =>
    loadArtifact(join(process.cwd(), `jurisdictions/artifacts/solidity/${contractPath}`));
  const accountArtifact = await artifact('Court.sol/Court.json');
  const opsArtifact = await artifact('DepositoryOps.sol/DepositoryOps.json');
  const registryArtifact = await artifact('HashLadderRegistry.sol/HashLadderRegistry.json');
  const transformerArtifact = await artifact('ClauseEvaluator.sol/ClauseEvaluator.json');
  const hankoVerifierArtifact = await artifact('HankoVerifier.sol/HankoVerifier.json');
  const entityRegistryOpsArtifact = await artifact('EntityRegistryOps.sol/EntityRegistryOps.json');
  const entityRegistryArtifact = await artifact('EntityRegistry.sol/EntityRegistry.json');
  const depositoryArtifact = await artifact('Depository.sol/Depository.json');

  const deploy = async (
    contractArtifact: { abi: unknown[]; bytecode: string },
    bytecode: string,
    args: unknown[] = [],
  ): Promise<Contract> => {
    const contract = await new ContractFactory(contractArtifact.abi, bytecode, deployer)
      .deploy(...args, { nonce: await nextNonce(deployer) });
    await contract.waitForDeployment();
    return contract;
  };

  const account = await deploy(accountArtifact, accountArtifact.bytecode);
  const ops = await deploy(opsArtifact, opsArtifact.bytecode);
  const registry = await deploy(registryArtifact, registryArtifact.bytecode);
  const transformer = await deploy(transformerArtifact, transformerArtifact.bytecode);
  const hankoVerifier = await deploy(hankoVerifierArtifact, hankoVerifierArtifact.bytecode);
  const entityRegistryOps = await deploy(entityRegistryOpsArtifact, entityRegistryOpsArtifact.bytecode);
  const entityRegistry = await deploy(
    entityRegistryArtifact,
    linkArtifactBytecode(entityRegistryArtifact.bytecode, {
      'project/solidity/HankoVerifier.sol:HankoVerifier': await hankoVerifier.getAddress(),
      'project/solidity/EntityRegistryOps.sol:EntityRegistryOps': await entityRegistryOps.getAddress(),
    }),
    [deployer.address, encodeSingleSignerFoundationBoardPayload(deployer.address)],
  );
  const depository = await new ContractFactory(
    depositoryArtifact.abi,
    linkArtifactBytecode(depositoryArtifact.bytecode, {
      'project/solidity/Court.sol:Court': await account.getAddress(),
      'project/solidity/DepositoryOps.sol:DepositoryOps': await ops.getAddress(),
      'project/solidity/HashLadderRegistry.sol:HashLadderRegistry': await registry.getAddress(),
    }),
    deployer,
  ).deploy(await entityRegistry.getAddress(), await transformer.getAddress(), {
    gasLimit: 60_000_000n,
    nonce: await nextNonce(deployer),
  });
  await depository.waitForDeployment();

  // Depository reserves are bound to listed tokens (mintToReserve reverts E11
  // for tokenId >= _tokens.length), so list one fixed-supply ERC20 as token 1
  // through the Foundation lane. At genesis the Foundation board is the 1-of-1
  // foundationRecipient, which is this deployer.
  const erc20Artifact = await artifact('ERC20Mock.sol/ERC20Mock.json');
  const token = await deploy(erc20Artifact, erc20Artifact.bytecode, ['Watchtower USD', 'WUSD', 18, 10n ** 24n]);
  const depositoryAddress = await depository.getAddress();
  const tokenAddress = await token.getAddress();
  const foundationEntityId = ethers.zeroPadValue(ethers.toBeHex(1), 32);
  const actionNonce = BigInt(await entityRegistry.entityActionNonces(foundationEntityId)) + 1n;
  const actionHash = await entityRegistry.computeFoundationActionHash(
    await entityRegistry.FOUNDATION_REGISTER_TOKEN(),
    ethers.keccak256(abiCoder.encode(
      ['address', 'uint8', 'address', 'uint256'],
      [depositoryAddress, 0, tokenAddress, 0n],
    )),
    actionNonce,
  );
  await (await entityRegistry.foundationRegisterExternalToken(
    depositoryAddress,
    0,
    tokenAddress,
    0n,
    buildSingleSignerHanko(foundationEntityId, actionHash, deployer.privateKey),
    actionNonce,
    { nonce: await nextNonce(deployer) },
  )).wait();
  expect(BigInt(await depository.getTokensLength())).toBe(2n);
  return depository;
};

const signDepositoryBatch = async (
  depository: Contract,
  entityId: string,
  privateKey: string,
  batch: JBatch,
): Promise<{ encodedBatch: string; hankoData: string; nonce: bigint }> => {
  const encodedBatch = encodeJBatch(batch);
  const nextNonce = BigInt(await depository.entityNonces(entityId)) + 1n;
  const network = await depository.runner!.provider!.getNetwork();
  const batchHash = computeBatchHankoHash(
    BigInt(network.chainId),
    await depository.getAddress(),
    entityId,
    encodedBatch,
    nextNonce,
  );
  return {
    encodedBatch,
    hankoData: buildSingleSignerHanko(entityId, batchHash, privateKey),
    nonce: nextNonce,
  };
};

const disputeProofHash = async (
  depository: Contract,
  accountKey: string,
  nonce: bigint,
  proposerIsLeft: boolean,
  proofbodyHashValue: string,
  watchSeed: string,
): Promise<string> => {
  const network = await depository.runner!.provider!.getNetwork();
  return ethers.keccak256(abiCoder.encode(
    ['uint8', 'uint256', 'address', 'bytes', 'uint256', 'bool', 'bytes32', 'bytes32'],
    [DISPUTE_PROOF, network.chainId, await depository.getAddress(), accountKey, nonce, proposerIsLeft, proofbodyHashValue, watchSeed],
  ));
};

describe('watchtower rpc last-resort integration', () => {
  test('standalone tower answers a stale proof and publishes the payment secret of an offline wallet on a real clock, also after two restarts during the dispute', async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), 'xln-watchtower-rpc-'));
    tempRoots.push(tempRoot);

    const anvilPort = await reservePort();
    const { rpcUrl } = await startAnvil(anvilPort, 1);
    const provider = createXlnJsonRpcProvider(rpcUrl, 31337);
    provider.pollingInterval = 100;
    const nextNonce = createNonceManager(provider);

    const left = new Wallet(derivePrivateKey(0), provider);
    const right = new Wallet(derivePrivateKey(1), provider);
    const tower = new Wallet(derivePrivateKey(2), provider);
    const [watched, counterparty] = BigInt(generateLazyEntityId([left.address], 1n)) < BigInt(generateLazyEntityId([right.address], 1n))
      ? [
          { wallet: left, entityId: generateLazyEntityId([left.address], 1n).toLowerCase(), privateKey: derivePrivateKey(0) },
          { wallet: right, entityId: generateLazyEntityId([right.address], 1n).toLowerCase(), privateKey: derivePrivateKey(1) },
        ]
      : [
          { wallet: right, entityId: generateLazyEntityId([right.address], 1n).toLowerCase(), privateKey: derivePrivateKey(1) },
          { wallet: left, entityId: generateLazyEntityId([left.address], 1n).toLowerCase(), privateKey: derivePrivateKey(0) },
        ];

    const depository = await deployWatchtowerContracts(left, nextNonce);

    const tokenId = 1n;
    const disputeNonce = 1n;
    const finalNonce = 2n;
    const appointmentSequence = 5;
    const lastResortWindowSeconds = 16;
    const starterInitialArguments = '0x';
    const starterCounterArguments = '0x';
    const watchSeed = `0x${'e1'.repeat(32)}`;

    await (await depository.mintToReserve(watched.entityId, tokenId, 1_000n, {
      nonce: await nextNonce(left),
    })).wait();

    const collateralBatch = createEmptyBatch();
    collateralBatch.reserveToCollateral.push({
      tokenId,
      receivingEntity: watched.entityId,
      pairs: [{ entity: counterparty.entityId, amount: 300n }],
    });
    const collateralSigned = await signDepositoryBatch(depository, watched.entityId, watched.privateKey, collateralBatch);
    await (await depository.connect(watched.wallet).processBatch(
      watched.entityId,
      collateralSigned.encodedBatch,
      collateralSigned.hankoData,
      collateralSigned.nonce,
      { nonce: await nextNonce(watched.wallet) },
    )).wait();

    const accountKey = computeAccountKey(watched.entityId, counterparty.entityId);
    // The stale state would pay the attacker 200. The latest signed state
    // restores the offline wallet's full 300 collateral entitlement.
    const initialProofbody = { ...proofBody(watchSeed, [-200n], [tokenId]), leftResponseSeconds: 15n, rightResponseSeconds: 15n };
    const initialProofbodyHash = proofBodyHash(initialProofbody);
    const startHash = await disputeProofHash(depository, accountKey, disputeNonce, true, initialProofbodyHash, watchSeed);
    const startSig = signEntityHash(watched.entityId, startHash, watched.privateKey);
    const disputeStartBatch = createEmptyBatch();
    disputeStartBatch.disputeStarts.push({
      counterentity: watched.entityId,
      nonce: disputeNonce,
      proposerIsLeft: true,
      proofbodyHash: initialProofbodyHash,
      initialProofbody: proofBodyForAbi(initialProofbody),
      watchSeed,
      sig: startSig,
      starterInitialArguments,
      starterCounterArguments,
      starterCounterProofbodyHash: ethers.ZeroHash,
    });
    const disputeStartSigned = await signDepositoryBatch(
      depository,
      counterparty.entityId,
      counterparty.privateKey,
      disputeStartBatch,
    );
    await (await depository.connect(counterparty.wallet).processBatch(
      counterparty.entityId,
      disputeStartSigned.encodedBatch,
      disputeStartSigned.hankoData,
      disputeStartSigned.nonce,
      { nonce: await nextNonce(counterparty.wallet) },
    )).wait();

    // 50 of the 300 is a payment whose secret only the offline wallet and, sealed, the tower know. It counts only if it
    // is on chain before the payment's deadline, which passes before anybody can finalize.
    const secret = `0x${'5e'.repeat(32)}`;
    const clauseEvaluator = String(await depository.clauseEvaluator());
    const paymentDeadline = BigInt((await depository._accounts(accountKey)).disputeTimeout) - 3n;
    const payment = {
      transformerAddress: clauseEvaluator,
      encodedBatch: abiCoder.encode([ethers.ParamType.from(BATCH_ABI)], [{
        payment: [{
          deltaIndex: 0n, amount: { negative: false, magnitude: 50n },
          revealedUntilTimestamp: paymentDeadline, hash: hashHtlcSecret(secret),
        }],
        swap: [], pull: [], loans: [],
      }]),
      allowances: [{ deltaIndex: 0n, rightAllowance: 0n, leftAllowance: 50n }],
    };
    const finalProofbody = {
      ...proofBody(watchSeed, [-50n], [tokenId], [payment]), leftResponseSeconds: 15n, rightResponseSeconds: 15n,
    };
    const finalProofbodyHash = proofBodyHash(finalProofbody);
    const finalHash = await disputeProofHash(depository, accountKey, finalNonce, false, finalProofbodyHash, watchSeed);
    const finalSig = signEntityHash(counterparty.entityId, finalHash, counterparty.privateKey);
    const ownerAuthHash = await depository.computeWatchtowerCounterDisputeHash(
      tower.address,
      watched.entityId,
      counterparty.entityId,
      finalNonce,
      finalProofbodyHash,
      BigInt(lastResortWindowSeconds),
      BigInt(appointmentSequence),
    );
    const ownerAuthorizationHanko = signEntityHash(watched.entityId, ownerAuthHash, watched.privateKey);

    const runtimeId = watched.wallet.address.toLowerCase();
    const runtimeSeed = 'watchtower-rpc-last-resort-test';
    const lookupKey = deriveRuntimeRecoveryActionLookupKey(runtimeId, runtimeSeed, watched.entityId, counterparty.entityId);
    const remedy: TowerCounterDisputeRemedy = {
      version: 1,
      type: 'counter_dispute_remedy',
      rpcUrl,
      chainId: 31337,
      depositoryAddress: await depository.getAddress(),
      watchedEntityId: watched.entityId,
      towerAddress: tower.address.toLowerCase(),
      lastResortWindowSeconds,
      appointmentSequence,
      ownerAuthorizationHanko,
      paymentSecrets: [secret],
      latestProof: {
        counterentity: counterparty.entityId,
        finalNonce: Number(finalNonce),
        proposerIsLeft: false,
        finalProofbody,
        leftArguments: '0x',
        rightArguments: '0x',
        sig: finalSig,
      },
    };
    const lastResortPayload: TowerLastResortPayloadV1 = {
      triggerHint: `${watched.entityId}:${counterparty.entityId}`,
      encryptedRemedy: await encryptTowerPayloadForWatchSeed(
        encodeTowerCounterDisputeRemedy(remedy),
        watchSeed,
      ),
      watch: {
        rpcUrl,
        chainId: 31337,
        depositoryAddress: await depository.getAddress(),
        watchedEntityId: watched.entityId,
        counterentity: counterparty.entityId,
      },
      actionKind: 'counter_dispute_only',
      appointmentSequence,
      proofNonce: Number(finalNonce),
      proofBodyHash: finalProofbodyHash,
      responseMode: 'last_resort',
      lastResortWindowSeconds,
    };
    const bundle = {
      version: 1 as const,
      runtimeId,
      lookupKey,
      height: 9,
      createdAt: Date.now(),
      bundleHash: ethers.keccak256(ethers.toUtf8Bytes('rpc-last-resort-bundle')),
      iv: '0x1234',
      ciphertext: '0xabcd',
    };
    const signedAt = Date.now();
    const appointment: TowerAppointmentV1 = {
      type: 'tower_appointment',
      version: 1,
      towerMode: 'delayed_last_resort',
      lookupKey,
      slot: 0,
      bundle,
      lastResortPayload,
      ownerProof: {
        runtimeId,
        signedAt,
        signature: await watched.wallet.signMessage(
          buildTowerAppointmentOwnerMessage(
            runtimeId,
            'delayed_last_resort',
            lookupKey,
            0,
            bundle,
            signedAt,
            lastResortPayload,
          ),
        ),
      },
    };

    const startTower = (): StandaloneWatchtowerServer => startStandaloneWatchtowerServer({
      host: '127.0.0.1',
      port: 0,
      towerId: 'rpc-last-resort',
      dbPath: join(tempRoot, 'tower.level'),
      towerPrivateKey: tower.privateKey,
      maxStoredBytesPerLookupKey: 64 * 1024,
      enableOperatorApi: true,
      enableLastResortAgent: true,
      sweepIntervalMs: 1_000,
      allowedRpcUrls: [rpcUrl],
    });
    let towerServer = startTower();
    servers.push(towerServer);
    // The disk alone carries the sealed appointment and the receipts of what the tower did already.
    const restartTower = async (): Promise<void> => {
      servers.splice(servers.indexOf(towerServer), 1);
      await towerServer.close();
      towerServer = startTower();
      servers.push(towerServer);
    };

    const upload = await fetch(`http://127.0.0.1:${towerServer.server.port}/api/tower/appointment`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: safeStringify(appointment),
    });
    expect(upload.ok).toBe(true);

    // Only the daemon's production scheduler may submit. No chain time warp,
    // direct sweep call or further wallet transaction is allowed in this drill.
    const offlineNonce = await provider.getTransactionCount(watched.wallet.address, 'pending');
    const waitForAction = async (submitted: number): Promise<void> => {
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline) {
        const receipts = await towerServer.store.listActionReceipts(lookupKey);
        const errors = receipts.filter(receipt => receipt.status === 'error');
        expect(errors, safeStringify(errors)).toEqual([]);
        const count = receipts.filter(receipt => receipt.status === 'submitted').length;
        if (submitted === 0 ? receipts.some(receipt => receipt.status === 'skipped') : count >= submitted) return;
        await Bun.sleep(100);
      }
      throw new Error(`AUTOMATIC_TOWER_TIMEOUT:${safeStringify(await towerServer.store.listActionReceipts(lookupKey))}`);
    };
    await waitForAction(1);
    await waitForAction(0);
    // Long before the last resort: only the secret is public, the stale proof is not answered yet.
    const revealedAt = BigInt(await depository.secretReveals(hashHtlcSecret(secret)));
    expect(revealedAt > 0n && revealedAt <= paymentDeadline).toBe(true);
    expect((await depository._accounts(accountKey)).disputeCounterNonce).toBe(0n);
    expect((await depository._accounts(accountKey)).nonce).toBe(disputeNonce);
    await restartTower();

    const disputeTimeout = BigInt((await depository._accounts(accountKey)).disputeTimeout);
    const readLatestTimestamp = async (): Promise<bigint> => {
      const raw = await provider.send('eth_getBlockByNumber', ['latest', false]) as { timestamp?: string };
      return BigInt(raw.timestamp || '0x0');
    };
    const waitForTimestamp = async (target: bigint): Promise<void> => {
      const deadline = Date.now() + 35_000;
      while (await readLatestTimestamp() < target) {
        if (Date.now() >= deadline) throw new Error(`WATCHTOWER_REAL_CLOCK_TIMEOUT:${target}`);
        await Bun.sleep(200);
      }
    };
    // The appointment delegates 16 seconds, but half the 30-second timeout is only 15.
    const lastResortStartTimestamp = disputeTimeout - 15n;
    await waitForTimestamp(lastResortStartTimestamp);
    expect(await readLatestTimestamp() >= lastResortStartTimestamp).toBe(true);

    await waitForAction(2);

    // Before T the tower can only lock the newest signed counter-proof. This
    // removes the starter's obsolete-state race without shortening either
    // party's reveal window. The non-starter gets the first eight seconds after T + 1.
    const lockedAccount = await depository._accounts(accountKey);
    expect(lockedAccount.nonce).toBe(disputeNonce);
    expect(lockedAccount.disputeCounterNonce).toBe(finalNonce);
    expect(lockedAccount.disputeCounterProofbodyHash).toBe(finalProofbodyHash);
    expect(lockedAccount.disputeCounterProposerIsLeft).toBe(false);
    const counterObservedTimestamp = await readLatestTimestamp();
    expect(counterObservedTimestamp < disputeTimeout).toBe(true);
    await restartTower();
    const firstTowerExecution = disputeTimeout + 1n + 8n;
    await waitForTimestamp(firstTowerExecution);
    await waitForAction(3);
    // A failed submission is recorded as an error receipt and nowhere else, so
    // read the reason back before asserting: a bare count tells nobody why the
    // tower did not defend the account.
    const sweepReceipts = await towerServer.store.listActionReceipts(lookupKey);
    const sweepErrors = sweepReceipts
      .filter(receipt => receipt.status === 'error')
      .map(receipt => receipt.error ?? 'no reason recorded');
    expect(sweepErrors).toEqual([]);
    expect(sweepReceipts.filter(receipt => receipt.status === 'submitted').map(receipt => receipt.actionKind).reverse())
      .toEqual(['payment_reveal', 'counter_dispute_only', 'counter_dispute_only']);

    const answers = sweepReceipts.filter(row =>
      row.status === 'submitted' && row.actionKind === 'counter_dispute_only',
    ).reverse();
    const registered = await provider.getBlock(answers[0]!.blockNumber!);
    const executed = await provider.getBlock(answers[1]!.blockNumber!);
    expect(BigInt(registered!.timestamp) >= lastResortStartTimestamp).toBe(true);
    expect(BigInt(executed!.timestamp) >= firstTowerExecution).toBe(true);

    const finalizedAccount = await depository._accounts(accountKey);
    const collateralAfter = await depository._collaterals(accountKey, tokenId);
    expect(finalizedAccount.nonce).toBe(1n << 40n);
    expect(finalizedAccount.disputeHash).toBe(ethers.ZeroHash);
    expect(collateralAfter.collateral).toBe(0n);
    expect(decodeInt512(collateralAfter.ondelta)).toBe(0n);
    const watchedReserve = await depository._reserves(watched.entityId, tokenId);
    const counterpartyReserve = await depository._reserves(counterparty.entityId, tokenId);
    const finalOwnerNonce = await provider.getTransactionCount(watched.wallet.address, 'pending');
    expect(watchedReserve).toBe(1_000n);
    expect(counterpartyReserve).toBe(0n);
    expect(finalOwnerNonce).toBe(offlineNonce);
    console.log(safeStringify({
      kind: 'WATCHTOWER_REAL_CLOCK_PROOF', chainId: 31337,
      depository: await depository.getAddress(), accountKey,
      responseWindowSeconds: Number(initialProofbody.leftResponseSeconds + initialProofbody.rightResponseSeconds),
      counterObservedTimestamp, disputeTimeout,
      finalizedNonce: finalizedAccount.nonce, watchedReserve, counterpartyReserve,
      offlineOwnerNonce: offlineNonce, finalOwnerNonce,
      submissions: sweepReceipts.filter(receipt => receipt.status === 'submitted').map(receipt => receipt.txHash),
    }));

    const actionResponse = await fetch(`http://127.0.0.1:${towerServer.server.port}/api/watchtower/actions/${lookupKey}`);
    expect(actionResponse.ok).toBe(true);
    const actionPayload = await actionResponse.json() as { ok: boolean; receipts?: StoredTowerActionReceipt[] };
    expect(actionPayload.ok).toBe(true);
    expect(actionPayload.receipts?.map((receipt) => receipt.status)).toContain('skipped');
    expect(actionPayload.receipts?.map((receipt) => receipt.status)).toContain('submitted');
    expect(actionPayload.receipts?.find((receipt) => receipt.status === 'submitted')?.txHash).toMatch(/^0x[0-9a-f]+$/);

    await provider.destroy();
  }, 60_000);

  test('stale tower remedy cannot override a newer user-submitted counter-dispute', async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), 'xln-watchtower-rpc-stale-'));
    tempRoots.push(tempRoot);

    const anvilPort = await reservePort();
    const { rpcUrl } = await startAnvil(anvilPort);
    const provider = createXlnJsonRpcProvider(rpcUrl, 31337);
    const nextNonce = createNonceManager(provider);

    const left = new Wallet(derivePrivateKey(0), provider);
    const right = new Wallet(derivePrivateKey(1), provider);
    const tower = new Wallet(derivePrivateKey(2), provider);
    const [watched, counterparty] = BigInt(generateLazyEntityId([left.address], 1n)) < BigInt(generateLazyEntityId([right.address], 1n))
      ? [
          { wallet: left, entityId: generateLazyEntityId([left.address], 1n).toLowerCase(), privateKey: derivePrivateKey(0) },
          { wallet: right, entityId: generateLazyEntityId([right.address], 1n).toLowerCase(), privateKey: derivePrivateKey(1) },
        ]
      : [
          { wallet: right, entityId: generateLazyEntityId([right.address], 1n).toLowerCase(), privateKey: derivePrivateKey(1) },
          { wallet: left, entityId: generateLazyEntityId([left.address], 1n).toLowerCase(), privateKey: derivePrivateKey(0) },
        ];

    const depository = await deployWatchtowerContracts(left, nextNonce);

    const tokenId = 1n;
    const disputeNonce = 1n;
    const towerFinalNonce = 2n;
    const userFinalNonce = 3n;
    const appointmentSequence = 6;
    const lastResortWindowSeconds = 16;
    const starterInitialArguments = '0x';
    const starterCounterArguments = '0x';
    const watchSeed = `0x${'e2'.repeat(32)}`;

    await (await depository.mintToReserve(watched.entityId, tokenId, 1_000n, {
      nonce: await nextNonce(left),
    })).wait();

    const collateralBatch = createEmptyBatch();
    collateralBatch.reserveToCollateral.push({
      tokenId,
      receivingEntity: watched.entityId,
      pairs: [{ entity: counterparty.entityId, amount: 300n }],
    });
    const collateralSigned = await signDepositoryBatch(depository, watched.entityId, watched.privateKey, collateralBatch);
    await (await depository.connect(watched.wallet).processBatch(
      watched.entityId,
      collateralSigned.encodedBatch,
      collateralSigned.hankoData,
      collateralSigned.nonce,
      { nonce: await nextNonce(watched.wallet) },
    )).wait();

    const accountKey = computeAccountKey(watched.entityId, counterparty.entityId);
    const initialProofbody = proofBody(watchSeed, [0n], [tokenId]);
    const initialProofbodyHash = proofBodyHash(initialProofbody);
    const startHash = await disputeProofHash(depository, accountKey, disputeNonce, true, initialProofbodyHash, watchSeed);
    const startSig = signEntityHash(watched.entityId, startHash, watched.privateKey);
    const disputeStartBatch = createEmptyBatch();
    disputeStartBatch.disputeStarts.push({
      counterentity: watched.entityId,
      nonce: disputeNonce,
      proposerIsLeft: true,
      proofbodyHash: initialProofbodyHash,
      initialProofbody: proofBodyForAbi(initialProofbody),
      watchSeed,
      sig: startSig,
      starterInitialArguments,
      starterCounterArguments,
      starterCounterProofbodyHash: ethers.ZeroHash,
    });
    const disputeStartSigned = await signDepositoryBatch(
      depository,
      counterparty.entityId,
      counterparty.privateKey,
      disputeStartBatch,
    );
    await (await depository.connect(counterparty.wallet).processBatch(
      counterparty.entityId,
      disputeStartSigned.encodedBatch,
      disputeStartSigned.hankoData,
      disputeStartSigned.nonce,
      { nonce: await nextNonce(counterparty.wallet) },
    )).wait();

    const towerProofbody = proofBody(watchSeed, [-200n], [tokenId]);
    const towerProofbodyHash = proofBodyHash(towerProofbody);
    const towerFinalHash = await disputeProofHash(depository, accountKey, towerFinalNonce, false, towerProofbodyHash, watchSeed);
    const towerFinalSig = signEntityHash(counterparty.entityId, towerFinalHash, counterparty.privateKey);
    const ownerAuthHash = await depository.computeWatchtowerCounterDisputeHash(
      tower.address,
      watched.entityId,
      counterparty.entityId,
      towerFinalNonce,
      towerProofbodyHash,
      BigInt(lastResortWindowSeconds),
      BigInt(appointmentSequence),
    );
    const ownerAuthorizationHanko = signEntityHash(watched.entityId, ownerAuthHash, watched.privateKey);

    const runtimeId = watched.wallet.address.toLowerCase();
    const runtimeSeed = 'watchtower-rpc-stale-last-resort-test';
    const lookupKey = deriveRuntimeRecoveryActionLookupKey(runtimeId, runtimeSeed, watched.entityId, counterparty.entityId);
    const towerRemedy: TowerCounterDisputeRemedy = {
      version: 1,
      type: 'counter_dispute_remedy',
      rpcUrl,
      chainId: 31337,
      depositoryAddress: await depository.getAddress(),
      watchedEntityId: watched.entityId,
      towerAddress: tower.address.toLowerCase(),
      lastResortWindowSeconds,
      appointmentSequence,
      ownerAuthorizationHanko,
      paymentSecrets: [],
      latestProof: {
        counterentity: counterparty.entityId,
        finalNonce: Number(towerFinalNonce),
        proposerIsLeft: false,
        finalProofbody: towerProofbody,
        leftArguments: starterCounterArguments,
        rightArguments: '0x',
        sig: towerFinalSig,
      },
    };
    const lastResortPayload: TowerLastResortPayloadV1 = {
      triggerHint: `${watched.entityId}:${counterparty.entityId}`,
      encryptedRemedy: await encryptTowerPayloadForWatchSeed(
        encodeTowerCounterDisputeRemedy(towerRemedy),
        watchSeed,
      ),
      watch: {
        rpcUrl,
        chainId: 31337,
        depositoryAddress: await depository.getAddress(),
        watchedEntityId: watched.entityId,
        counterentity: counterparty.entityId,
      },
      actionKind: 'counter_dispute_only',
      appointmentSequence,
      proofNonce: Number(towerFinalNonce),
      proofBodyHash: towerProofbodyHash,
      responseMode: 'last_resort',
      lastResortWindowSeconds,
    };
    const bundle = {
      version: 1 as const,
      runtimeId,
      lookupKey,
      height: 9,
      createdAt: Date.now(),
      bundleHash: ethers.keccak256(ethers.toUtf8Bytes('rpc-stale-last-resort-bundle')),
      iv: '0x1234',
      ciphertext: '0xabcd',
    };
    const signedAt = Date.now();
    const appointment: TowerAppointmentV1 = {
      type: 'tower_appointment',
      version: 1,
      towerMode: 'delayed_last_resort',
      lookupKey,
      slot: 0,
      bundle,
      lastResortPayload,
      ownerProof: {
        runtimeId,
        signedAt,
        signature: await watched.wallet.signMessage(
          buildTowerAppointmentOwnerMessage(
            runtimeId,
            'delayed_last_resort',
            lookupKey,
            0,
            bundle,
            signedAt,
            lastResortPayload,
          ),
        ),
      },
    };

    const towerServer = startStandaloneWatchtowerServer({
      host: '127.0.0.1',
      port: 0,
      towerId: 'rpc-last-resort-stale',
      dbPath: join(tempRoot, 'tower.level'),
      towerPrivateKey: tower.privateKey,
      maxStoredBytesPerLookupKey: 64 * 1024,
      enableOperatorApi: true,
    });
    servers.push(towerServer);

    const upload = await fetch(`http://127.0.0.1:${towerServer.server.port}/api/tower/appointment`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: safeStringify(appointment),
    });
    expect(upload.ok).toBe(true);

    const userProofbody = proofBody(watchSeed, [-150n], [tokenId]);
    const userProofbodyHash = proofBodyHash(userProofbody);
    const userFinalHash = await disputeProofHash(depository, accountKey, userFinalNonce, false, userProofbodyHash, watchSeed);
    const userFinalSig = signEntityHash(counterparty.entityId, userFinalHash, counterparty.privateKey);
    const userFinalizeBatch = createEmptyBatch();
    userFinalizeBatch.disputeFinalizations.push({
      counterentity: counterparty.entityId,
      initialNonce: disputeNonce,
      finalNonce: userFinalNonce,
      proposerIsLeft: false,
      initialProofbodyHash,
      finalProofbody: proofBodyForAbi(userProofbody),
      starterArguments: starterCounterArguments,
      otherArguments: '0x',
      sig: userFinalSig,
      startedByLeft: false,
      cooperative: false,
    });
    const userFinalizeSigned = await signDepositoryBatch(depository, watched.entityId, watched.privateKey, userFinalizeBatch);
    await (await depository.connect(watched.wallet).processBatch(
      watched.entityId,
      userFinalizeSigned.encodedBatch,
      userFinalizeSigned.hankoData,
      userFinalizeSigned.nonce,
      { nonce: await nextNonce(watched.wallet) },
    )).wait();

    const disputeAccount = await depository._accounts(accountKey);
    expect(disputeAccount.nonce).toBe(1n << 40n);
    expect(disputeAccount.disputeHash).toBe(ethers.ZeroHash);

    const sweepResult = await runWatchtowerSweep(towerServer.store, {
      lookupKey,
      towerPrivateKey: tower.privateKey,
      providerFactory: () => provider,
      contractFactory: () => {
        const liveContract = depository.connect(tower);
        return {
          _accounts: (acctKey: string) => liveContract._accounts(acctKey),
          watchtowerCounterDispute: (
            entityId: string,
            finalization: Parameters<typeof liveContract.watchtowerCounterDispute>[1],
            lastResortBlocks: number,
            sequence: number,
            ownerHanko: string,
          ) => liveContract.watchtowerCounterDispute(
            entityId,
            finalization,
            BigInt(lastResortBlocks),
            BigInt(sequence),
            ownerHanko,
          ),
        };
      },
    });
    expect(sweepResult).toEqual({
      scanned: 1,
      submitted: 0,
      skipped: 1,
      errors: 0,
    });

    const actionResponse = await fetch(`http://127.0.0.1:${towerServer.server.port}/api/watchtower/actions/${lookupKey}`);
    expect(actionResponse.ok).toBe(true);
    const actionPayload = await actionResponse.json() as { ok: boolean; receipts?: StoredTowerActionReceipt[] };
    expect(actionPayload.ok).toBe(true);
    expect(actionPayload.receipts?.at(-1)?.status).toBe('skipped');

    await provider.destroy();
  }, 120_000);
});
