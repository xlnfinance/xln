import assert from 'node:assert/strict';
import { getAddress, ZeroHash, type JsonRpcProvider } from 'ethers';
import { Depository__factory, ERC20Mock__factory } from '../../../../../../typechain-types';
import {
  decodeDisputeFinalizationLog,
  extractCanonicalDepositoryEventArgs,
  parseKnownDepositoryLog,
} from '../../../../../../../core/jurisdiction/adapter/events/depository-event-codec';
import { readBatchReceipt } from '../../../../../../../core/api/server/hosted-wallet/r2c/status';
import { receiptFields } from '../../../../../../../core/scenarios/usdc-poc/evidence';
import { requireTokenTransfer } from '../../../../../../../core/scenarios/usdc-poc/target-evidence';
import {
  hostedDepositAmount,
  readHostedRefundOperation,
} from '../../../../../../../core/runtime/j-submit/evm/hosted-wallet-batch';
import type { RefundPlan, RefundSlot } from './plan';
import type { Scope } from '../authority';

export type Confirmation = { hash: string; blockHash: string; blockNumber: number };

function started(a: Record<string, unknown>, body: string, time: number) {
  assert.equal(a['proofbodyHash'], body);
  assert(a['nonce'] === 4n && a['proposerIsLeft'] === false);
  assert(
    a['starterInitialArguments'] === '0x' &&
      a['starterCounterArguments'] === '0x' &&
      a['starterCounterProofCommitment'] === ZeroHash,
  );
  assert(a['leftResponseSeconds'] === 86400n && a['rightResponseSeconds'] === 3600n);
  assert(a['disputeStartTimestamp'] === BigInt(time) && a['disputeTimeout'] === BigInt(time) + 90000n);
}

function finalized(a: Record<string, unknown>, body: string) {
  const x = decodeDisputeFinalizationLog(a);
  assert.equal(x.initialProofbodyHash, body);
  assert.equal(x.finalProofbodyHash, body);
  assert(x.initialNonce === '4' && x.finalNonce === '4' && !x.proposerIsLeft && x.startedByLeft);
  assert(x.sig === '0x' && x.leftArguments === '0x' && x.rightArguments === '0x');
}

async function checkTransfer(scope: Scope, rpc: JsonRpcProvider, c: Confirmation) {
  const { token, depository, entity } = scope.source;
  const [receipt, transaction] = await Promise.all([rpc.getTransactionReceipt(c.hash), rpc.getTransaction(c.hash)]);
  assert(receipt && transaction && receipt.blockHash === c.blockHash);
  const transfers = requireTokenTransfer(
    { receipts: [receiptFields({ transaction, receipt })] },
    { token, from: depository, to: scope.owner, amount: hostedDepositAmount },
  );
  assert.equal(transfers.length, 1);
  const erc = ERC20Mock__factory.connect(token, rpc),
    d = Depository__factory.connect(depository, rpc);
  const balances = (blockTag: number) =>
    Promise.all([
      erc.balanceOf(scope.owner, { blockTag }),
      erc.balanceOf(depository, { blockTag }),
      d._reserves(entity, 1, { blockTag }),
    ]);
  const [before, after] = await Promise.all([balances(c.blockNumber - 1), balances(c.blockNumber)]);
  assert.deepEqual(after, [
    before[0] + hostedDepositAmount,
    before[1] - hostedDepositAmount,
    before[2] - hostedDepositAmount,
  ]);
}

export async function inspectReceipt(
  scope: Scope,
  plan: RefundPlan,
  rpc: JsonRpcProvider,
  slot: RefundSlot,
  c: Confirmation,
) {
  const { chainId, entityId, nonce, to, step, side, digest, entityNonce } = slot;
  const [transaction, r, block, match] = await Promise.all([
    rpc.getTransaction(c.hash),
    rpc.getTransactionReceipt(c.hash),
    rpc.getBlock(c.blockNumber),
    readBatchReceipt(
      rpc,
      scope.owner.toLowerCase(),
      { entityId, chainId, depositoryAddress: to },
      c.hash,
      b => readHostedRefundOperation(b, entityId, scope.owner) === step,
    ),
  ]);
  assert(transaction && transaction.nonce === nonce && transaction.type === 2 && transaction.blockHash === c.blockHash);
  assert(
    block &&
      r &&
      match?.status === 1 &&
      r.status === 1 &&
      match.blockNumber === c.blockNumber &&
      r.blockNumber === c.blockNumber,
  );
  assert(r.blockHash === c.blockHash && block.hash === c.blockHash);
  const logs = r.logs.filter(log => getAddress(log.address) === to).map(parseKnownDepositoryLog);
  const processed = logs.filter(l => l?.name === 'HankoBatchProcessed');
  assert.equal(processed.length, 1);
  assert.deepEqual(processed[0]!.args.toArray(), [entityId, digest, BigInt(entityNonce)]);
  if (step === 'refundExit') {
    await checkTransfer(scope, rpc, c);
    return null;
  }
  const dispute = logs.filter(l => l?.name === (step === 'refundStart' ? 'DisputeStarted' : 'DisputeFinalized'));
  assert.equal(dispute.length, 1);
  const args = extractCanonicalDepositoryEventArgs(dispute[0]!);
  assert(args['sender'] === entityId && args['counterentity'] === scope[side].hub);
  if (step === 'refundStart') {
    started(args, plan[side].bodyHash, block.timestamp);
    return BigInt(block.timestamp);
  }
  finalized(args, plan[side].bodyHash);
  return null;
}
