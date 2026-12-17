import { spawn, type ChildProcess } from 'node:child_process';
import { open } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { toQuantity, type Signer } from 'ethers';
import { safeStringify } from '../../core/protocol/serialization';
import { signalProcessGroup, stopProcessGroup } from '../../core/scripts/e2e/runners/process-group';
import { agreedBlock } from './deployment-evidence';
import { deployOnce, validatorProviders } from './deploy';
import {
  CHAIN_ID,
  RPC_PORTS,
  VALIDATOR_COUNT,
  VALIDATOR_INDEXES as NODE_INDEXES,
  fullNodeArgs,
  initializeNetwork,
  type ValidatorIndex as NodeIndex,
} from './network';

// Experimental local J. Production consensus, device budgets and capital remain separate gates.
const besu = process.env['XLNC_BESU_BIN'];
const rootArg = Bun.argv[2];
if (!besu || !rootArg || !process.env['JAVA_HOME']) {
  throw new Error('XLNC_PROTOTYPE_REQUIRES: XLNC_BESU_BIN, JAVA_HOME, output directory');
}
const root = resolve(rootArg);
const providers = validatorProviders();
const children: ChildProcess[] = [];
let nodeStartError: Error | undefined;
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => {
    for (const child of children) if (child?.pid) signalProcessGroup(child.pid, 'SIGKILL');
    console.error(`XLNC_INTERRUPTED:${signal}`);
    process.exit(signal === 'SIGTERM' ? 143 : 130);
  });
}

const startNode = async (index: NodeIndex): Promise<void> => {
  const name = `validator-${index + 1}`;
  const log = await open(join(root, `${name}.log`), 'a');
  try {
    const args = fullNodeArgs(root, index);
    const child = spawn(besu, args, { detached: true, stdio: ['ignore', log.fd, log.fd] });
    child.on('error', error => {
      nodeStartError = error;
    });
    children[index] = child;
  } finally {
    await log.close();
  }
};

const waitFor = async (predicate: () => Promise<boolean>, label: string, timeoutMs = 12000): Promise<void> => {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (nodeStartError) throw nodeStartError;
    const dead = children.find(child => child && (child.exitCode !== null || child.signalCode !== null));
    if (dead) throw new Error(`XLNC_NODE_EXIT:${dead.exitCode}:${dead.signalCode}:${label}`);
    if (await predicate()) return;
    await Bun.sleep(100);
  }
  throw new Error(`XLNC_TIMEOUT:${label}:logs=${root}`);
};

