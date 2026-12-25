import { join, resolve } from 'node:path';
import type { Signer } from 'ethers';
import { safeStringify } from '../../core/protocol/serialization';
import { agreedBlock } from './deployment-evidence';
import { deployOnce, validatorProviders } from './deploy';
import { localNodes } from './sync/local-nodes';
import {
  GAS_LIMIT,
  GAS_TARGET,
  MIN_PRIORITY_FEE,
  VALIDATOR_COUNT,
  VALIDATOR_INDEXES as NODE_INDEXES,
  initializeNetwork,
  XLNC_SMOKE,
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
const { start: startNode, stop: stopNode, waitFor, waitForRpc, shutdown } = localNodes(root, besu, XLNC_SMOKE);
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
  const { wallet, clientVersion, qbft } = await initializeNetwork(root, besu, XLNC_SMOKE);
  await Promise.all(NODE_INDEXES.map(i => startNode(i)));
  await Promise.all(NODE_INDEXES.map(i => waitForRpc(i)));
  console.log('XLNC_STAGE:four-validators-ready');
  const feeData = await providers[0].getFeeData();
  // The node must quote the validators' minimum tip, or a wallet that follows the quote is never included.
  if (feeData.maxFeePerGas === null || feeData.maxPriorityFeePerGas !== BigInt(MIN_PRIORITY_FEE)) {
    throw new Error(`XLNC_PRIORITY_FEE_QUOTE:${feeData.maxPriorityFeePerGas}`);
  }
  const deployment = await deployOnce(root, XLNC_SMOKE, providers, wallet);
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
    blockGasTarget: GAS_TARGET,
    blockGasLimitEnforcedByConsensus: GAS_LIMIT,
    validatorCount: VALIDATOR_COUNT,
    oneValidatorOutageVerified: true,
    outageTransactionHash: outageTx.hash,
    sameOperator: true,
    quotedPriorityFeeDeploymentVerified: true,
    restartVerified: true,
    quorumLoss,
    unmeasured: ['phone resources', '24-hour target-gas catch-up', 'correlated exits'],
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
