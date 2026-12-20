import { applyRuntimeTx } from '../../../runtime/tx/tx-handlers';
import { detachLiveJAdapter } from '../../../runtime/j-submit/live-jadapters';
import { registerPendingCommittedJOutbox, splitJOutboxForDurableSubmit, hasReadyCommittedJOutbox } from '../../../runtime/j-submit/j-submit-state';
import { getNextGovernanceSubmitTimestamp } from '../../../runtime/registration/governance-submit-state';
import { submitRuntimeJOutbox } from '../../../runtime/j-submit/j-submit';
import { buildCanonicalJReplicaSnapshot, buildDurableRuntimeMachineSnapshot, restoreDurableRuntimeSnapshot } from '../../../node/storage/wal/snapshot';
import { registerSignerKey } from '../../../account/crypto';
import { requireRuntimeMempool } from '../../../runtime/mempool/input-queue';
import type { RuntimeReplica, RuntimeTx } from '../../../runtime/types';
import { describe, expect, test } from 'bun:test';
import { ethers } from 'ethers';
import { buildSingleSignerHanko } from '../../../hanko/batch';
import { lazySingleSignerEntityId } from '../../../hanko/short';
import { hashTargetReveal } from '../../../protocol/htlc/target-reveal';
import type { HashLadderRegistration } from '../../../jurisdiction/machine/batch';
import { ERC20Mock__factory } from '../../../../jurisdictions/typechain-types';

import { encodeSingleSignerBoard } from '../../../entity/factory';
import { createJAdapter } from '../../../jurisdiction/adapter';
import { verifyCanonicalReceiptProof } from '../../../jurisdiction/machine/receipt-codec';
import { createEmptyEnv } from '../../../runtime';
import { bindScenarioJReplica, createJReplica, createJurisdictionConfig } from '../../../scenarios/harness/boot';
import {
  advanceScenarioPastDisputeTimeout,
  pinScenarioJurisdictionUnix,
  readScenarioJurisdictionUnix,
} from '../../../scenarios/harness/helpers';
import type { EntityReplica } from '../../../entity/types';

const makeReplica = (entityId: string, signerId: string): EntityReplica =>
  ({
    entityId,
    signerId,
    entityEncPubKey: '',
    mempool: [],
    isProposer: true,
    state: {
      entityId,
      height: 0,
      timestamp: 1,
      nonces: new Map(),
      proposals: new Map(),
      config: {
        mode: 'proposer-based',
        threshold: 1n,
        validators: [signerId],
        shares: { [signerId]: 1n },
      },
      reserves: new Map(),
      accounts: new Map(),
      deferredAccountProposals: new Map(),
      lastFinalizedJHeight: 0,
      profile: {
        name: 'BrowserVM Entity',
        isHub: false,
        avatar: '',
        bio: '',
        website: '',
      },
      paybook: { entries: new Map(), feesEarned: 0n },
      swapTradingPairs: [],
    },
  }) as EntityReplica;