const waitForRpc = async (index: NodeIndex): Promise<void> => {
  await waitFor(async () => {
    const response = await fetch(`http://127.0.0.1:${RPC_PORTS[index]}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: safeStringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }),
    }).catch(error => {
      if (
        error instanceof Error &&
        'code' in error &&
        (error.code === 'ECONNREFUSED' || error.code === 'ConnectionRefused')
      )
        return null;
      throw error;
    });
    if (!response) return false;
    if (!response.ok) throw new Error(`XLNC_RPC_HTTP:${response.status}`);
    const payload: unknown = await response.json();
    if (!payload || typeof payload !== 'object' || !('result' in payload) || payload.result !== toQuantity(CHAIN_ID)) {
      throw new Error('XLNC_RPC_CHAIN_MISMATCH');
    }
    return true;
  }, `rpc-${index}`);
};

const stopNode = async (index: NodeIndex): Promise<void> => {
  const child = children[index];
  if (child?.pid && child.exitCode === null && child.signalCode === null) {
    await stopProcessGroup({
      pid: child.pid,
      signal: 'SIGTERM',
      termTimeoutMs: 3000,
      killTimeoutMs: 3000,
      timeoutError: 'XLNC_NODE_STOP_TIMEOUT',
    });
  }
  delete children[index];
};
const shutdown = async (): Promise<void> => {
  const results = await Promise.allSettled(NODE_INDEXES.map(stopNode));
  for (const result of results) if (result.status === 'rejected') throw result.reason;
};
const verifyRoots = (height: number, indexes: readonly NodeIndex[] = NODE_INDEXES) =>
  agreedBlock(
    indexes.map(i => providers[i]),
    height,
  );

// Verify both remaining validators stay at the same tip while a real transfer is pending.
const verifyQuorumLoss = async (signer: Signer, timeoutSeconds: number) => {
  await stopNode(2);
  const pending = await signer.sendTransaction({ to: await signer.getAddress(), value: 1n });
  const tip = await providers[0].getBlockNumber();
  const anchor = await verifyRoots(tip, [0, 1]);
  const start = performance.now();
  await Bun.sleep(2 * timeoutSeconds * 1000);
  const tips = await Promise.all([providers[0].getBlockNumber(), providers[1].getBlockNumber()]);
  const elapsedMs = Math.floor(performance.now() - start);
  if (tips.some(n => n !== tip) || (await providers[0].getTransactionReceipt(pending.hash)))
    throw new Error('XLNC_PROGRESS_WITHOUT_QUORUM');
  console.log(`XLNC_STAGE:two-validators-down-halted:height=${tip}:ms=${elapsedMs}`);
  await Promise.all([startNode(2), startNode(3)]);
  await Promise.all([waitForRpc(2), waitForRpc(3)]);
  await waitFor(async () => Boolean(await providers[0].getTransactionReceipt(pending.hash)), 'recovery-tx', 23000);
  const receipt = await providers[0].getTransactionReceipt(pending.hash);
  if (!receipt || receipt.hash !== pending.hash || receipt.status !== 1 || receipt.blockNumber <= tip)
    throw new Error('XLNC_RECOVERY_TRANSACTION_FAILED');
  const recovered = await verifyRoots(receipt.blockNumber);
  const retained = await verifyRoots(tip);
  if (recovered.hash !== receipt.blockHash || retained.hash !== anchor.hash || retained.stateRoot !== anchor.stateRoot)
    throw new Error('XLNC_RECOVERY_ROOT_MISMATCH');
  return { tip, elapsedMs, pendingTransactionHash: pending.hash, recoveredHeight: receipt.blockNumber, ...recovered };
};

try {
  const { wallet, clientVersion, qbft } = await initializeNetwork(root, besu, 'smoke');
  await Promise.all(NODE_INDEXES.map(startNode));
  await Promise.all(NODE_INDEXES.map(waitForRpc));
  console.log('XLNC_STAGE:four-validators-ready');
  const feeData = await providers[0].getFeeData();
  if (feeData.maxFeePerGas === null || feeData.maxPriorityFeePerGas !== 0n) {
    throw new Error('XLNC_ZERO_PRIORITY_FEE_REGRESSION_NOT_EXERCISED');
  }
  const deployment = await deployOnce(root, 'smoke', providers, wallet);
  const { height } = deployment;
  console.log(`XLNC_STAGE:contracts-and-roots-verified:height=${height}`);
  await stopNode(3);
  const outageHeight = await providers[0].getBlockNumber();
  const signer = wallet.connect(providers[0]);
  const outageTx = await signer.sendTransaction({ to: wallet.address, value: 1n });
  const outageReceipt = await outageTx.wait(1, 12000);
  if (!outageReceipt || outageReceipt.status !== 1) throw new Error('XLNC_OUTAGE_TRANSACTION_FAILED');
  const confirmedHeight = Math.max(outageHeight + 2, outageReceipt.blockNumber);
  await verifyRoots(confirmedHeight, [0, 1, 2]);
  console.log('XLNC_STAGE:one-validator-down-chain-progresses');
  const quorumLoss = await verifyQuorumLoss(signer, qbft.requesttimeoutseconds);
  const replayed = await verifyRoots(outageReceipt.blockNumber);
  if (replayed.hash !== outageReceipt.blockHash) throw new Error('XLNC_OUTAGE_REPLAY_MISMATCH');
  const afterRestart = await verifyRoots(height);
  if (afterRestart.hash !== deployment.hash || afterRestart.stateRoot !== deployment.stateRoot)
    throw new Error('XLNC_RESTART_ROOT_MISMATCH');
  console.log('XLNC_STAGE:restarted-validator-caught-up');
  const evidence = {
    kind: 'experimental-stateful-evm',
    clientVersion,
    ...deployment,
    referenceBlockGasLimit: 60_000_000,
    reduction: 10,
    validatorCount: VALIDATOR_COUNT,
    oneValidatorOutageVerified: true,
    outageTransactionHash: outageTx.hash,
    sameOperator: true,
    zeroPriorityFeeDeploymentVerified: true,
    restartVerified: true,
    quorumLoss,
    unmeasured: ['phone resources', '24-hour full-gas catch-up', 'correlated exits'],
  };
  await Bun.write(join(root, 'evidence.json'), safeStringify(evidence, 2));
  console.log(`XLNC_PROTOTYPE_OK:${join(root, 'evidence.json')}`);
} finally {
  try {
    await shutdown();
  } finally {
    providers.forEach(provider => provider.destroy());
  }
}
