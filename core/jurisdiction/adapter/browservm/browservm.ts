/**
 * BrowserVM JAdapter.
 *
 * BrowserVM is not release evidence for public testnet/mainnet. It is the
 * local visual-debugger/simnet J-machine used by Graph3D, scenarios, and
 * deterministic browser demos. Keep the boundary explicit: runtime code talks
 * to this module through JAdapter only; BrowserVMProvider owns the in-memory
 * EVM details.
 */

import { ethers, type Provider, type Signer } from 'ethers';
import {
  Court__factory,
  Depository__factory,
  ClauseEvaluator__factory,
  EntityRegistry__factory,
} from '../../../../jurisdictions/typechain-types/index';

import type { RuntimeReplica } from '../../../runtime/types';
import type {
  JAdapter,
  JAdapterConfig,
} from '../types';
import type { BrowserVMProvider } from './browservm-provider';
import {
  assertDepositoryEntityRegistryBinding,
  assertJStackAddressMatch,
} from '../operations/stack-binding';
import { createBrowserVmHistoryWatcher } from './browservm-history';
import {
  createBrowserVmSubmitTx,
} from './browservm-submit';
import { createBrowserVmStateMethods } from './browservm-state-methods';
import { createBrowserVmIoMethods } from './browservm-io';
import { createSignerNonceSequencer } from '../rpc/write/rpc-transaction-sequencer';
import { prepareDurableTransaction } from '../rpc/write/prepared/durable-transaction';

export async function createBrowserVMAdapter(
  config: JAdapterConfig,
  provider: Provider,
  signer: Signer,
  browserVM: BrowserVMProvider,
): Promise<JAdapter> {
  if (config.fromReplica && !config.browserVMState) {
    throw new Error('BrowserVM cannot attach to fromReplica without browserVMState');
  }

  const addresses = {
    account: browserVM.getAccountAddress(),
    depository: browserVM.getDepositoryAddress(),
    entityRegistry: browserVM.getEntityRegistryAddress(),
    clauseEvaluator: browserVM.getClauseEvaluatorAddress(),
  };

  const account = Court__factory.connect(addresses.account, signer);
  const depository = Depository__factory.connect(addresses.depository, signer);
  const entityRegistry = EntityRegistry__factory.connect(addresses.entityRegistry, signer);
  const clauseEvaluator = ClauseEvaluator__factory.connect(addresses.clauseEvaluator, signer);

  let stackBindingVerified = false;
  const verifyStackBinding = async (context: string): Promise<void> => {
    stackBindingVerified = false;
    assertJStackAddressMatch(
      `${context}:depository`,
      addresses.depository,
      browserVM.getDepositoryAddress(),
    );
    assertJStackAddressMatch(
      `${context}:entity_registry`,
      addresses.entityRegistry,
      browserVM.getEntityRegistryAddress(),
    );
    await assertDepositoryEntityRegistryBinding(context, depository, addresses.entityRegistry, entityRegistry);
    stackBindingVerified = true;
  };
  await verifyStackBinding('browservm_connect');

  const historyWatcher = createBrowserVmHistoryWatcher({
    chainId: config.chainId,
    depositoryAddress: addresses.depository,
    entityRegistryAddress: addresses.entityRegistry,
    depository,
    entityRegistry,
    browserVM,
  });
  const submitTx = createBrowserVmSubmitTx({
    chainId: config.chainId,
    addresses,
    browserVM,
  });
  const stateMethods = createBrowserVmStateMethods(
    browserVM,
    () => {
      stackBindingVerified = false;
    },
    verifyStackBinding,
  );
  const ioMethods = createBrowserVmIoMethods(browserVM);
  const nonceSequencer = createSignerNonceSequencer(provider, true);

  const adapter: JAdapter = {
    mode: 'browservm',
    chainId: config.chainId,
    provider,
    signer,
    account,
    depository,
    entityRegistry,
    clauseEvaluator,
    addresses,
    get entityRegistryDeploymentBlock() { return browserVM.getEntityRegistryDeploymentBlock(); },
    setPendingSignedTransactionSource: nonceSequencer.setPendingSignedTransactionSource,
    async broadcastPreparedTransaction(rawTransaction) {
      return (await provider.broadcastTransaction(rawTransaction)).hash;
    },
    async prepareDurableTransaction(signerPrivateKey, request, accept) {
      const activeSigner = new ethers.Wallet(ethers.hexlify(signerPrivateKey), provider);
      return prepareDurableTransaction({
        signer: activeSigner,
        nativeTron: false,
        request,
        accept,
        sequencer: nonceSequencer,
        // Durable writes keep their own gas budget, independent of the block limit.
        buildOverrides: async () => ({ gasLimit: 30_000_000n }),
      });
    },
    ...stateMethods,
    ...ioMethods,

    submitTx,

    startWatching(env: RuntimeReplica): void {
      if (!stackBindingVerified) {
        throw new Error(`J_STACK_BINDING_UNVERIFIED:browservm:chainId=${config.chainId}`);
      }
      historyWatcher.startWatching(env);
    },

    wakeWatcher(): void {
      historyWatcher.wakeWatcher();
    },

    isWatching(): boolean {
      return historyWatcher.isWatching();
    },

    stopWatching(): void {
      historyWatcher.stopWatching();
    },

    async stopWatchingAndWait(): Promise<void> {
      await historyWatcher.stopWatchingAndWait();
    },

    async pollNow(): Promise<void> {
      await historyWatcher.pollNow();
    },

    getWatcherScanProgress() {
      return historyWatcher.getProgress();
    },

    async close(): Promise<void> {
      await adapter.stopWatchingAndWait();
    },
  };

  return adapter;
}