describe('BrowserVM JAdapter boundary', () => {
  test('mined Target receipt survives committed submitted result, shallow reorg and restart before D_target=1233', async () => {
    const adapter = await createJAdapter({ mode: 'browservm', chainId: 31337 });
    try {
      const signer = new ethers.Wallet(`0x${'51'.repeat(32)}`);
      const entityId = lazySingleSignerEntityId(signer.address);
      const fullSecret = `0x${'22'.repeat(32)}`;
      const registration: HashLadderRegistration = {
        counterpartyEntity: `0x${'33'.repeat(32)}`, targetRole: true,
        fullHash: ethers.keccak256(fullSecret), partialRoot: ethers.ZeroHash,
        witness: { fillRatio: 65535, fullSecret,
          reveals: [ethers.ZeroHash, ethers.ZeroHash, ethers.ZeroHash, ethers.ZeroHash] },
      };
      const revealHash = hashTargetReveal(31337, adapter.addresses.depository, entityId, registration);
      const tx = { type: 'hashLadderReveal' as const, entityId, timestamp: 1149000,
        data: { registration, revealHash, signerId: signer.address.toLowerCase(),
          hankoSignature: buildSingleSignerHanko(entityId, revealHash, signer.privateKey) } };
      const env = createEmptyEnv('browservm-target-reveal');
      env.scenarioMode = true;
      env.state.timestamp = 1_173_000;
      registerSignerKey(env, signer.address.toLowerCase(), ethers.getBytes(signer.privateKey));
      await bindScenarioJReplica(env, createJReplica(env, 'Target', adapter.addresses.depository), adapter);
      const nonce = await adapter.depository.entityNonces(entityId);
      await pinScenarioJurisdictionUnix(env, adapter, 1173);
      const beforeReveal = await adapter.snapshot();
      const durable = splitJOutboxForDurableSubmit([{ jurisdictionName: 'Target', jTxs: [tx] }]).durable;
      registerPendingCommittedJOutbox(env, durable);
      const queued: RuntimeTx[] = [];
      const deps = { enqueueRuntimeInputs: (target: RuntimeReplica, _inputs: unknown, txs: RuntimeTx[] = []) => {
        queued.push(...txs);
        requireRuntimeMempool(target).runtimeTxs.push(...txs);
      } };
      await submitRuntimeJOutbox(env, env.infrastructure!.pendingCommittedJOutbox!, deps);
      await submitRuntimeJOutbox(env, env.infrastructure!.pendingCommittedJOutbox!, deps);
      expect(queued).toHaveLength(1);
      requireRuntimeMempool(env).runtimeTxs = [];
      const submitted = queued.shift();
      if (submitted?.type !== 'recordGovernanceJSubmitResult') throw new Error('TEST_REVEAL_SUBMITTED_RESULT_MISSING');
      expect(submitted.data.outcome).toBe('submitted');
      expect(submitted.data.txHash).toMatch(/^0x[0-9a-f]{64}$/);
      await applyRuntimeTx(env, submitted, { isReplay: false });
      const committed = buildDurableRuntimeMachineSnapshot(env);
      const read = () => adapter.depository.getHashLadderReveal(entityId, registration.counterpartyEntity,
        ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(['bytes32', 'bytes32'],
          [registration.fullHash, registration.partialRoot])), true);
      const record = await read();
      expect(record[0]).toBe(65535n);
      expect(record[1]).toBe(1173n);
      await adapter.revert(beforeReveal);
      expect((await read())[0]).toBe(0n);
      detachLiveJAdapter(env, 'Target', adapter);
      const recovered = createEmptyEnv('target-reorg-restart');
      restoreDurableRuntimeSnapshot(recovered, committed);
      recovered.scenarioMode = true;
      registerSignerKey(recovered, signer.address.toLowerCase(), ethers.getBytes(signer.privateKey));
      await bindScenarioJReplica(recovered, recovered.state.jReplicas.get('Target')!, adapter);
      expect(recovered.infrastructure!.pendingCommittedJOutbox).toHaveLength(1);
      const dueAt = getNextGovernanceSubmitTimestamp(recovered);
      expect(dueAt).not.toBeNull();
      expect(dueAt!).toBeLessThan(1_233_000);
      recovered.state.timestamp = dueAt!;
      expect(hasReadyCommittedJOutbox(recovered)).toBe(true);
      await submitRuntimeJOutbox(recovered, recovered.infrastructure!.pendingCommittedJOutbox!, deps);
      expect((await read())[0]).toBe(65535n);
      expect((await read())[1]).toBe(BigInt(dueAt! / 1000));
      const republished = await read();
      requireRuntimeMempool(recovered).runtimeTxs = [];
      const retryResult = queued.shift();
      if (retryResult?.type !== 'recordGovernanceJSubmitResult') throw new Error('TEST_REVEAL_RETRY_RESULT_MISSING');
      expect(retryResult.data.outcome).toBe('submitted');
      await applyRuntimeTx(recovered, retryResult, { isReplay: false });
      // A second receipt still cannot retire the witness without authenticated finality.
      expect(recovered.infrastructure!.pendingCommittedJOutbox).toHaveLength(1);
      expect((await adapter.submitTx(tx, { env })).success).toBe(true);
      expect(await read()).toEqual(republished);
      expect(await adapter.depository.entityNonces(entityId)).toBe(nonce);
      const forged = { ...tx, data: { ...tx.data, registration: { ...registration, counterpartyEntity: `0x${'44'.repeat(32)}` } } };
      expect((await adapter.submitTx(forged, { env })).success).toBe(false);
    } finally { await adapter.close(); }
  }, 30_000);

  test('reads a newly registered ERC20 from its contract without changing EVM state', async () => {
    const adapter = await createJAdapter({ mode: 'browservm', chainId: 31337 });
    try {
      const token = await new ERC20Mock__factory(adapter.signer).deploy('Spice', 'SPICE', 6, 1_000_000n, { gasLimit: 5_000_000n });
      await token.waitForDeployment();
      const address = await token.getAddress();
      await (await token.approve(adapter.addresses.depository, 1n)).wait();
      await (await adapter.depository.adminRegisterExternalToken({
        entity: ethers.ZeroHash, contractAddress: address, externalTokenId: 0,
        tokenType: 0, internalTokenId: 0, amount: 1n,
      })).wait();
      if (!adapter.captureStateRoot) throw new Error('BROWSERVM_STATE_ROOT_READER_MISSING');
      const before = ethers.hexlify(await adapter.captureStateRoot());
      const registered = (await adapter.getTokenRegistry()).find(item => item.address.toLowerCase() === address.toLowerCase());
      expect(registered).toMatchObject({ symbol: 'SPICE', name: 'Spice', decimals: 6, tokenType: 0 });
      expect(registered?.tokenId).toBe(4);
      expect(ethers.hexlify(await adapter.captureStateRoot())).toBe(before);
    } finally { await adapter.close(); }
  }, 30_000);

  test('uses the Runtime-owned clock for absolute scenario dispute deadlines', async () => {
    const adapter = await createJAdapter({ mode: 'browservm', chainId: 31337 });
    const env = createEmptyEnv('browservm-scenario-clock');
    env.state.timestamp = 147_000;
    const externalRpcPinUnix = 4_102_500_000;
    const disputeStartUnix = 147;
    const disputeTimeoutUnix = 157;
    try {
      await pinScenarioJurisdictionUnix(env, adapter, externalRpcPinUnix);
      expect(env.state.timestamp).toBe(disputeStartUnix * 1000);
      expect(await readScenarioJurisdictionUnix(adapter)).toBe(disputeStartUnix);

      const advanced = await advanceScenarioPastDisputeTimeout(env, adapter, disputeTimeoutUnix);
      expect(advanced).toEqual({
        startUnix: disputeStartUnix,
        finalUnix: disputeTimeoutUnix,
        advancedSeconds: 10,
      });
      expect(env.state.timestamp).toBe(disputeTimeoutUnix * 1000);
      expect(await readScenarioJurisdictionUnix(adapter)).toBe(disputeTimeoutUnix);

      expect(await advanceScenarioPastDisputeTimeout(env, adapter, disputeTimeoutUnix)).toEqual({
        startUnix: disputeTimeoutUnix,
        finalUnix: disputeTimeoutUnix,
        advancedSeconds: 0,
      });
      expect(await advanceScenarioPastDisputeTimeout(env, adapter, disputeTimeoutUnix - 5)).toEqual({
        startUnix: disputeTimeoutUnix,
        finalUnix: disputeTimeoutUnix,
        advancedSeconds: 0,
      });
      expect(env.state.timestamp).toBe(disputeTimeoutUnix * 1000);
      expect(await readScenarioJurisdictionUnix(adapter)).toBe(disputeTimeoutUnix);

      await expect(
        adapter.provider.send('evm_setNextBlockTimestamp', [disputeTimeoutUnix + 1]),
      ).rejects.toThrow('BROWSERVM_RPC_METHOD_UNSUPPORTED');
    } finally {
      await adapter.close();
    }
  }, 30_000);

  test('contract reads never mutate the BrowserVM state root', async () => {
    const adapter = await createJAdapter({ mode: 'browservm', chainId: 31337 });
    try {
      const capture = adapter.captureStateRoot;
      if (!capture) throw new Error('BROWSERVM_STATE_ROOT_READER_MISSING');
      const before = ethers.hexlify(await capture());
      await adapter.depository.entityRegistry();
      await adapter.depository.getTokensLength();
      await adapter.getReserves(ethers.ZeroHash, 1);
      const token = (await adapter.getTokenRegistry()).find(candidate => candidate.symbol === 'USDC');
      if (!token) throw new Error('BROWSERVM_USDC_REGISTRY_ENTRY_MISSING');
      await adapter.getErc20Balance(token.address, ethers.ZeroAddress);
      await expect(
        adapter.getErc20Balance(adapter.addresses.depository, ethers.ZeroAddress),
      ).rejects.toThrow('BROWSERVM_ERC20_BALANCE_READ_FAILED');
      expect(await adapter.getDebts?.(ethers.ZeroHash, 1)).toEqual([]);
      const after = ethers.hexlify(await capture());
      expect(after).toBe(before);
    } finally {
      await adapter.close();
    }
  });

  test('serializes a checkpointed read with a concurrent faucet write', async () => {
    const adapter = await createJAdapter({ mode: 'browservm', chainId: 31337 });
    const browserVM = adapter.getBrowserVM();
    if (!browserVM) throw new Error('BROWSERVM_PROVIDER_MISSING');
    const vm = (browserVM as unknown as {
      vm: { evm: { runCall: (request: unknown) => Promise<unknown> } };
    }).vm;
    const originalRunCall = vm.evm.runCall.bind(vm.evm);
    let enterRead!: () => void;
    const readEntered = new Promise<void>((resolve) => { enterRead = resolve; });
    let releaseRead!: () => void;
    const readRelease = new Promise<void>((resolve) => { releaseRead = resolve; });
    let pauseFirstRead = true;
    vm.evm.runCall = async (request: unknown): Promise<unknown> => {
      if (pauseFirstRead) {
        pauseFirstRead = false;
        enterRead();
        await readRelease;
      }
      return originalRunCall(request);
    };
    const target = '0x000000000000000000000000000000000000dEaD';
    try {
      const beforeRoot = ethers.hexlify(await adapter.captureStateRoot!());
      const read = adapter.getReserves(ethers.ZeroHash, 1);
      await readEntered;
      if (!browserVM.fundSignerWallet) throw new Error('BROWSERVM_FAUCET_MISSING');
      const write = browserVM.fundSignerWallet(target);
      const writeState = await Promise.race([
        write.then(() => 'resolved' as const),
        Bun.sleep(25).then(() => 'blocked' as const),
      ]);
      expect(writeState).toBe('blocked');

      releaseRead();
      await read;
      await write;

      expect(await browserVM.getEthBalance?.(target)).toBe(1_000n * 10n ** 18n);
      expect(ethers.hexlify(await adapter.captureStateRoot!())).not.toBe(beforeRoot);
    } finally {
      releaseRead();
      vm.evm.runCall = originalRunCall;
      await adapter.close();
    }
  }, 30_000);

  test('allocates distinct nonces to concurrent public writes', async () => {
    const adapter = await createJAdapter({ mode: 'browservm', chainId: 31337 });
    const browserVM = adapter.getBrowserVM();
    if (!browserVM) throw new Error('BROWSERVM_PROVIDER_MISSING');
    const provider = browserVM as unknown as {
      runTxWithNonce: (
        signer: unknown,
        buildTx: (nonce: bigint) => unknown,
      ) => Promise<unknown>;
    };
    const originalRunTxWithNonce = provider.runTxWithNonce.bind(provider);
    const allocatedNonces: bigint[] = [];
    provider.runTxWithNonce = async (signer, buildTx) => originalRunTxWithNonce(
      signer,
      (nonce) => {
        allocatedNonces.push(nonce);
        return buildTx(nonce);
      },
    );
    const deployerKey = ethers.getBytes(
      '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80',
    );
    const firstTarget = '0x000000000000000000000000000000000000dEaD';
    const secondTarget = '0x000000000000000000000000000000000000bEEF';
    try {
      const [firstHash, secondHash] = await Promise.all([
        browserVM.transferNative(deployerKey, firstTarget, 11n),
        browserVM.transferNative(deployerKey, secondTarget, 22n),
      ]);
      expect(allocatedNonces).toHaveLength(2);
      expect(allocatedNonces[1]).toBe(allocatedNonces[0]! + 1n);
      expect(firstHash).not.toBe(secondHash);
      expect(await browserVM.getEthBalance?.(firstTarget)).toBe(11n);
      expect(await browserVM.getEthBalance?.(secondTarget)).toBe(22n);
    } finally {
      provider.runTxWithNonce = originalRunTxWithNonce;
      await adapter.close();
    }
  }, 30_000);

  test('rejects replayed or stale signed nonces before mutating BrowserVM state', async () => {
    const adapter = await createJAdapter({ mode: 'browservm', chainId: 31337 });
    const browserVM = adapter.getBrowserVM();
    if (!browserVM?.fundSignerWallet || !browserVM.getEthBalance) {
      throw new Error('BROWSERVM_SIGNED_TX_API_MISSING');
    }
    const wallet = new ethers.Wallet(
      '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412d5f0e9e25b1c8b',
    );
    const firstTarget = '0x000000000000000000000000000000000000dEaD';
    const staleTarget = '0x000000000000000000000000000000000000bEEF';
    try {
      await browserVM.fundSignerWallet(wallet.address);
      const sign = (to: string, value: bigint) => wallet.signTransaction({
        chainId: 31337,
        nonce: 0,
        gasLimit: 21_000,
        gasPrice: 10,
        to,
        value,
      });
      const signed = await sign(firstTarget, 17n);
      await browserVM.executeSignedTx(signed);
      const committedRoot = ethers.hexlify(await adapter.captureStateRoot!());
      expect(await browserVM.getEthBalance(firstTarget)).toBe(17n);

      await expect(browserVM.executeSignedTx(signed))
        .rejects.toThrow('BROWSERVM_RECEIPT_DUPLICATE_TRANSACTION');
      expect(ethers.hexlify(await adapter.captureStateRoot!())).toBe(committedRoot);
      expect(await browserVM.getEthBalance(firstTarget)).toBe(17n);

      await expect(browserVM.executeSignedTx(await sign(staleTarget, 23n))).rejects.toThrow();
      expect(ethers.hexlify(await adapter.captureStateRoot!())).toBe(committedRoot);
      expect(await browserVM.getEthBalance(staleTarget)).toBe(0n);
    } finally {
      await adapter.close();
    }
  }, 30_000);

  test('BrowserVM exposes the block gas limit independently of the durable send budget', async () => {
    const adapter = await createJAdapter({ mode: 'browservm', chainId: 31337 });
    try {
      expect((await adapter.provider.getBlock('latest'))?.gasLimit).toBe(200_000_000n);
      const prepared = await adapter.prepareDurableTransaction(
        ethers.getBytes(`0x${'51'.repeat(32)}`),
        { to: adapter.addresses.depository, data: '0x', value: 0n },
        async () => 'accepted',
      );
      expect(ethers.Transaction.from(prepared.rawTransaction).gasLimit).toBe(30_000_000n);
    } finally { await adapter.close(); }
  }, 30_000);

  test('mines a reverted signed tx like a real chain: hash returned, status-0 receipt, nonce consumed', async () => {
    const adapter = await createJAdapter({ mode: 'browservm', chainId: 31337 });
    const browserVM = adapter.getBrowserVM();
    const { BrowserVMProvider } = await import('../../../jurisdiction/adapter/browservm/browservm-provider');
    if (!(browserVM instanceof BrowserVMProvider)) {
      throw new Error('BROWSERVM_SIGNED_TX_API_MISSING');
    }
    const wallet = new ethers.Wallet(
      '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a',
    );
    try {
      await browserVM.fundSignerWallet(wallet.address);
      const sign = (nonce: number) => wallet.signTransaction({
        chainId: 31337,
        nonce,
        gasLimit: 100_000,
        gasPrice: 10,
        to: adapter.addresses.depository,
        data: '0xdeadbeef',
      });
      // Production registration reads a mined revert from its receipt
      // (status 0 -> mined-failure); BrowserVM threw instead.
      const before = await adapter.snapshot();
      browserVM.beginJurisdictionBlock(1_700_000_000_000);
      let second: string;
      try {
        const hash = await browserVM.executeSignedTx(await sign(0));
        expect(browserVM.getTransactionReceipt(hash)?.status).toBe(0);
        await expect(browserVM.executeSignedTx(await sign(0))).rejects.toThrow();
        second = await browserVM.executeSignedTx(await sign(1));
      } finally { browserVM.endJurisdictionBlock(); }
      const failed = await adapter.provider.getTransactionReceipt(second);
      expect(failed).toMatchObject({ status: 0, index: 1, logs: [] });
      expect(failed?.type).toBe(browserVM.getTransactionReceipt(second)?.type);
      await adapter.revert(before);
      expect(await adapter.provider.getTransactionReceipt(second)).toBeNull();
    } finally {
      await adapter.close();
    }
  }, 30_000);

  test('proves EntityRegistered after an empty-log transaction in the same block', async () => {
    const adapter = await createJAdapter({ mode: 'browservm', chainId: 31337 });
    try {
      await adapter.deployStack();
      const browserVM = adapter.getBrowserVM();
      if (!browserVM) throw new Error('BROWSERVM_PROVIDER_MISSING');

      browserVM.beginJurisdictionBlock(1_700_000_000_000);
      const transferHash = await browserVM.transferNative(
        ethers.getBytes('0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80'),
        '0x000000000000000000000000000000000000dEaD',
        1n,
      );
      const { txHash: registrationHash } = await browserVM.registerNumberedEntitiesBatch([
        encodeSingleSignerBoard(`0x${'53'.repeat(20)}`),
      ]);
      const blockNumber = browserVM.getBlockHeight();
      browserVM.endJurisdictionBlock();

      const transferReceipt = browserVM.getTransactionReceipt(transferHash);
      const registrationReceipt = browserVM.getTransactionReceipt(registrationHash);
      expect(transferReceipt?.logs).toHaveLength(0);
      expect(transferReceipt?.data).toBe('0x');
      expect(transferReceipt?.transactionIndex).toBe(0);
      expect(registrationReceipt?.data).toMatch(/^0x[0-9a-f]+$/);
      expect(registrationReceipt?.transactionIndex).toBe(1);
      expect(BigInt(registrationReceipt?.cumulativeGasUsed ?? 0n))
        .toBeGreaterThan(BigInt(transferReceipt?.cumulativeGasUsed ?? 0n));

      const logs = await browserVM.getAuthenticatedLogsForRange(
        blockNumber,
        blockNumber,
        [adapter.addresses.entityRegistry],
      );
      const registrationLogs = logs.filter(log => (
        log.topics[0] === ethers.id('EntityRegistered(bytes32,uint256,bytes32)').toLowerCase()
      ));
      expect(registrationLogs).toHaveLength(1);
      expect(registrationLogs[0]?.transactionHash).toBe(registrationHash.toLowerCase());
      expect(registrationLogs[0]?.transactionIndex).toBe(1);
      await expect(verifyCanonicalReceiptProof(registrationLogs[0]!.receiptProof))
        .resolves.toBeUndefined();

      const checkpoint = browserVM.captureChainCheckpoint();
      const duplicateIndex = structuredClone(checkpoint);
      const sameBlockReceipts = duplicateIndex.txReceipts.filter(([, receipt]) => (
        receipt.blockNumber === blockNumber
      ));
      sameBlockReceipts[1]![1].transactionIndex = 0;
      await expect(browserVM.restoreChainCheckpoint(duplicateIndex))
        .rejects.toThrow('J_RECEIPT_TRANSACTION_INDEX_GAP');
      expect(browserVM.captureChainCheckpoint()).toEqual(checkpoint);

      const wrongRoot = structuredClone(checkpoint);
      const rootEntry = wrongRoot.blockReceiptRoots.find(([height]) => height === blockNumber);
      if (!rootEntry) throw new Error('BROWSERVM_TEST_RECEIPT_ROOT_MISSING');
      rootEntry[1] = `0x${'11'.repeat(32)}`;
      await expect(browserVM.restoreChainCheckpoint(wrongRoot))
        .rejects.toThrow('BROWSERVM_CHECKPOINT_RECEIPT_ROOT_MISMATCH');
      expect(browserVM.captureChainCheckpoint()).toEqual(checkpoint);
    } finally {
      await adapter.close();
    }
  });

  test('receipt log offsets exclude a replacement block at the same height', async () => {
    const { BrowserVMProvider } = await import('../../../jurisdiction/adapter/browservm/browservm-provider');
    const adapter = await createJAdapter({ mode: 'browservm', chainId: 31337 });
    try {
      const vm = adapter.getBrowserVM();
      if (!(vm instanceof BrowserVMProvider)) throw new Error('BROWSERVM_PROVIDER_MISSING');
      const register = (byte: string) => vm.registerNumberedEntitiesBatch([
        encodeSingleSignerBoard(`0x${byte.repeat(20)}`),
      ]);
      const minePair = async (timestamp: number, first: string, second: string) => {
        vm.beginJurisdictionBlock(timestamp);
        try {
          await register(first);
          const { txHash } = await register(second);
          return vm.getTransactionReceipt(txHash)!;
        } finally { vm.endJurisdictionBlock(); }
      };
      const before = await adapter.snapshot();
      const dropped = await minePair(1_700_000_000_000, '51', '52');
      expect(vm.getBlockLogOffset(dropped)).toBeGreaterThan(0);
      await adapter.revert(before);

      // BrowserVM hashes the header before executing transactions. Change the header timestamp by a full second.
      const current = await minePair(1_700_000_001_000, '53', '54');
      expect(current.blockNumber).toBe(dropped.blockNumber);
      expect(current.blockHash).not.toBe(dropped.blockHash);
      expect(vm.getTransactionReceipt(dropped.transactionHash)).toBeNull();
      expect(vm.getBlockLogOffset(dropped)).toBe(0);
      const height = current.blockNumber;
      const logs = vm.getLogs({ fromBlock: height, toBlock: height });
      expect(logs.every(log => log.blockHash === current.blockHash)).toBe(true);
      const indexes = logs.filter(log => log.transactionHash === current.transactionHash).map(log => log.logIndex);
      expect(indexes[0]).toBeGreaterThan(0);
      const receipt = await adapter.provider.getTransactionReceipt(current.transactionHash);
      expect(receipt?.logs.map(log => log.index)).toEqual(indexes);
    } finally { await adapter.close(); }
  }, 30_000);

  test('reset removes receipt commitments beyond the fresh chain head', async () => {
    const adapter = await createJAdapter({ mode: 'browservm', chainId: 31337 });
    try {
      await adapter.deployStack();
      const browserVM = adapter.getBrowserVM();
      if (!browserVM) throw new Error('BROWSERVM_PROVIDER_MISSING');
      const registration = await adapter.entityRegistry.registerNumberedEntity(encodeSingleSignerBoard(`0x${'54'.repeat(20)}`));
      const staleHeight = Number((await registration.wait())?.blockNumber ?? 0);
      expect(browserVM.captureChainCheckpoint().blockReceiptRoots.some(([height]) => height === staleHeight))
        .toBe(true);

      await browserVM.reset();
      const fresh = browserVM.captureChainCheckpoint();
      expect(fresh.blockHeight).toBeLessThan(staleHeight);
      expect(fresh.blockReceiptRoots.every(([height]) => height <= fresh.blockHeight)).toBe(true);
      expect(fresh.blockReceiptRoots.some(([height]) => height === staleHeight)).toBe(false);
    } finally {
      await adapter.close();
    }
  });

  test('dump/load restores authenticated receipt and block-header history', async () => {
    const adapter = await createJAdapter({ mode: 'browservm', chainId: 31337 });
    try {
      await adapter.deployStack();
      const browserVM = adapter.getBrowserVM();
      if (!browserVM) throw new Error('BROWSERVM_PROVIDER_MISSING');
      const first = await adapter.entityRegistry.registerNumberedEntity(encodeSingleSignerBoard(`0x${'51'.repeat(20)}`));
      const firstReceipt = await first.wait();
      const persistedHeight = Number(firstReceipt?.blockNumber ?? 0);
      const dumped = await adapter.dumpState();

      await (await adapter.entityRegistry.registerNumberedEntity(encodeSingleSignerBoard(`0x${'52'.repeat(20)}`))).wait();
      expect(await adapter.getCurrentBlockNumber?.()).toBeGreaterThan(persistedHeight);

      const { chain: _chain, ...missingChain } = dumped;
      await expect(adapter.loadState(missingChain as never)).rejects.toThrow('BROWSERVM_CHAIN_STATE_MISSING');

      await adapter.loadState(dumped);
      expect(await adapter.getCurrentBlockNumber?.()).toBe(persistedHeight);
      const restoredLogs = browserVM.getLogs({
        address: adapter.addresses.entityRegistry,
        fromBlock: persistedHeight,
        toBlock: persistedHeight,
      });
      expect(restoredLogs.some((log) => log.transactionHash === firstReceipt?.hash)).toBe(true);
    } finally {
      await adapter.close();
    }
  });

  test('deploys, supports typed contracts, snapshots, and feeds watcher events', async () => {
    const adapter = await createJAdapter({ mode: 'browservm', chainId: 31337 });
    try {
      await adapter.deployStack();
      expect(adapter.mode).toBe('browservm');
      expect(adapter.getBrowserVM()).not.toBeNull();
      expect(adapter.addresses.depository).toMatch(/^0x[0-9a-fA-F]{40}$/);
      expect(adapter.addresses.entityRegistry).toMatch(/^0x[0-9a-fA-F]{40}$/);
      expect(await adapter.depository.getTokensLength()).toBeGreaterThan(1n);

      const beforeSnapshot = await adapter.entityRegistry.nextNumber();
      const beforeSnapshotBlock = await adapter.getCurrentBlockNumber?.();
      const snapshot = await adapter.snapshot();
      await (await adapter.entityRegistry.registerNumberedEntity(encodeSingleSignerBoard(`0x${'33'.repeat(20)}`))).wait();
      expect(await adapter.entityRegistry.nextNumber()).toBe(beforeSnapshot + 1n);
      await adapter.revert(snapshot);
      expect(await adapter.entityRegistry.nextNumber()).toBe(beforeSnapshot);
      expect(await adapter.getCurrentBlockNumber?.()).toBe(beforeSnapshotBlock);
      const browserVM = adapter.getBrowserVM();
      if (!browserVM || beforeSnapshotBlock === undefined) throw new Error('BROWSERVM_CHECKPOINT_API_MISSING');
      expect(browserVM.getLogs({ fromBlock: beforeSnapshotBlock + 1 })).toHaveLength(0);

      const env = createEmptyEnv('browservm-adapter-boundary');
      env.scenarioMode = true;
      env.state.timestamp = 1;
      const jReplica = await bindScenarioJReplica(
        env,
        createJReplica(env, 'BrowserVM Adapter', adapter.addresses.depository),
        adapter,
      );
      expect(jReplica.watcherConfirmationDepth).toBe(adapter.getFinalityDepth?.());
      expect(jReplica.chainId).toBe(Number(adapter.chainId));
      expect(jReplica.contracts).toEqual(adapter.addresses);
      expect(buildCanonicalJReplicaSnapshot(jReplica).watcherConfirmationDepth).toBe(0);
      const entityId = `${'0x'}${'44'.repeat(32)}`;
      const signerId = '1';
      const entityReplica = makeReplica(entityId, signerId);
      entityReplica.state.config.jurisdiction = createJurisdictionConfig(
        jReplica.name,
        adapter.addresses.depository,
        adapter.addresses.entityRegistry,
        'browservm://',
        Number(adapter.chainId),
      );
      env.state.eReplicas.set(`${entityId}:${signerId}`, entityReplica);

      adapter.startWatching(env);
      const events = await adapter.debugFundReserves(entityId, 1, 123n);
      expect(events.some((event) => event.name === 'ReserveUpdated')).toBe(true);

      const runtimeTxs = env.runtimeMempool?.runtimeTxs ?? [];
      expect(runtimeTxs.some((tx) => tx.type === 'observeJRange')).toBe(true);
      expect(runtimeTxs.some((tx) => tx.type === 'recordAuthenticatedJAuthority')).toBe(true);
      expect(runtimeTxs.some((tx) => tx.type === 'observeJRange' &&
        tx.data.blocks.flatMap(block => block.events).some(event => event.type === 'ReserveUpdated'))).toBe(true);

      // A receipt changes only validator-local observed jurisdiction history.
      // It must not inject a financial j_event directly into Entity consensus;
      // the separately tested J-prefix quorum path turns this observation into
      // an exact certified range after every validator verifies its own prefix.
      expect(env.runtimeMempool?.entityInputs ?? []).toHaveLength(0);
      expect(entityReplica.state.reserves.has(1)).toBe(false);
    } finally {
      await adapter.close();
    }
  });
});

test('BrowserVM rejects invalid restore addresses before mutating the trie', async () => {
  const { BrowserVMProvider } = await import('../../../jurisdiction/adapter/browservm/browservm-provider');
  const vm = new BrowserVMProvider();
  await vm.init({ chainId: 31337 });
  const state = await vm.serializeState();
  for (const depository of ['bad', '0x12', `0x${'12'.repeat(21)}`]) {
    await expect(vm.restoreState({ ...state, addresses: { ...state.addresses, depository } }))
      .rejects.toThrow('BROWSERVM_STATE_ADDRESS_INVALID');
    expect((await vm.serializeState()).stateRoot).toBe(state.stateRoot);
  }
  for (const fromBlock of ['invalid', '', -1, 0.5]) {
    expect(() => vm.getLogs({ fromBlock })).toThrow('BROWSERVM_BLOCK_FILTER_INVALID');
  }
});

test('M3 BrowserVMProvider.getDebts skips forgiven mid-queue holes and estimateGas applies EIP-7623 floor', async () => {
  const { BrowserVMProvider } = await import('../../../jurisdiction/adapter/browservm/browservm-provider');
  const { BrowserVMEthersProvider } = await import('../../../jurisdiction/adapter/browservm/browservm-ethers-provider');
  const { createAddressFromString } = await import('@ethereumjs/util');
  const { Depository__factory } = await import('../../../../jurisdictions/typechain-types/index.ts');
  const vm = new BrowserVMProvider();
  await vm.init({ chainId: 31337 });
  const iface = Depository__factory.createInterface();
  const creditor = `0x${'ab'.repeat(32)}`;
  const abiCoder = ethers.AbiCoder.defaultAbiCoder();
  const origRun = vm.runReadOnlyCall.bind(vm);
  const calls: string[] = [];
  let mode: 'empty' | 'hole' = 'empty';
  Object.assign(vm, {
    depositoryAddress: createAddressFromString(`0x${'11'.repeat(20)}`),
    depositoryInterface: iface,
    runReadOnlyCall: async ({ data }: { data: Uint8Array }) => {
      const hex = ethers.hexlify(data);
      const decoded = iface.parseTransaction({ data: hex });
      calls.push(decoded?.name ?? 'unknown');
      if (decoded?.name === '_debtIndex') {
        return { execResult: { returnValue: ethers.getBytes(abiCoder.encode(['uint256'], [2n])), executionGasUsed: 0n } } as Awaited<ReturnType<typeof origRun>>;
      }
      if (decoded?.name === 'debtOutstanding') {
        const value = mode === 'empty' ? 0n : 50n;
        return { execResult: { returnValue: ethers.getBytes(abiCoder.encode(['uint256', 'uint256', 'uint256'], [0n, 0n, value])), executionGasUsed: 0n } } as Awaited<ReturnType<typeof origRun>>;
      }
      if (decoded?.name === '_debts') {
        const idx = BigInt(decoded.args[2] as bigint);
        const amount = idx === 2n ? 0n : 50n;
        return {
          execResult: {
            returnValue: ethers.getBytes(
              abiCoder.encode(
                ['bytes32', 'tuple(uint256 high, uint256 low)', 'uint64', 'uint192'],
                [creditor, { high: 0n, low: amount }, 1n, 1n],
              ),
            ),
            executionGasUsed: 0n,
          },
        } as Awaited<ReturnType<typeof origRun>>;
      }
      return { execResult: { returnValue: new Uint8Array(), executionGasUsed: 100n } } as Awaited<ReturnType<typeof origRun>>;
    },
  });
  expect(await vm.getDebts(creditor, 1)).toEqual([]);
  expect(calls).not.toContain('activeDebts');
  calls.length = 0;
  mode = 'hole';
  expect(await vm.getDebts(creditor, 1)).toEqual([{ creditor, amount: 50n }]);
  expect(calls.filter(name => name === '_debts')).toHaveLength(2);

  const ethersProvider = new BrowserVMEthersProvider(vm);
  const bigNonZeroData = `0x${'ff'.repeat(1_000)}`;
  const est = await ethersProvider.estimateGas({ to: `0x${'11'.repeat(20)}`, data: bigNonZeroData });
  const expectedFloor = 21_000n + 1_000n * 40n;
  expect(est).toBe((expectedFloor * 120n) / 100n + 10_000n);
});
